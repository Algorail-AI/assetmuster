#!/usr/bin/env bash
# Tests for scripts/deploy.sh (INV-DEP1) and the operator scripts' refusal outside a prepared copy.
# Offline: real git, tar and jq, against throwaway repositories with their own remote; pnpm (and so
# CDK) and aws are stand-ins that record what they were asked to do.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)" || { echo "test-deploy: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMP"' EXIT
[[ -n "$TMP" && -d "$TMP" && "$TMP" != / ]] || exit 1 # never carry on with an empty or root path
TMP=$(cd "$TMP" && pwd -P)
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }
for tool in git jq tar; do command -v "$tool" >/dev/null || { echo "test-deploy: $tool is required" >&2; exit 1; }; done
export GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
export HOME="$TMP/userhome"; mkdir -p "$HOME"; git config --global init.defaultBranch main; git config --global core.hooksPath /dev/null

# ---- Stand-ins. pnpm: install, the web build, and CDK (synth, diff, deploy, destroy, bootstrap).
LOG="$TMP/log"; export LOG
mkdir -p "$TMP/bin"
cat > "$TMP/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
# deploy.sh runs installs, builds and synthesis with a minimal environment, so the log and the
# tamper switch are found beside this stand-in, not in the environment.
LOG="$(cd "$(dirname "$0")/.." && pwd)/log"
echo "PNPM cwd=$PWD home=$HOME node_options=${NODE_OPTIONS:-} config=${MUSTER_CONFIG:-} :: $*" >> "$LOG"
dir=$PWD
[[ $1 == --dir ]] && { dir=$2; shift 2; }
case " $* " in
  *" install "*) mkdir -p "$dir/node_modules" && echo fresh > "$dir/node_modules/.installed" ;;
  *" --filter @muster/frontend "*" build "*)
    rm -rf "$dir/frontend/dist" && mkdir -p "$dir/frontend/dist" &&
      echo "built from $(cat "$dir/frontend/src/app.txt")" > "$dir/frontend/dist/index.html" ;;
  *" exec cdk synth "*)
    out=''; prev=''
    for a in "$@"; do [[ $prev == --output ]] && out=$a; prev=$a; done
    mkdir -p "$out/asset.fn" && echo code > "$out/asset.fn/index.mjs"
    if [[ -f ../frontend/dist/index.html ]]; then
      cp -r ../frontend/dist "$out/asset.web" && rm -f "$out/asset.web/config.json"
      [[ -f "$(dirname "$LOG")/tamper" ]] && echo extra > "$out/asset.web/extra.js"
    fi ;;
  *" exec cdk "*)
    app=''; prev=''
    for a in "$@"; do [[ $prev == --app ]] && app=$a; prev=$a; done
    staged=''
    [[ -d $app/asset.web ]] && staged=$(cd "$app/asset.web" && ls | tr '\n' ' ')" index=$(cat "$app/asset.web/index.html")"
    echo "CDK $* || staged: $staged" >> "$LOG" ;;
esac
exit 0
EOF
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "AWS $*" >> "$LOG"; exit 1
EOF
chmod +x "$TMP/bin/pnpm" "$TMP/bin/aws"
export PATH="$TMP/bin:$PATH"

# ---- A repository with its own remote; main holds two commits.
REMOTE="$TMP/remote.git"
git init -q --bare "$REMOTE"
REPO="$TMP/repo"
git init -q "$REPO" && cd "$REPO" || exit 1
mkdir -p scripts infrastructure frontend/src
cp "$HERE/deploy.sh" scripts/deploy.sh
for s in restore.sh smoke-rebuild.sh smoke-restore.sh; do
  printf '#!/usr/bin/env bash\necho "RAN %s root=$(cd "$(dirname "$0")/.." && pwd -P) deployroot=${MUSTER_DEPLOY_ROOT:-} config=${MUSTER_CONFIG:-} args=$*" >> "$LOG"\n' "$s" > "scripts/$s"
done
echo one > frontend/src/app.txt
echo '{}' > infrastructure/cdk.json
printf 'frontend/dist/\nnode_modules/\n*.json.local\n' > .gitignore
git add -A && git commit -qm one && echo two > frontend/src/app.txt && git commit -qam two
git remote add origin "$REMOTE" && git push -q origin main && git fetch -q origin
MAIN=$(git rev-parse HEAD)

cfg() { # cfg FILE JQ-EXPRESSION: a configuration, from a valid staging base
  jq -n --arg repo "$REMOTE" '{environment: "staging", namePrefix: "muster", account: "123456789012",
    region: "us-east-1", removalPolicy: "retain", web: {hosting: true}, deployRepository: $repo,
    evidenceCopy: {account: "210987654321", region: "us-west-2"}} | '"$2" > "$1"
}
mkdir -p "$TMP/cfg"
cfg "$TMP/cfg/staging.json" .
cfg "$TMP/cfg/dev.json" '.environment = "dev" | .removalPolicy = "destroy"'

# dep [DIR] ARGS: run DIR/scripts/deploy.sh (DIR defaults to the repository) with a fresh log.
dep() {
  local dir=$REPO
  [[ -d ${1:-} ]] && { dir=$1; shift; }
  : > "$LOG"
  (cd "$dir" && bash "$dir/scripts/deploy.sh" "$@") > "$TMP/out" 2>&1; rc=$?
}
calls() { grep -c -E '^(PNPM|CDK|RAN|AWS)' "$LOG"; }
cdkline() { grep "^CDK -s exec cdk $1 " "$LOG"; }
refused() { # refused WHAT TEXT: exit 2, the reason in the output, nothing installed, built or run
  [[ $rc -eq 2 && $(<"$TMP/out") == *"$2"* && $(calls) == 0 ]] && ok "refused: $1" ||
    bad "$1 (rc $rc, calls $(calls)): $(tail -2 "$TMP/out")"
}

# ---- Disposable configurations run in the working folder, as they are.
git checkout -q -b feature && echo wip > frontend/src/app.txt
dep "$TMP/cfg/dev.json" deploy --all
[[ $rc -eq 0 ]] && grep -q "^PNPM cwd=$REPO .*:: --dir $REPO --filter @muster/frontend -s build" "$LOG" &&
  cdkline deploy | grep -q -- "--app npx tsx bin/muster.ts --all || staged:" &&
  grep -q "^PNPM cwd=$REPO/infrastructure .*config=$TMP/cfg/dev.json :: -s exec cdk deploy" "$LOG" &&
  ! grep -q " install " "$LOG" && ok "a disposable configuration deploys from the working folder, unmerged changes and all" ||
  bad "disposable deploy ($rc): $(cat "$LOG" "$TMP/out")"
git checkout -q -- . && git checkout -q main
mkdir -p "$TMP/nogit/scripts" "$TMP/nogit/infrastructure" && cp "$HERE/deploy.sh" "$TMP/nogit/scripts/"
dep "$TMP/nogit" "$TMP/cfg/dev.json" diff
[[ $rc -eq 0 ]] && cdkline diff >/dev/null && ok "a disposable configuration runs outside git" || bad "disposable outside git ($rc)"

# ---- A checked deploy: a fresh copy of the commit, built and synthesized there.
echo polluted > frontend/src/app.txt; echo junk > untracked.txt
mkdir -p frontend/dist node_modules && echo planted > frontend/dist/planted.html && echo stale > node_modules/.installed
dep "$TMP/cfg/staging.json" deploy --all --require-approval never
line=$(cdkline deploy)
app=$(sed -E 's/.*--app ([^ ]+) .*/\1/' <<<"$line")
[[ $rc -eq 0 && -n $app && $app != "$REPO"* ]] &&
  [[ $line == *"--all --require-approval never || staged: index.html  index=built from two"* ]] &&
  ok "a checked deploy ships the fresh build of the commit, not the working folder's files" ||
  bad "checked deploy ($rc): $line // $(tail -3 "$TMP/out")"
[[ -n $app && ! -e $app ]] && ok "the temporary copy is removed afterwards" || bad "copy left at $app"
order=$(grep -E '^PNPM' "$LOG" | sed -E -n 's/.*:: install .*/install/p; s/.*frontend -s build.*/build/p; s/.*exec cdk synth.*/synth/p; s/.*exec cdk deploy.*/deploy/p' | tr '\n' ' ')
grep -E ':: install ' "$LOG" | grep -q -- "--frozen-lockfile --store-dir .*/store --config.side-effects-cache=false" &&
  [[ $(grep -E ':: install |frontend -s build|exec cdk synth' "$LOG" | grep -c "node_options= ") == 3 ]] &&
  ! grep -E ':: install |frontend -s build|exec cdk synth' "$LOG" | grep -q "home=$HOME " &&
  [[ $order == "install build synth deploy " ]] &&
  ok "install, web build, synthesis, deploy, in order, in a minimal environment" || bad "steps: $order $(cat "$LOG")"
grep -q "uncommitted changes" "$TMP/out" && ok "uncommitted changes are reported as left out" || bad "no note"
git checkout -q -- . && rm -rf untracked.txt frontend/dist node_modules

NODE_OPTIONS=--trace-warnings dep "$TMP/cfg/staging.json" deploy --all
[[ $rc -eq 0 && $(grep -c 'node_options=--trace' "$LOG") == 0 ]] && ok "NODE_OPTIONS reaches no step" || bad "NODE_OPTIONS ($rc)"

dep --copy "$TMP/cfg/staging.json" deploy
[[ $rc -eq 0 ]] && ! grep -q 'frontend -s build' "$LOG" && grep -q "exec cdk synth --quiet --app npx tsx bin/evidence-copy.ts" "$LOG" &&
  cdkline deploy >/dev/null && ok "--copy synthesizes the evidence-copy app, with no web build" || bad "--copy ($rc): $(cat "$LOG")"

git checkout -q --detach HEAD~1
dep "$TMP/cfg/staging.json" deploy --all
[[ $rc -eq 0 && $(cdkline deploy) == *"index=built from one"* ]] && ok "an older commit on main deploys (a rollback)" || bad "rollback ($rc)"
git checkout -q main
git worktree add -q --detach "$TMP/wt" main
dep "$TMP/wt" "$TMP/cfg/staging.json" deploy --all
[[ $rc -eq 0 ]] && cdkline deploy >/dev/null && ok "a detached linked worktree deploys" || bad "worktree ($rc): $(tail -2 "$TMP/out")"
git worktree remove --force "$TMP/wt"

# ---- Refusals, each for its own reason, before anything is installed or built.
git checkout -q -b unmerged && echo three > frontend/src/app.txt && git commit -qam three
dep "$TMP/cfg/staging.json" deploy --all; refused "a commit not on main" "is not on main"
for script in restore.sh smoke-rebuild.sh smoke-restore.sh; do
  dep "$TMP/cfg/staging.json" run "$script"; refused "run $script from a commit not on main" "is not on main"
done
OTHER="$TMP/other"; git clone -q "$REMOTE" "$OTHER"
GIT_DIR="$OTHER/.git" GIT_WORK_TREE="$OTHER" dep "$TMP/cfg/staging.json" deploy --all
refused "GIT_DIR pointing at another repository changes nothing" "is not on main"
git checkout -q main

# A commit main lost after the last fetch: pushed, fetched, then main is reset on the remote.
git checkout -q -b lost && echo four > frontend/src/app.txt && git commit -qam four && git push -q origin lost:main && git fetch -q origin
git push -q -f origin "$MAIN:main"
dep "$TMP/cfg/staging.json" deploy --all; refused "a commit main lost after the last fetch" "is not on main"
git checkout -q main && git fetch -q origin

cfg "$TMP/cfg/norepo.json" 'del(.deployRepository)'
dep "$TMP/cfg/norepo.json" deploy --all; refused "no deployRepository" "has no deployRepository"
cfg "$TMP/cfg/wrongrepo.json" '.deployRepository = "https://example.com/someone/else.git"'
dep "$TMP/cfg/wrongrepo.json" deploy --all; refused "a deployRepository no remote has" "no git remote has the address"
git clone -q --depth 1 "file://$REMOTE" "$TMP/shallow"
mkdir -p "$TMP/shallow/scripts" && cp "$HERE/deploy.sh" "$TMP/shallow/scripts/" && git -C "$TMP/shallow" remote set-url origin "$REMOTE"
dep "$TMP/shallow" "$TMP/cfg/staging.json" deploy --all; refused "a shallow clone" "is shallow"
mv "$REMOTE" "$REMOTE.away"; dep "$TMP/cfg/staging.json" deploy --all; mv "$REMOTE.away" "$REMOTE"
refused "a failed fetch" "cannot fetch main"
dep "$TMP/nogit" "$TMP/cfg/staging.json" deploy --all; refused "outside git" "is not a git checkout"
git checkout -q -b linked && ln -s /etc/passwd frontend/src/link && git add -A && git commit -qm link && git push -q origin linked:main
dep "$TMP/cfg/staging.json" deploy --all; refused "a commit holding a symbolic link" "symbolic link"
git push -q -f origin "$MAIN:main" && git checkout -q main && git fetch -q origin

for opt in "-a x" "--app x" "--app=x" "--build x" "-o x" "--output x" "-c k=v" "--context k=v" "--plugin x" "--require-approval maybe"; do
  # shellcheck disable=SC2086
  dep "$TMP/cfg/staging.json" deploy $opt; refused "option $opt" "deploy:"
done
dep "$TMP/cfg/staging.json" deploy --force; refused "--force outside destroy" "for destroy only"
dep "$TMP/cfg/staging.json" bootstrap aws://123456789012/us-east-1; refused "a bootstrap target" "takes no target"
dep "$TMP/cfg/dev.json" run other.sh; refused "run with another script" "run takes"

dep "$TMP/cfg/staging.json" destroy muster-staging-web --exclusively --force --profile ops
[[ $rc -eq 0 && $(cdkline destroy) == *" muster-staging-web --exclusively --force --profile ops ||"* ]] &&
  ok "allowed options and stack names pass through" || bad "pass-through ($rc): $(cdkline destroy)"

# ---- bootstrap: the configuration's own target, and always checked.
dep "$TMP/cfg/staging.json" bootstrap
[[ $rc -eq 0 && $(cdkline bootstrap) == *"cdk bootstrap aws://123456789012/us-east-1 ||"* ]] &&
  grep -q ':: install ' "$LOG" && ! grep -q -E 'frontend -s build|exec cdk synth' "$LOG" &&
  ok "bootstrap targets the configuration's account and region, from a fresh install, building nothing" ||
  bad "bootstrap ($rc): $(cat "$LOG")"
dep --copy "$TMP/cfg/staging.json" bootstrap --profile copy-admin
[[ $rc -eq 0 && $(cdkline bootstrap) == *"cdk bootstrap --profile copy-admin aws://210987654321/us-west-2 ||"* ]] &&
  ok "--copy bootstraps the evidence copy's account and region" || bad "copy bootstrap ($rc): $(cdkline bootstrap)"
cfg "$TMP/cfg/samecopy.json" '.evidenceCopy = {enabled: true, region: "us-west-2"}'
dep --copy "$TMP/cfg/samecopy.json" bootstrap
[[ $rc -eq 0 && $(cdkline bootstrap) == *" aws://123456789012/us-west-2 ||"* ]] &&
  ok "--copy with a copy in the deployment's own account bootstraps the copy's region there" || bad "same-account copy bootstrap ($rc): $(tail -2 "$TMP/out")"
cfg "$TMP/cfg/noaccount.json" 'del(.account)'
dep "$TMP/cfg/noaccount.json" bootstrap; refused "bootstrap with no account in the configuration" "no account and region"
git checkout -q unmerged
dep "$TMP/cfg/dev.json" bootstrap; refused "bootstrap with a disposable configuration is checked too" "is not on main"

# ---- A preview runs from any commit, and leaves nothing behind.
dep "$TMP/cfg/norepo.json" diff --all
line=$(cdkline diff); app=$(sed -E 's/.*--app ([^ ]+) .*/\1/' <<<"$line")
[[ $rc -eq 0 && $line == *"index=built from three"* && $(<"$TMP/out") == *"a preview"* && -n $app && ! -e $app ]] &&
  ok "diff previews an unmerged commit, and its copy is removed" || bad "preview ($rc): $line"
git checkout -q main

# ---- The staged web files must be the fresh build.
touch "$TMP/tamper"; dep "$TMP/cfg/staging.json" deploy --all; rm -f "$TMP/tamper"
[[ $rc -eq 2 && $(<"$TMP/out") == *"differ from the fresh build"* && -z $(cdkline deploy) ]] &&
  ok "a staged web asset that differs from the fresh build stops the deploy" || bad "tamper ($rc)"

# ---- run: the operator script runs from the prepared copy.
dep "$TMP/cfg/staging.json" run restore.sh --run-id r1
ran=$(grep '^RAN restore.sh' "$LOG")
root=$(sed -E 's/.* root=([^ ]+) .*/\1/' <<<"$ran")
[[ $rc -eq 0 && $root != "$REPO" && $ran == *"deployroot=$root config=$TMP/cfg/staging.json args=$TMP/cfg/staging.json --run-id r1" ]] &&
  ok "run executes restore.sh from the prepared copy, on the configuration given" || bad "run ($rc): $ran"
dep "$TMP/cfg/staging.json" run smoke-rebuild.sh --preflight
ran=$(grep '^RAN smoke-rebuild.sh' "$LOG")
[[ $rc -eq 0 && $ran == *"config=$TMP/cfg/staging.json args=--preflight" ]] &&
  ok "run gives smoke-rebuild.sh the configuration in MUSTER_CONFIG" || bad "run smoke-rebuild ($rc): $ran"
dep "$TMP/cfg/staging.json" run smoke-rebuild.sh "$TMP/cfg/dev.json"; refused "smoke-rebuild.sh with another configuration" "takes only --preflight"
dep "$TMP/cfg/staging.json" run smoke-restore.sh "$TMP/cfg/dev.json"; refused "smoke-restore.sh with an argument" "takes no arguments"
dep "$TMP/cfg/dev.json" run smoke-restore.sh
ran=$(grep '^RAN smoke-restore.sh' "$LOG")
[[ $rc -eq 0 && $ran == *"root=$REPO deployroot= config=$TMP/cfg/dev.json args=" ]] &&
  ok "run with a disposable configuration uses the working folder" || bad "disposable run ($rc): $ran"

# ---- The real operator scripts refuse a checked configuration outside a prepared copy.
mkdir -p "$TMP/ops/scripts" "$TMP/ops/infrastructure"
for s in restore.sh smoke-rebuild.sh smoke-restore.sh; do cp "$HERE/$s" "$TMP/ops/scripts/"; done
cfg "$TMP/cfg/ops-retain.json" '.processing = {enabled: true}'
cfg "$TMP/cfg/ops-destroy.json" '.processing = {enabled: true} | .removalPolicy = "destroy"'
op() { : > "$LOG"; (cd "$TMP/ops" && env "$@") > "$TMP/out" 2>&1; rc=$?; }
want="checked configuration (INV-DEP1)"
op bash "$TMP/ops/scripts/restore.sh" "$TMP/cfg/ops-retain.json" --run-id r1 --yes
[[ $rc -ne 0 && $(<"$TMP/out") == *"$want"* && $(calls) == 0 ]] && ok "restore.sh refuses outside a prepared copy, before any AWS call" || bad "restore.sh ($rc): $(tail -2 "$TMP/out")"
op SMOKE_CONFIRM=staging VERIFY_CONFIRM=staging bash "$TMP/ops/scripts/smoke-rebuild.sh" "$TMP/cfg/ops-retain.json"
[[ $rc -ne 0 && $(<"$TMP/out") == *"$want"* && $(calls) == 0 ]] && ok "smoke-rebuild.sh refuses outside a prepared copy, before any AWS call" || bad "smoke-rebuild.sh ($rc): $(tail -2 "$TMP/out")"
op SMOKE_CONFIRM=staging bash "$TMP/ops/scripts/smoke-restore.sh" "$TMP/cfg/ops-destroy.json"
[[ $rc -ne 0 && $(<"$TMP/out") == *"$want"* && $(calls) == 0 ]] && ok "smoke-restore.sh refuses outside a prepared copy, before any AWS call" || bad "smoke-restore.sh ($rc): $(tail -2 "$TMP/out")"
op MUSTER_DEPLOY_ROOT="$TMP/ops" MUSTER_DEPLOY_CONFIG="$TMP/cfg/ops-retain.json" bash "$TMP/ops/scripts/restore.sh" "$TMP/cfg/ops-retain.json" --run-id r1 --yes
[[ $(<"$TMP/out") != *"$want"* ]] && ok "restore.sh goes on inside a prepared copy for that configuration" || bad "prepared copy refused"
op MUSTER_DEPLOY_ROOT="$TMP/ops" MUSTER_DEPLOY_CONFIG="$TMP/cfg/staging.json" bash "$TMP/ops/scripts/restore.sh" "$TMP/cfg/ops-retain.json" --run-id r1 --yes
[[ $(<"$TMP/out") != *"$want"* ]] && ok "a configuration derived from the prepared one (same deployRepository) goes on" || bad "derived configuration refused"
op MUSTER_DEPLOY_ROOT="$TMP/ops" MUSTER_DEPLOY_CONFIG="$TMP/cfg/wrongrepo.json" bash "$TMP/ops/scripts/restore.sh" "$TMP/cfg/ops-retain.json" --run-id r1 --yes
[[ $(<"$TMP/out") == *"$want"* ]] && ok "a copy prepared for another repository's configuration does not count" || bad "other repository accepted"
op MUSTER_DEPLOY_ROOT="$TMP/ops" bash "$TMP/ops/scripts/restore.sh" "$TMP/cfg/ops-retain.json" --run-id r1 --yes
[[ $(<"$TMP/out") == *"$want"* ]] && ok "a prepared-copy root without its configuration does not count" || bad "root alone accepted"
op MUSTER_DEPLOY_ROOT="$TMP/ops" MUSTER_DEPLOY_CONFIG="$TMP/cfg/ops-retain.json" bash "$TMP/ops/scripts/restore.sh" "$TMP/cfg/norepo.json" --run-id r1 --yes
[[ $(<"$TMP/out") == *"$want"* ]] && ok "a configuration with no deployRepository does not count" || bad "no deployRepository accepted"

[[ $fails -eq 0 ]] && echo "PASS deploy" || { echo "FAIL deploy: $fails"; exit 1; }
