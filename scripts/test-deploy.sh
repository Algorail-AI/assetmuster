#!/usr/bin/env bash
# Tests for scripts/deploy.sh (INV-DEP1) and the operator scripts' refusal outside a prepared copy.
# Offline: real git, tar and jq, against throwaway repositories with their own remote; pnpm (and so
# CDK) and aws are stand-ins that record what they were asked to do. The one network attempt is a
# fetch from 127.0.0.1 port 9, which is refused at once.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)" || { echo "test-deploy: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMP"' EXIT
[[ -n "$TMP" && -d "$TMP" && "$TMP" != / ]] || exit 1 # never carry on with an empty or root path
TMP=$(cd "$TMP" && pwd -P)
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }
for tool in git jq tar; do command -v "$tool" >/dev/null || { echo "test-deploy: $tool is required" >&2; exit 1; }; done
unset MUSTER_CONFIG MUSTER_DEPLOY_ROOT MUSTER_DEPLOY_REPOSITORY MUSTER_RESTORE_STATE SMOKE_CONFIRM VERIFY_CONFIRM
while read -r var; do unset "$var"; done < <(compgen -e | grep -E '^(AWS_|GIT_|CDK_|npm_config_|NPM_CONFIG_)' || true)
export GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
export HOME="$TMP/userhome"; mkdir -p "$HOME/.aws" "$HOME/.cache/node/corepack"; echo '[default]' > "$HOME/.aws/config"
git config --global init.defaultBranch main; git config --global core.hooksPath /dev/null; git config --global advice.detachedHead false

# ---- Stand-ins, found beside the log: deploy.sh gives most steps an empty environment.
LOG="$TMP/log" FLAGS="$TMP/flags"; mkdir -p "$TMP/bin" "$FLAGS"
cat > "$TMP/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
base="$(cd "$(dirname "$0")/.." && pwd)"; LOG="$base/log" FLAGS="$base/flags"
echo "PNPM cwd=$PWD home=$HOME node=${NODE_OPTIONS:-} cdkvar=${CDK_TEST_VAR:-} aws=${AWS_PROFILE:-} secret=${AWS_SECRET_ACCESS_KEY:+set} cdkhome=${CDK_HOME:-} fn=$(declare -F leakfn)$([[ -o noclobber ]] && echo ' noclobber') corepack=${COREPACK_HOME:-} awslink=$(readlink "$HOME/.aws" 2>/dev/null) config=${MUSTER_CONFIG:-} :: $*" >> "$LOG"
dir=$PWD
[[ ${1:-} == --dir ]] && { dir=$2; shift 2; }
case " $* " in
  *" install "*)
    has() { [[ -e $1 ]] && echo yes || echo no; }
    echo "INSTALL root=$(cd .. && pwd) untracked=$(has untracked.txt) modules=$(has node_modules) dist=$(has frontend/dist) app=$(cat frontend/src/app.txt 2>/dev/null) cdkjson=$(cat infrastructure/cdk.json 2>/dev/null)" >> "$LOG"
    [[ -e $FLAGS/installfail ]] && exit 1
    mkdir -p node_modules ;;
  *" --filter @muster/frontend "*" build "*)
    # A build writes the site, a nested config.json of its own, and a root config.json for local
    # use, which the deployment leaves out.
    [[ -e $FLAGS/swap ]] && cp "$(sed -n 2p "$FLAGS/swap")" "$(sed -n 1p "$FLAGS/swap")"
    rm -rf "$dir/frontend/dist" && mkdir -p "$dir/frontend/dist/assets" &&
      echo "built from $(cat "$dir/frontend/src/app.txt") <script src=/assets/app-0a1b2c3d.js></script>" > "$dir/frontend/dist/index.html" &&
      echo "code from $(cat "$dir/frontend/src/app.txt")" > "$dir/frontend/dist/assets/app-0a1b2c3d.js" &&
      echo "$dir/frontend/dist" > "$base/distpath" &&
      echo '{"nested":true}' > "$dir/frontend/dist/assets/config.json" && echo '{"local":true}' > "$dir/frontend/dist/config.json" ;;
  *" exec tsx bin/check-config.ts "*)
    echo "CHECKCONFIG root=$(cd .. && pwd) app=$(cat ../frontend/src/app.txt 2>/dev/null)" >> "$LOG"
    [[ -e $FLAGS/configfail ]] && { echo "x.json: inventory.tableGenration is not a setting"; exit 1; }
    # An edit saved to the configuration while it is being read.
    [[ -e $FLAGS/editconfig ]] && echo ' ' >> "$(<"$FLAGS/editconfig")"
    exit 0 ;;
  *" exec cdk synth "*)
    [[ -e $FLAGS/synthfail ]] && exit 1
    out=''; prev=''
    for a in "$@"; do [[ $prev == --output ]] && out=$a; prev=$a; done
    echo "SYNTH env=$(jq -r .environment "$MUSTER_CONFIG") refresh=${MUSTER_REFRESH_SITE:-}" >> "$LOG"
    p=$(jq -r '.namePrefix + "-" + .environment' "$MUSTER_CONFIG")
    if [[ " $* " == *" bin/evidence-copy.ts "* ]]; then
      mkdir -p "$out" && echo '{"Resources": {}}' > "$out/$p-evidence-copy.template.json"
      jq -n --arg p "$p" --arg env "aws://$(jq -r '.evidenceCopy.account // .account' "$MUSTER_CONFIG")/$(jq -r '.evidenceCopy.region // .region' "$MUSTER_CONFIG")" \
        '{artifacts: {("\($p)-evidence-copy"): {type: "aws:cloudformation:stack", environment: $env, properties: {templateFile: "\($p)-evidence-copy.template.json"}}}}' > "$out/manifest.json"
      exit 0
    fi
    mkdir -p "$out/asset.f00d" && echo code > "$out/asset.f00d/index.mjs"
    if [[ -f ../frontend/dist/index.html ]]; then
      cp -r ../frontend/dist "$out/asset.aaaa" && rm -f "$out/asset.aaaa/config.json"
      mkdir -p "$out/asset.bbbb" && echo '{"generated":true}' > "$out/asset.bbbb/config.json"
      [[ -e $FLAGS/tamper ]] && echo extra > "$out/asset.aaaa/extra.js"
      [[ -e $FLAGS/nested ]] && echo '{"nested":"stale"}' > "$out/asset.aaaa/assets/config.json"
      [[ -e $FLAGS/genextra ]] && echo extra > "$out/asset.bbbb/extra.json"
      if [[ -e $FLAGS/decoy ]]; then cp -r "$out/asset.aaaa" "$out/asset.cccc"; echo old > "$out/asset.aaaa/index.html"; fi
      [[ -e $FLAGS/genlink ]] && rm "$out/asset.bbbb/config.json" && ln -s /etc/hostname "$out/asset.bbbb/config.json"
      [[ -e $FLAGS/gennewline ]] && mv "$out/asset.bbbb/config.json" "$out/asset.bbbb/config.json"$'\n'
      # rekey: the fresh build is staged, but uploaded under another name than the template reads.
      # The uploads go under the web stack's prefix, as CDK writes them. nomarker: the app ignores
      # --refresh-site's marker, as a commit from before it would.
      key=$p-web/aaaa.zip; [[ -e $FLAGS/rekey ]] && key=$p-web/elsewhere.zip
      mark=${MUSTER_REFRESH_SITE:-}; [[ -e $FLAGS/nomarker ]] && mark=''
      jq -n --arg w "$p-web/" --arg m "$mark" '{Resources: {Files: {Type: "Custom::CDKBucketDeployment", Properties: ({SourceBucketNames: ["assets-bucket", "assets-bucket"],
        SourceObjectKeys: ["\($w)aaaa.zip", "\($w)bbbb.zip"]} + if $m == "" then {} else {MusterRefreshSite: $m} end)}}}' > "$out/$p-web.template.json"
      jq -n --arg key "$key" --arg w "$p-web/" '{files: {
        aaaa: {source: {path: "asset.aaaa", packaging: "zip"}, destinations: {d: {bucketName: "assets-bucket", objectKey: $key}}},
        bbbb: {source: {path: "asset.bbbb", packaging: "zip"}, destinations: {d: {bucketName: "assets-bucket", objectKey: "\($w)bbbb.zip"}}}}}' > "$out/$p-web.assets.json"
    fi
    echo '{"Resources": {}}' > "$out/$p-storage.template.json"
    jq -n --arg p "$p" --arg env "aws://$(jq -r '.account // "unknown-account"' "$MUSTER_CONFIG")/$(jq -r '.region // "unknown-region"' "$MUSTER_CONFIG")" \
      --argjson web "$([[ -f $out/$p-web.template.json ]] && echo true || echo false)" \
      '{artifacts: ({("\($p)-storage"): {type: "aws:cloudformation:stack", environment: $env, properties: {templateFile: "\($p)-storage.template.json"}}}
        + if $web then {("\($p)-web"): {type: "aws:cloudformation:stack", environment: $env, properties: {templateFile: "\($p)-web.template.json"}, dependencies: ["\($p)-storage"]}} else {} end)}' \
      > "$out/manifest.json" ;;
  *" exec cdk "*)
    app=''; prev=''
    for a in "$@"; do [[ $prev == --app ]] && app=$a; prev=$a; done
    staged=''
    [[ -d $app/asset.aaaa ]] && staged="index=$(cat "$app/asset.aaaa/index.html")"
    echo "CDK $* || env=$(jq -r .environment "$MUSTER_CONFIG") $staged" >> "$LOG" ;;
esac
exit 0
EOF
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
base="$(cd "$(dirname "$0")/.." && pwd)"
echo "AWS aws=${AWS_PROFILE:-} home=$HOME cwd=$PWD :: $*" >> "$base/log"
[[ " $* " == *" --output json "* && ! -e $base/flags/awsdeny ]] || { echo "An error occurred (AccessDenied)" >&2; exit 254; }
case " $* " in
  *" sts get-caller-identity "*) if [[ -e $base/flags/copyacct ]]; then echo '"210987654321"'; else echo '"123456789012"'; fi ;;
  *" cloudformation describe-stacks "*)
    name=''; prev=''; for a in "$@"; do [[ $prev == --stack-name ]] && name=$a; prev=$a; done
    if [[ " $* " == *" --query "* && $name == *-web ]]; then
      if [[ -e $base/flags/noweburl ]]; then echo null; else echo '"https://site.example.com"'; fi
      exit 0
    fi
    # foreign: the storage stack's name is taken by another installation (environment qa-dev).
    if [[ -e $base/flags/foreign && $name == *-storage ]]; then
      jq -n --arg n "$name" '{Stacks: [{StackName: $n, StackId: "arn:aws:cloudformation:us-east-1:123456789012:stack/\($n)/00000000-0000-0000-0000-000000000001",
        StackStatus: "UPDATE_COMPLETE", Tags: [{Key: "muster:environment", Value: "qa-dev"}]}]}'
      exit 0
    fi
    printf '\nAn error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id %s does not exist\n' "$name" >&2; exit 254 ;;
  *" cloudformation get-template "*) echo '{"Resources": {}}' ;;
  *) exit 254 ;;
esac
EOF
cat > "$TMP/bin/curl" <<'EOF'
#!/usr/bin/env bash
base="$(cd "$(dirname "$0")/.." && pwd)"
out='' prev='' url=''
for a in "$@"; do [[ $prev == -o ]] && out=$a; prev=$a; url=$a; done
echo "CURL secret=${AWS_SECRET_ACCESS_KEY:+set} fn=$(declare -F leakfn) :: $*" >> "$base/log"
[[ -e $base/flags/curlfail ]] && exit 22
path=${url#https://site.example.com}
[[ $path != "$url" && -n $out ]] || exit 22
if [[ -e $base/flags/servedstale && $path == /index.html ]] || [[ -e $base/flags/servedstaleasset && $path == /assets/* ]]; then
  echo stale > "$out"
else cp "$(<"$base/distpath")$path" "$out" || exit 22; fi
EOF
cat > "$TMP/bin/env" <<'EOF'
#!/bin/bash
echo "ENV $*" >> "$(cd "$(dirname "$0")/.." && pwd)/log"
exec /usr/bin/env "$@"
EOF
# A sort that cannot sort NUL-separated lists, when the flag sortfail is set.
cat > "$TMP/bin/sort" <<EOF
#!/bin/bash
[[ -e "$FLAGS/sortfail" && " \$* " == *" -z "* ]] && exit 2
exec $(command -v sort) "\$@"
EOF
chmod +x "$TMP/bin/pnpm" "$TMP/bin/aws" "$TMP/bin/curl" "$TMP/bin/env" "$TMP/bin/sort"
export PATH="$TMP/bin:$PATH"

# ---- A repository with its own remote. main: zero (before deploy.sh existed), one, two (the
# first with a configuration reader, bin/check-config.ts).
REMOTE="$TMP/remote.git"
git init -q --bare "$REMOTE"
REPO="$TMP/repo"
git init -q "$REPO" && cd "$REPO" || exit 1
mkdir -p infrastructure frontend/src
echo zero > frontend/src/app.txt && echo '{}' > infrastructure/cdk.json
printf 'frontend/dist/\nnode_modules/\nuntracked.txt\n' > .gitignore
git add -A && git commit -qm zero && ZERO=$(git rev-parse HEAD)
mkdir -p scripts && cp -p "$HERE/deploy.sh" "$HERE/check-deployed.sh" "$HERE/check-deployed.jq" scripts/
for s in restore.sh smoke-rebuild.sh smoke-restore.sh; do
  printf '#!/usr/bin/env bash\necho "RAN %s root=$(cd "$(dirname "$0")/.." && pwd -P) deployroot=${MUSTER_DEPLOY_ROOT:-} repo=${MUSTER_DEPLOY_REPOSITORY:-} config=${MUSTER_CONFIG:-} own=${MUSTER_CONFIG_ORIGINAL:-} same=$(cmp -s "${MUSTER_CONFIG:-/dev/null}" "${MUSTER_CONFIG_ORIGINAL:-/}" && echo yes || echo no) state=${MUSTER_RESTORE_STATE:-} smoke=${SMOKE_CONFIRM:-} node=${NODE_OPTIONS:-} args=$*" >> %q\n' "$s" "$LOG" > "scripts/$s"
done
cp "$HERE/recovery-checksum.sh" scripts/
for s in rebuild.sh installation.sh scratch-table.sh log-names.sh verify-archiver-iam.sh; do echo "echo $s one" > "scripts/$s"; done
bash scripts/recovery-checksum.sh > scripts/recovery-accepted.txt || bad "the fixture's recovery scripts have no checksum"
echo one > frontend/src/app.txt
git add -A && git commit -qm one && echo two > frontend/src/app.txt
mkdir -p infrastructure/bin && echo '// the configuration reader (the pnpm stand-in answers for it)' > infrastructure/bin/check-config.ts
git add -A && git commit -qm two
git remote add origin "$REMOTE" && git push -q origin main && git fetch -q origin
MAIN=$(git rev-parse HEAD) ONE=$(git rev-parse HEAD~1)
[[ $(git ls-files -s scripts/deploy.sh | cut -d' ' -f1) == 100755 ]] || bad "the fixture lost deploy.sh's executable mode"

cfg() { # cfg FILE JQ-EXPRESSION: a configuration, from a complete staging base
  jq -n --arg repo "$REMOTE" '{environment: "staging", namePrefix: "muster", account: "123456789012",
    region: "us-east-1", removalPolicy: "retain", encryption: {customerManagedKey: false},
    retention: {observationHotDays: 400, rawArchiveAfterDays: 90, auditHotDays: 400, exportExpiryDays: 7},
    backups: {pointInTimeRecovery: true}, logging: {retentionDays: 90},
    web: {hosting: true, allowedOrigins: [], callbackUrls: [], logoutUrls: []}, deployRepository: $repo,
    evidenceCopy: {enabled: true, account: "210987654321", region: "us-west-2"}} | '"$2" > "$1"
}
C="$TMP/cfg"; mkdir -p "$C"
cfg "$C/staging.json" .
cfg "$C/dev.json" '.environment = "dev" | .removalPolicy = "destroy"'

# dep [DIR] ARGS: run DIR/scripts/deploy.sh directly (so its mode matters), with a fresh log.
dep() {
  local dir=$REPO
  [[ -d ${1:-} ]] && { dir=$1; shift; }
  : > "$LOG"
  (cd "$dir" && ${DEP_ENV:+env "$DEP_ENV"} "$dir/scripts/deploy.sh" "$@") > "$TMP/out" 2>&1; rc=$?
}
calls() { grep -c -E '^(PNPM|CDK|RAN|AWS)' "$LOG"; }
cdkline() { grep "^CDK -s exec cdk $1 " "$LOG"; }
copyroot() { sed -n -E 's/^INSTALL root=([^ ]+) .*/\1/p' "$LOG" | head -1; }
refused() { # refused WHAT TEXT: exit 2, the reason in the output, nothing installed, built or run
  [[ $rc -eq 2 && $(<"$TMP/out") == *"$2"* && $(calls) == 0 ]] && ok "refused: $1" ||
    bad "$1 (rc $rc, calls $(calls)): $(tail -2 "$TMP/out")"
}
norefs() { [[ -z $(git -C "$REPO" for-each-ref refs/muster-deploy) ]]; }

# ---- Disposable configurations run in the working folder, as they are.
git checkout -q -b feature && echo wip > frontend/src/app.txt
dep "$C/dev.json" deploy --all
out=$(sed -n -E 's/.*exec cdk synth --quiet --app npx tsx bin\/muster.ts --output ([^ ]+)$/\1/p' "$LOG")
chkcwd=$(sed -n -E 's/^AWS .* cwd=([^ ]+) :: .*sts get-caller-identity.*/\1/p' "$LOG")
order=$(sed -n -E 's/^PNPM .*:: -s exec cdk (synth|deploy) .*/\1/p; s/^AWS .*:: --output json (sts|cloudformation) .*/check/p' "$LOG" | uniq | tr '\n' ' ')
[[ $rc -eq 0 ]] && grep -q "^PNPM cwd=$REPO .*:: --dir $REPO --filter @muster/frontend -s build" "$LOG" &&
  [[ -n $out && $(cdkline deploy) == *"--app $out --all || env=dev"* && $order == "synth check deploy " ]] &&
  grep -q "^PNPM cwd=$REPO/infrastructure .* config=/.*/config.json :: -s exec cdk deploy" "$LOG" &&
  ! grep -q " config=$C/dev.json " "$LOG" && ! grep -q " install " "$LOG" &&
  [[ $(<"$TMP/out") == *"check-deployed: 2 stacks match what is deployed for this deploy"* && $chkcwd == "$REPO/infrastructure" ]] &&
  ok "a disposable configuration is synthesized from the working folder, checked where CDK runs against what is deployed, and that result deployed" ||
  bad "disposable deploy ($rc): $order // $(cat "$LOG" "$TMP/out")"
# The file is replaced with a staging one while the web interface builds: nothing changes.
printf '%s\n%s\n' "$C/dev-swapped.json" "$C/staging.json" > "$FLAGS/swap"; cp "$C/dev.json" "$C/dev-swapped.json"
dep "$C/dev-swapped.json" deploy --all; rm -f "$FLAGS/swap"
[[ $rc -eq 0 && $(cdkline deploy) == *"|| env=dev "* && $(jq -r .environment "$C/dev-swapped.json") == staging ]] &&
  ok "replacing the configuration file during a deploy changes nothing in it" || bad "swap ($rc): $(cdkline deploy)"
dep "$C/dev.json" diff
[[ $rc -eq 0 && $(cdkline diff) == *" --app npx tsx bin/muster.ts --method=template ||"* ]] &&
  ok "a disposable preview compares templates only" || bad "disposable diff: $(cdkline diff)"
dep --commit "$MAIN" "$C/dev.json" deploy; refused "--commit with a disposable configuration" "is for a checked configuration"
: > "$LOG"; (cd "$REPO" && MUSTER_DEPLOY_ROOT=/x MUSTER_DEPLOY_REPOSITORY=/y "$REPO/scripts/deploy.sh" "$C/dev.json" run smoke-restore.sh) >/dev/null 2>&1
[[ $(grep '^RAN smoke-restore.sh' "$LOG") == *"root=$REPO deployroot= repo= config="*" own=$C/dev.json same=yes "* && $(grep '^RAN smoke-restore.sh' "$LOG") != *" config=$C/dev.json "* ]] &&
  ok "a disposable run uses the working folder, and clears any prepared-copy markers" || bad "disposable run: $(cat "$LOG")"
git checkout -q -- . && git checkout -q main
mkdir -p "$TMP/nogit/scripts" "$TMP/nogit/infrastructure" && cp -p "$HERE/deploy.sh" "$HERE/check-deployed.sh" "$HERE/check-deployed.jq" "$TMP/nogit/scripts/"
dep "$TMP/nogit" "$C/dev.json" diff
[[ $rc -eq 0 ]] && cdkline diff >/dev/null && ok "a disposable configuration runs outside git" || bad "disposable outside git ($rc)"

# ---- A checked deploy: a fresh copy of the commit, built and synthesized there.
echo polluted > frontend/src/app.txt; echo junk > untracked.txt
mkdir -p frontend/dist node_modules && echo planted > frontend/dist/planted.html && echo stale > node_modules/.installed
rm infrastructure/cdk.json
leakfn() { :; }; export -f leakfn
NODE_OPTIONS=--trace-warnings CDK_TEST_VAR=leak AWS_PROFILE=prof AWS_SECRET_ACCESS_KEY=TopSecretValue1 \
  dep "$C/staging.json" deploy --all --require-approval never
export -n -f leakfn; unset -f leakfn
line=$(cdkline deploy) root=$(copyroot)
[[ $rc -eq 0 && $line == *"--all --require-approval never || env=staging index=built from two"* ]] &&
  grep -q '^INSTALL .* untracked=no modules=no dist=no app=two cdkjson={}$' "$LOG" &&
  ok "a checked deploy ships the fresh build of the commit, nothing from the working folder" ||
  bad "checked deploy ($rc): $line // $(grep INSTALL "$LOG") // $(tail -3 "$TMP/out")"
[[ -n $root && $root != "$REPO"* && ! -e $root ]] && ok "the whole temporary folder is removed afterwards" || bad "temporary folder left: $root"
order=$(grep -E '^PNPM' "$LOG" | sed -E -n 's/.*:: install .*/install/p; s/.*frontend -s build.*/build/p; s/.*exec cdk synth.*/synth/p; s/.*exec cdk deploy.*/deploy/p' | tr '\n' ' ')
pre=$(grep -E ':: install |frontend -s build|exec cdk synth' "$LOG")
[[ $order == "install build synth deploy " ]] && [[ $(grep -c 'node= cdkvar= aws= secret= ' <<<"$pre") == 3 ]] &&
  [[ $(grep -c " cdkhome=$root/cdk fn= " <<<"$pre") == 3 ]] &&
  ! grep -q "home=$HOME " <<<"$pre" && [[ $(grep -c "corepack=$HOME/.cache/node/corepack " <<<"$pre") == 3 ]] &&
  ok "install, build and synthesis run in order, with no Node, CDK or AWS setting of the caller's" || bad "steps: $order // $pre"
dline=$(grep -E ':: -s exec cdk deploy' "$LOG")
[[ $dline == *"node= cdkvar= aws=prof secret=set cdkhome=$root/cdk fn= "* && $dline == *"awslink=$HOME/.aws "* && $dline != *"home=$HOME "* ]] &&
  ok "the AWS step sees AWS settings and ~/.aws, and no Node or CDK setting, CDK cache or function of yours" || bad "AWS step env: $dline"
! grep -q TopSecretValue1 "$LOG" && ok "no AWS secret appears on any command line" || bad "a secret reached a command line: $(grep -h TopSecretValue1 "$LOG" | cut -c1-120)"
grep -q -x -F "PNPM cwd=$root/src home=$root/home node= cdkvar= aws= secret= cdkhome=$root/cdk fn= corepack=$HOME/.cache/node/corepack awslink= config= :: install --frozen-lockfile --store-dir $root/store --config.side-effects-cache=false" "$LOG" &&
  ok "the install keeps to the lockfile, a store of its own and no build cache" || bad "install: $(grep ':: install' "$LOG")"
grep -q "uncommitted changes" "$TMP/out" && ok "uncommitted changes, a deleted file among them, are left out" || bad "no note"
! grep -q "^hint:" "$TMP/out" && ok "git adds no hints to the output" || bad "git hints: $(grep -m1 '^hint:' "$TMP/out")"
norefs && ok "no fetched reference is left behind" || bad "refs left: $(git for-each-ref refs/muster-deploy)"
git checkout -q -- . && rm -rf untracked.txt frontend/dist node_modules

# A caller's exported TMP, or exported shell options, change nothing.
DEP_ENV=TMP=/nonexistent/elsewhere dep "$C/staging.json" deploy --all
[[ $rc -eq 0 ]] && cdkline deploy >/dev/null && ok "an exported TMP of the caller's changes nothing" || bad "exported TMP ($rc): $(tail -2 "$TMP/out")"
DEP_ENV=SHELLOPTS=braceexpand:hashall:interactive-comments:noclobber dep "$C/staging.json" deploy --all
[[ $rc -eq 0 && -n $(grep '^PNPM' "$LOG") ]] && ! grep -q '^PNPM.* noclobber ' "$LOG" &&
  ok "exported shell options do not reach the clean steps" || bad "SHELLOPTS ($rc): $(grep -c noclobber "$LOG")"
touch "$FLAGS/synthfail"; dep "$C/staging.json" deploy --all; rm -f "$FLAGS/synthfail"; root=$(copyroot)
[[ $rc -eq 2 && $(<"$TMP/out") == *"synthesis failed"* && -z $(cdkline deploy) && -n $root && ! -e $root ]] &&
  ok "a failed synthesis deploys nothing and still removes the temporary folder" || bad "synth failure ($rc): $root"

dep "$C/staging.json" deploy
[[ $rc -eq 0 && $(cdkline deploy) == *"cdk deploy --app "*" || env=staging"* ]] && ok "a deploy with no options works" || bad "no options ($rc): $(tail -2 "$TMP/out")"

touch "$FLAGS/copyacct"; dep --copy "$C/staging.json" deploy; rm -f "$FLAGS/copyacct"
[[ $rc -eq 0 ]] && ! grep -q 'frontend -s build' "$LOG" && grep -q "exec cdk synth --quiet --app npx tsx bin/evidence-copy.ts" "$LOG" &&
  cdkline deploy >/dev/null && ok "--copy synthesizes the evidence-copy app, with no web build" || bad "--copy ($rc): $(cat "$LOG")"
cfg "$C/nocopy.json" 'del(.evidenceCopy)'; cfg "$C/offcopy.json" '.evidenceCopy.enabled = false'
dep --copy "$C/nocopy.json" deploy; refused "--copy without evidenceCopy" "does not enable evidenceCopy"
dep --copy "$C/offcopy.json" bootstrap; refused "--copy with evidenceCopy disabled" "does not enable evidenceCopy"

git checkout -q --detach HEAD~1
dep "$C/staging.json" deploy --all
[[ $rc -eq 0 && $(cdkline deploy) == *"index=built from one"* ]] && ok "an older commit on main deploys (a rollback)" || bad "rollback ($rc)"
git checkout -q main
dep --commit "$ZERO" "$C/staging.json" deploy --all
[[ $rc -eq 0 && $(cdkline deploy) == *"index=built from zero"* && $(<"$TMP/out") == *"not the one checked out"* ]] &&
  ok "--commit rolls back to a commit older than deploy.sh itself" || bad "--commit rollback ($rc): $(tail -2 "$TMP/out")"
git worktree add -q --detach "$TMP/wt" main
dep "$TMP/wt" "$C/staging.json" deploy --all
[[ $rc -eq 0 ]] && cdkline deploy >/dev/null && ok "a detached linked worktree deploys" || bad "worktree ($rc): $(tail -2 "$TMP/out")"
git worktree remove --force "$TMP/wt"

# ---- What a commit holds is what is copied: no replaced object, local archive rule or tar setting.
git checkout -q -b evil && echo evil > frontend/src/app.txt && git commit -qam evil && EVIL=$(git rev-parse HEAD) && git checkout -q main
git replace "$MAIN" "$EVIL"
dep "$C/staging.json" deploy --all
[[ $rc -eq 0 && $(cdkline deploy) == *"index=built from two"* ]] && ok "a replaced object changes nothing" || bad "replace ($rc): $(cdkline deploy)"
git replace -d "$MAIN" >/dev/null
echo 'frontend/src/app.txt export-ignore' > "$(git rev-parse --git-dir)/info/attributes"
dep "$C/staging.json" deploy --all; rm -f "$(git rev-parse --git-dir)/info/attributes"
[[ $rc -eq 2 && $(<"$TMP/out") == *"does not hold exactly its files"* && -z $(cdkline deploy) ]] &&
  ok "a local rule that drops a file from the copy stops the deploy" || bad "export-ignore ($rc): $(tail -2 "$TMP/out")"
TAR_OPTIONS=--exclude=app.txt dep "$C/staging.json" deploy --all
[[ $rc -eq 0 && $(cdkline deploy) == *"index=built from two"* ]] && ok "TAR_OPTIONS changes nothing" || bad "TAR_OPTIONS ($rc)"

# ---- Refusals, each for its own reason, before anything is installed or built.
git checkout -q -b unmerged && echo three > frontend/src/app.txt && git commit -qam three
dep "$C/staging.json" deploy --all; refused "a commit not on main" "is not on main"
norefs && ok "a refusal leaves no fetched reference behind" || bad "refs left after a refusal"
for script in restore.sh smoke-rebuild.sh smoke-restore.sh; do
  dep "$C/staging.json" run "$script"; refused "run $script from a commit not on main" "is not on main"
done
git checkout -q main
dep --commit unmerged "$C/staging.json" deploy --all; refused "--commit naming a commit not on main" "is not on main"
git checkout -q unmerged
OTHER="$TMP/other"; git clone -q "$REMOTE" "$OTHER"
GIT_DIR="$OTHER/.git" GIT_WORK_TREE="$OTHER" dep "$C/staging.json" deploy --all
refused "GIT_DIR pointing at another repository changes nothing" "is not on main"
git checkout -q main

# A commit main lost after the last fetch: pushed, fetched, then main is reset on the remote.
git checkout -q -b lost && echo four > frontend/src/app.txt && git commit -qam four && git push -q origin lost:main && git fetch -q origin
git push -q -f origin "$MAIN:main"
dep "$C/staging.json" deploy --all; refused "a commit main lost after the last fetch" "is not on main"
git checkout -q main && git fetch -q origin

cfg "$C/norepo.json" 'del(.deployRepository)'
dep "$C/norepo.json" deploy --all; refused "no deployRepository" "has no deployRepository"
cfg "$C/noaccount.json" 'del(.account)'
dep "$C/noaccount.json" deploy --all; refused "a checked configuration without its account" "must name its account and region"
cfg "$C/wrongrepo.json" '.deployRepository = "https://example.com/someone/else.git"'
dep "$C/wrongrepo.json" deploy --all; refused "a deployRepository no remote has" "no git remote has the address"
for look in "$REMOTE.extra" "${REMOTE^^}" "${REMOTE%.git}" "github.com/example-org/muster" "foo::$REMOTE"; do
  cfg "$C/look.json" ".deployRepository = \"$look\""
  dep "$C/look.json" deploy --all
  [[ $rc -eq 2 && $(calls) == 0 ]] && ok "refused: a deployRepository that only looks like the remote ($look)" || bad "look-alike $look accepted ($rc)"
done
for same in "file://$REMOTE" "$REMOTE/"; do
  cfg "$C/same.json" ".deployRepository = \"$same\""
  dep "$C/same.json" deploy --all
  [[ $rc -eq 0 ]] && ok "deployRepository $same names the same remote" || bad "same remote $same refused: $(tail -1 "$TMP/out")"
done
# Ports and the user part: compared on the address, never printed with a password.
git remote add web "https://user:S3CRET@127.0.0.1:9/org/muster.git"
cfg "$C/port.json" '.deployRepository = "https://127.0.0.1:8443/org/muster.git"'
dep "$C/port.json" deploy --all; refused "a deployRepository on another port" "no git remote has the address"
cfg "$C/case.json" '.deployRepository = "https://127.0.0.1:9/org/Muster.git"'
dep "$C/case.json" deploy --all; refused "a deployRepository differing in case" "no git remote has the address"
cfg "$C/at.json" '.deployRepository = "https://evil.example/@127.0.0.1:9/org/muster.git"'
dep "$C/at.json" deploy --all; refused "a deployRepository with the host hidden in its path" "no git remote has the address"
cfg "$C/secret.json" '.deployRepository = "https://user:S3CRET@example.com/org/other.git"'
dep "$C/secret.json" deploy --all
[[ $rc -eq 2 && $(<"$TMP/out") != *S3CRET* && $(<"$TMP/out") == *"no git remote has the address in deployRepository"* ]] &&
  ok "a refusal never prints a password from deployRepository" || bad "password printed: $(<"$TMP/out")"
cfg "$C/web.json" '.deployRepository = "https://127.0.0.1:9/org/muster.git"'
dep "$C/web.json" deploy --all
[[ $rc -eq 2 && $(<"$TMP/out") == *"checking against main of web (https://127.0.0.1:9/org/muster.git)"* &&
  $(<"$TMP/out") == *"cannot fetch main from web"* && $(<"$TMP/out") != *S3CRET* && $(calls) == 0 ]] &&
  ok "the matching remote's password is never printed, and a failed fetch deploys nothing" || bad "remote password ($rc): $(<"$TMP/out")"
git remote remove web
# The ssh short form's path is relative to the home folder there, unlike ssh://host/path.
git remote add short "git@git.example.com:org/muster.git"
for other in "ssh://git@git.example.com/org/muster.git" "git@git.example.com:/org/muster.git"; do
  cfg "$C/short.json" ".deployRepository = \"$other\""
  dep "$C/short.json" deploy --all; refused "another path than the short-form remote's ($other)" "no git remote has the address"
done
git remote remove short
# Over ssh the login says whose repository it is.
git remote add login "alice@git.example.com:muster.git"
cfg "$C/login.json" '.deployRepository = "ssh://bob@git.example.com/~/muster.git"'
dep "$C/login.json" deploy --all; refused "another ssh login's repository of the same name" "no git remote has the address"
git remote remove login
# Two remotes with the address: which main decides would be unclear.
git remote add twin "$REMOTE"
dep "$C/staging.json" deploy --all; refused "two remotes with the address" "2 git remotes have the address"
git remote remove twin
cfg "$C/hostq.json" '.deployRepository = "git@git.example.com?S3CRET:org/muster.git"'
dep "$C/hostq.json" deploy --all
[[ $rc -eq 2 && $(<"$TMP/out") == *"with no ? or #"* && $(<"$TMP/out") != *S3CRET* && $(calls) == 0 ]] &&
  ok "refused: a ? in the host of the short ssh form, never printed" || bad "host query ($rc): $(<"$TMP/out")"
# A bracketed IPv6 address names its host like any other.
git remote add v6 "https://[::1]:9/org/muster.git"
cfg "$C/v6.json" '.deployRepository = "https://[::1]:9/org/muster.git"'
dep "$C/v6.json" deploy --all
[[ $rc -eq 2 && $(<"$TMP/out") == *"checking against main of v6"* && $(<"$TMP/out") == *"cannot fetch main from v6"* && $(calls) == 0 ]] &&
  ok "an IPv6 address finds its remote" || bad "IPv6 ($rc): $(tail -2 "$TMP/out")"
git remote remove v6
cfg "$C/query.json" '.deployRepository = "https://git.example.com/org/muster.git?token=S3CRET"'
dep "$C/query.json" deploy --all
[[ $rc -eq 2 && $(<"$TMP/out") == *"with no ? or #"* && $(<"$TMP/out") != *S3CRET* && $(calls) == 0 ]] &&
  ok "refused: a deployRepository with a query, and its value is never printed" || bad "query ($rc): $(<"$TMP/out")"

git clone -q --depth 1 "file://$REMOTE" "$TMP/shallow"
mkdir -p "$TMP/shallow/scripts" && cp -p "$HERE/deploy.sh" "$HERE/check-deployed.sh" "$HERE/check-deployed.jq" "$TMP/shallow/scripts/" && git -C "$TMP/shallow" remote set-url origin "$REMOTE"
dep "$TMP/shallow" "$C/staging.json" deploy --all; refused "a shallow clone" "is shallow"
mv "$REMOTE" "$REMOTE.away"; dep "$C/staging.json" deploy --all; mv "$REMOTE.away" "$REMOTE"
refused "a failed fetch" "cannot fetch main"
dep "$TMP/nogit" "$C/staging.json" deploy --all; refused "outside git" "is not a git checkout"
git checkout -q -b linked && ln -s /etc/passwd frontend/src/link && git add -A && git commit -qm link && git push -q origin linked:main
dep "$C/staging.json" deploy --all; refused "a commit holding a symbolic link" "symbolic link"
git push -q -f origin "$MAIN:main" && git checkout -q main && git fetch -q origin

for opt in "-a x" "--app x" "--app=x" "--build x" "-o x" "--output x" "-c k=v" "--context k=v" "--plugin x" "--require-approval maybe" "--method=change-set"; do
  # shellcheck disable=SC2086
  dep "$C/staging.json" deploy $opt; refused "option $opt" "deploy:"
done
dep "$C/staging.json" deploy --force; refused "--force outside destroy" "for destroy only"
dep "$C/staging.json" bootstrap aws://123456789012/us-east-1; refused "a bootstrap target" "takes no target"
dep "$C/dev.json" run other.sh; refused "run with another script" "run takes"

dep "$C/staging.json" destroy muster-staging-web --exclusively --force --profile ops
[[ $rc -eq 0 && $(cdkline destroy) == *" muster-staging-web --exclusively --force --profile ops ||"* ]] &&
  ok "allowed options and stack names pass through" || bad "pass-through ($rc): $(cdkline destroy)"

# ---- bootstrap: the configuration's own target, always checked, reading a finished synthesis.
dep "$C/staging.json" bootstrap
line=$(cdkline bootstrap)
[[ $rc -eq 0 && $line == *"cdk bootstrap --app /"*" aws://123456789012/us-east-1 ||"* ]] &&
  grep -q 'exec cdk synth --quiet --app npx tsx bin/muster.ts' "$LOG" && grep -q 'frontend -s build' "$LOG" &&
  ok "bootstrap synthesizes the main app in the copy, then targets the configuration's account and region" ||
  bad "bootstrap ($rc): $(cat "$LOG")"
dep --copy "$C/staging.json" bootstrap --profile copy-admin
[[ $rc -eq 0 && $(cdkline bootstrap) == *" --profile copy-admin aws://210987654321/us-west-2 ||"* ]] &&
  grep -q 'exec cdk synth --quiet --app npx tsx bin/muster.ts' "$LOG" &&
  ok "--copy bootstraps the evidence copy's account and region" || bad "copy bootstrap ($rc): $(cdkline bootstrap)"
cfg "$C/samecopy.json" '.evidenceCopy = {enabled: true, region: "us-west-2"}'
dep --copy "$C/samecopy.json" bootstrap
[[ $rc -eq 0 && $(cdkline bootstrap) == *" aws://123456789012/us-west-2 ||"* ]] &&
  ok "--copy with a copy in the deployment's own account bootstraps the copy's region there" || bad "same-account copy bootstrap ($rc): $(tail -2 "$TMP/out")"
git checkout -q unmerged
dep "$C/dev.json" bootstrap; refused "bootstrap with a disposable configuration is checked too" "is not on main"

# ---- The deployed-state check (INV-DEP3): every deploy and destroy, both paths; previews and
# bootstraps never. Its rules have their own tests (scripts/test-check-deployed.sh).
git checkout -q main
dep "$C/staging.json" deploy --all --profile ops
root=$(copyroot) line=$(cdkline deploy)
chk=$(grep -E '^AWS .* :: --profile ops --output json sts get-caller-identity --region us-east-1 ' "$LOG")
[[ $rc -eq 0 && -n $chk && $chk == *" aws= home=$root/awshome cwd=$root/src/infrastructure "* && $line == *"--app $root/out --all --profile ops ||"* ]] &&
  [[ $(grep -n -E '^AWS .*cloudformation describe-stacks' "$LOG" | head -1 | cut -d: -f1) -lt $(grep -n '^CDK ' "$LOG" | cut -d: -f1) ]] &&
  ok "a checked deploy runs the check on its synthesized result, with the AWS step's settings, before CDK" ||
  bad "checked deploy's check ($rc): $chk // $line"
touch "$FLAGS/awsdeny"
for cfgfile in "$C/staging.json" "$C/dev.json"; do
  for command in deploy "destroy --force"; do
    # shellcheck disable=SC2086
    dep "$cfgfile" $command --all
    [[ $rc -eq 2 && $(<"$TMP/out") == *"the deployed-state check refused or could not check this ${command%% *}; nothing deployed"* &&
      -z $(cdkline "${command%% *}") ]] &&
      ok "a check that cannot read AWS stops a $command ($(basename "$cfgfile"))" || bad "awsdeny $command $cfgfile ($rc): $(tail -2 "$TMP/out")"
  done
done
rm -f "$FLAGS/awsdeny"; touch "$FLAGS/foreign"
for command in deploy "destroy --force"; do
  # shellcheck disable=SC2086
  dep "$C/dev.json" $command --all
  [[ $rc -eq 2 && $(<"$TMP/out") == *"refused: muster-dev-storage belongs to environment qa-dev, not dev"* && -z $(cdkline "${command%% *}") ]] &&
    ok "another installation's stack stops a disposable $command" || bad "foreign disposable $command ($rc): $(tail -3 "$TMP/out")"
done
rm -f "$FLAGS/foreign"; touch "$FLAGS/awsdeny"
dep "$C/dev.json" diff
[[ $rc -eq 0 && -n $(cdkline diff) ]] && ! grep -q '^AWS ' "$LOG" && ok "a preview runs no check" || bad "diff with check ($rc): $(cat "$LOG")"
dep "$C/staging.json" bootstrap
[[ $rc -eq 0 && -n $(cdkline bootstrap) ]] && ! grep -q '^AWS ' "$LOG" && ok "a bootstrap runs no check" || bad "bootstrap with check ($rc): $(cat "$LOG")"
rm -f "$FLAGS/awsdeny"
dep "$C/staging.json" deploy --all --allow storage/Evidence:remove --allow=ingestion/IamRoutes:enable
[[ $rc -eq 2 && $(<"$TMP/out") == *"refused: --allow storage/Evidence:remove matches nothing this deploy would do"* &&
  $(<"$TMP/out") == *"refused: --allow ingestion/IamRoutes:enable matches nothing"* && -z $(cdkline deploy) ]] &&
  ok "overrides reach the check, never CDK, and one that matches nothing refuses" || bad "unused override ($rc): $(tail -3 "$TMP/out")"
for bad in "--allow storage/Evidence" "--allow storage/Evidence:delete" "--allow ../x:remove" "--adopt muster-staging-web" \
  "--switch observations:1:2" "--switch inventory:1:2" "--rebuild-run r1" "--switch inventory:1:2 --rebuild-run bad/id" \
  "--switch inventory:01:2 --rebuild-run r1" "--switch inventory:2:2 --rebuild-run r1"; do
  # shellcheck disable=SC2086
  dep "$C/staging.json" deploy --all $bad; refused "a malformed or incomplete override ($bad)" "deploy:"
done
dep "$C/staging.json" diff --allow storage/Evidence:remove; refused "an override on a preview" "is for deploy or destroy"
dep "$C/staging.json" destroy --switch inventory:1:2 --rebuild-run r1; refused "--switch on destroy" "is for deploy"
# An older commit than main's latest: its configuration is also read with main's latest rules.
dep --commit "$ZERO" "$C/staging.json" deploy --all
root=$(copyroot)
[[ $rc -eq 0 && $(<"$TMP/out") == *"reading the configuration with the rules of main's latest commit"* ]] &&
  grep -q "^CHECKCONFIG root=$root/main app=two$" "$LOG" && [[ $(cdkline deploy) == *"index=built from zero"* ]] &&
  grep -q '^AWS .* :: --output json cloudformation describe-stacks --region us-east-1 --stack-name muster-staging-storage' "$LOG" &&
  ok "a deploy of an older commit reads the configuration with main's latest rules, and is checked against the stacks as they are" ||
  bad "older commit, main's rules ($rc): $(grep CHECKCONFIG "$LOG") // $(tail -2 "$TMP/out")"
touch "$FLAGS/configfail"; dep --commit "$ZERO" "$C/staging.json" deploy --all; rm -f "$FLAGS/configfail"
[[ $rc -eq 2 && $(<"$TMP/out") == *"does not pass the rules of main's latest commit; nothing deployed"* &&
  $(<"$TMP/out") == *"inventory.tableGenration is not a setting"* && -z $(cdkline deploy) && -z $(grep '^AWS ' "$LOG") ]] &&
  ok "a configuration main's latest rules refuse stops the deploy of an older commit" || bad "configfail ($rc): $(tail -2 "$TMP/out")"
dep "$C/staging.json" deploy --all
! grep -q '^CHECKCONFIG' "$LOG" && ok "a deploy of main's latest commit reads the configuration once, in its own synthesis" || bad "extra check-config"
# An operator script run from an older commit: its configuration is read with main's latest rules too.
dep --commit "$ONE" "$C/staging.json" run restore.sh
root=$(copyroot)
[[ $rc -eq 0 ]] && grep -q "^CHECKCONFIG root=$root/main app=two$" "$LOG" && grep -q '^RAN restore.sh ' "$LOG" &&
  [[ $(grep -c '^CHECKCONFIG' "$LOG") -eq 1 && $(<"$TMP/out") == *"has no configuration reader of its own; main's latest rules read the file above"* ]] &&
  ok "a run from an older commit reads the configuration with main's latest rules first" || bad "older run, main's rules ($rc): $(tail -2 "$TMP/out")"
touch "$FLAGS/configfail"; dep --commit "$ONE" "$C/staging.json" run restore.sh; rm -f "$FLAGS/configfail"
[[ $rc -eq 2 && $(<"$TMP/out") == *"does not pass the rules of main's latest commit"* ]] && ! grep -q '^RAN ' "$LOG" &&
  ok "a configuration main's latest rules refuse stops a run from an older commit" || bad "older run configfail ($rc): $(tail -2 "$TMP/out")"
# A run of main's latest commit reads the file as written too: the script's own rewrites of it
# would drop a key written twice before it checks them.
dep "$C/staging.json" run restore.sh
root=$(copyroot)
[[ $rc -eq 0 && $(grep -c '^CHECKCONFIG' "$LOG") -eq 1 ]] && grep -q "^CHECKCONFIG root=$root/src app=two$" "$LOG" &&
  [[ $(grep -n '^CHECKCONFIG\|^RAN ' "$LOG" | head -1) == *CHECKCONFIG* ]] &&
  ok "a run of main's latest commit reads the configuration with its rules before the script starts" || bad "run, own rules ($rc): $(grep -E '^(CHECKCONFIG|RAN)' "$LOG")"
touch "$FLAGS/configfail"; dep "$C/staging.json" run restore.sh; rm -f "$FLAGS/configfail"
[[ $rc -eq 2 && $(<"$TMP/out") == *"does not pass the rules of commit "* ]] && ! grep -q '^RAN ' "$LOG" &&
  ok "a configuration its own commit's rules refuse stops a run" || bad "run configfail ($rc): $(tail -2 "$TMP/out")"
dep "$C/dev.json" run smoke-restore.sh
[[ $rc -eq 0 && $(grep -E '^(CHECKCONFIG|RAN)' "$LOG" | cut -d' ' -f1-2 | tr '\n' ' ') == "CHECKCONFIG root=$REPO RAN smoke-restore.sh " ]] &&
  ok "a disposable run reads the configuration with the working folder's rules before the script starts" || bad "disposable run ($rc): $(grep -E '^(CHECKCONFIG|RAN)' "$LOG")"
touch "$FLAGS/configfail"; dep "$C/dev.json" run smoke-restore.sh; rm -f "$FLAGS/configfail"
[[ $rc -eq 2 && $(<"$TMP/out") == *"does not pass this working folder's rules; nothing run"* ]] && ! grep -q '^RAN ' "$LOG" &&
  ok "a configuration the working folder's rules refuse stops a disposable run" || bad "disposable run configfail ($rc): $(tail -2 "$TMP/out")"
# The script reads the file itself, so a run stops if it changed while it was being read.
for cfg in dev staging; do
  cp "$C/$cfg.json" "$TMP/$cfg.saved"; echo "$C/$cfg.json" > "$FLAGS/editconfig"
  dep "$C/$cfg.json" run smoke-restore.sh; rm -f "$FLAGS/editconfig"; cp "$TMP/$cfg.saved" "$C/$cfg.json"
  [[ $rc -eq 2 && $(<"$TMP/out") == *"changed since this run read it; nothing run"* ]] && ! grep -q '^RAN ' "$LOG" &&
    ok "a $cfg run stops when the configuration changed while it was read" || bad "$cfg run edited mid-read ($rc): $(tail -2 "$TMP/out")"
done
# The check is main's: a working folder's own copy of it judges only a disposable deploy.
printf '%s\n' '{notes: [], refusals: ["the working folder'"'"'s check"]}' > scripts/check-deployed.jq
dep "$C/staging.json" deploy --all; dep2=$rc
[[ $dep2 -eq 0 && -n $(cdkline deploy) ]] && ok "a checked deploy runs main's check, not the working folder's" || bad "checked deploy used the working folder's check ($dep2)"
dep "$C/dev.json" deploy --all
[[ $rc -eq 2 && $(<"$TMP/out") == *"refused: the working folder's check"* && -z $(cdkline deploy) ]] &&
  ok "a disposable deploy runs the working folder's check" || bad "disposable deploy ignored its check ($rc)"
git checkout -q -- scripts/check-deployed.jq
# A CDK setting that names a profile the check would not read.
echo '{"profile": "other"}' > infrastructure/cdk.json
dep "$C/dev.json" deploy --all
[[ $rc -eq 2 && $(<"$TMP/out") == *"names an AWS profile for CDK, which the deployed-state check would not use"* && -z $(cdkline deploy) ]] &&
  ok "a CDK profile setting stops a disposable deploy" || bad "cdk.json profile ($rc): $(tail -2 "$TMP/out")"
git checkout -q -- infrastructure/cdk.json
# CDK finds ~/.cdk.json through HOME, or the account's home when HOME is unset, from its own
# folder: the check must read the same file, so HOME must be set, as a full path.
for setting in HOME= -uHOME HOME=rel; do
  DEP_ENV=$setting dep "$C/dev.json" deploy --all
  [[ $rc -eq 2 && $(<"$TMP/out") == *"HOME is not set to a full path: CDK reads its own settings from your home folder"* && -z $(cdkline synth) ]] &&
    ok "a disposable deploy with HOME ${setting/-uHOME/unset} stops before synthesis" || bad "HOME $setting ($rc): $(tail -2 "$TMP/out")"
done
# The evidence copy's own app is checked in the copy's account, with that account's credentials.
dep --copy "$C/staging.json" deploy --all
[[ $rc -eq 2 && $(<"$TMP/out") == *"muster-staging-evidence-copy is for account 210987654321, but these credentials are for 123456789012"* && -z $(cdkline deploy) ]] &&
  ok "--copy is checked against the copy's account" || bad "--copy wrong account ($rc): $(tail -2 "$TMP/out")"
touch "$FLAGS/copyacct"; dep --copy "$C/staging.json" deploy --all; rm -f "$FLAGS/copyacct"
[[ $rc -eq 0 && -n $(cdkline deploy) ]] && grep -q -- '--stack-name muster-staging-evidence-copy' "$LOG" &&
  grep -q -- 'sts get-caller-identity --region us-west-2 ' "$LOG" &&
  ok "--copy with the copy account's credentials is checked in the copy's region and deployed" || bad "--copy ($rc): $(tail -4 "$TMP/out")"
git checkout -q unmerged

# ---- A preview runs from any commit, compares templates only, and leaves nothing behind.
dep "$C/norepo.json" diff --all
line=$(cdkline diff) root=$(copyroot)
[[ $rc -eq 0 && $line == *"cdk diff --app "*" --method=template --all || env=staging index=built from three"* &&
  $(<"$TMP/out") == *"a preview"* && -n $root && ! -e $root ]] &&
  ok "diff previews an unmerged commit, templates only, and its copy is removed" || bad "preview ($rc): $line"
git checkout -q main

# ---- The web files the deployment uploads must be the fresh build.
touch "$FLAGS/sortfail"; dep "$C/staging.json" deploy --all; rm -f "$FLAGS/sortfail"
[[ $rc -eq 2 && $(<"$TMP/out") == *"cannot list the web files; nothing deployed"* && -z $(cdkline deploy) ]] &&
  ok "a sort that fails stops the deploy, rather than comparing two empty lists" || bad "sortfail ($rc): $(tail -1 "$TMP/out")"
for flag in tamper nested genextra decoy rekey genlink gennewline; do
  touch "$FLAGS/$flag"; dep "$C/staging.json" deploy --all; rm -f "$FLAGS/$flag"
  [[ $rc -eq 2 && $(<"$TMP/out") == *"nothing deployed"* && -z $(cdkline deploy) ]] &&
    ok "a staged web asset that is not the fresh build ($flag) stops the deploy" || bad "$flag ($rc): $(tail -1 "$TMP/out")"
done

# ---- --refresh-site: the web deployment copies the build again, and the site must serve it.
dep "$C/dev.json" diff --refresh-site; refused "--refresh-site on a preview" "--refresh-site is for deploy"
dep "$C/dev.json" destroy --all --force --refresh-site; refused "--refresh-site on a destroy" "--refresh-site is for deploy"
cfg "$C/dev-noweb.json" '.environment = "dev" | .removalPolicy = "destroy" | .web.hosting = false'
dep "$C/dev-noweb.json" deploy --all --refresh-site; refused "--refresh-site without web hosting" "needs web.hosting"
dep "$C/dev.json" deploy muster-dev-storage --refresh-site; refused "--refresh-site without the web stack" "needs muster-dev-web in this deploy"
dep "$C/dev.json" deploy muster-dev-storage --profile muster-dev-web --refresh-site
refused "--refresh-site with the web stack's name only as a profile" "needs muster-dev-web in this deploy"
dep "$C/dev.json" deploy --all --refresh-site
marker=$(sed -n -E 's/^SYNTH env=dev refresh=(.*)$/\1/p' "$LOG")
[[ $rc -eq 0 && $marker =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{4}$ && -n $(cdkline deploy) ]] &&
  grep -q "^AWS .*cloudformation describe-stacks --region us-east-1 --stack-name muster-dev-web --query .* --output json$" "$LOG" &&
  [[ $(grep -c '^CURL ' "$LOG") -eq 2 ]] && grep -q '^CURL .* :: -q .* https://site.example.com/index.html$' "$LOG" &&
  grep -q '^CURL .* :: -q .* https://site.example.com/assets/app-0a1b2c3d.js$' "$LOG" &&
  [[ $(<"$TMP/out") == *"the site at https://site.example.com serves this build"* ]] &&
  ok "--refresh-site hands synthesis a fresh marker, then checks the served page and a hashed file against the build" ||
  bad "refresh ($rc): $marker // $(tail -3 "$TMP/out")"
dep "$C/dev.json" deploy --all
[[ $rc -eq 0 && $(grep -c '^SYNTH env=dev refresh=$' "$LOG") -eq 1 && $(grep -c '^CURL ' "$LOG") -eq 0 ]] &&
  ok "without --refresh-site, no marker and no fetch" || bad "no refresh ($rc): $(grep -E '^(SYNTH|CURL)' "$LOG")"
# A checked configuration fetches in the cleaned environment: no AWS secret, no function of yours,
# and the real curl even when a function by that name is exported.
leakfn() { :; }; eval "curl() { echo FNCURL >> '$LOG'; }"; export -f leakfn curl
AWS_SECRET_ACCESS_KEY=TopSecretValue1 dep "$C/staging.json" deploy muster-staging-web --profile ops --refresh-site
export -n -f leakfn curl; unset -f leakfn curl
[[ $rc -eq 0 && $(<"$TMP/out") == *"serves this build"* ]] &&
  grep -q "^AWS aws=.*:: --profile ops cloudformation describe-stacks .*--stack-name muster-staging-web " "$LOG" &&
  [[ $(grep -c '^CURL secret= fn= :: -q ' "$LOG") -eq 2 ]] && ! grep -q FNCURL "$LOG" &&
  ok "--refresh-site on a checked configuration, the web stack named, asks with the profile CDK used and fetches in a clean environment" ||
  bad "refresh named ($rc): $(grep -E '^(AWS .*--query|CURL|FNCURL)' "$LOG") // $(tail -2 "$TMP/out")"
# A build whose web deployment ignores the marker (a commit from before --refresh-site) is not deployed.
touch "$FLAGS/nomarker"
for cfgf in dev staging; do
  dep "$C/$cfgf.json" deploy --all --refresh-site
  [[ $rc -eq 2 && -z $(cdkline deploy) && $(grep -c '^CURL ' "$LOG") -eq 0 &&
    $(tail -1 "$TMP/out") == *"does not carry the --refresh-site marker"*"nothing deployed" ]] &&
    ok "--refresh-site stops before deploying a build without its marker ($cfgf)" || bad "nomarker $cfgf ($rc): $(tail -1 "$TMP/out")"
done
rm -f "$FLAGS/nomarker"
for flag in servedstale servedstaleasset curlfail noweburl; do
  touch "$FLAGS/$flag"; dep "$C/dev.json" deploy --all --refresh-site; rm -f "$FLAGS/$flag"
  [[ $rc -eq 2 && -n $(cdkline deploy) && $(tail -1 "$TMP/out") == "deploy: deployed, but "* ]] &&
    ok "--refresh-site fails, after the deploy, when the site cannot be shown to serve this build ($flag)" ||
    bad "$flag ($rc): $(tail -1 "$TMP/out")"
done

# ---- run: the operator script runs from the prepared copy, in the clean environment.
NODE_OPTIONS=--trace-warnings SMOKE_CONFIRM=staging MUSTER_DEPLOY_ROOT=/x dep "$C/staging.json" run restore.sh --run-id r1
ran=$(grep '^RAN restore.sh' "$LOG") root=$(copyroot)
handed=$(sed -E 's/.* config=([^ ]*) .*/\1/' <<<"$ran")
[[ $rc -eq 0 && -n $handed && $handed != "$C/staging.json" &&
  $ran == *" root=$root/src deployroot=$root/src repo=$REMOTE config=$handed own=$C/staging.json same=yes state=$HOME/.muster-restore smoke=staging node= args=$handed --run-id r1" ]] &&
  ok "run executes restore.sh from the prepared copy, on the checked copy of the configuration, in the clean environment" || bad "run ($rc): $ran"
MUSTER_CONFIG_ORIGINAL=/etc/passwd dep "$C/staging.json" run restore.sh --run-id r1
[[ $rc -eq 0 && $(grep '^RAN restore.sh' "$LOG") == *" own=$C/staging.json "* ]] &&
  ok "a file named in the caller's MUSTER_CONFIG_ORIGINAL is not the one a script may update" || bad "caller's original: $(grep '^RAN' "$LOG")"
MUSTER_RESTORE_STATE=rel/state dep "$C/staging.json" run restore.sh --run-id r2
[[ $rc -eq 0 && $(grep '^RAN restore.sh' "$LOG") == *" state=$REPO/rel/state "* ]] &&
  ok "a relative restore state folder stays where it was named, outside the copy" || bad "relative state: $(grep '^RAN' "$LOG")"
dep "$C/staging.json" run smoke-rebuild.sh --preflight
ran=$(grep '^RAN smoke-rebuild.sh' "$LOG")
[[ $rc -eq 0 && $ran == *" own=$C/staging.json same=yes "*"args=--preflight" ]] &&
  ok "run gives smoke-rebuild.sh the configuration in MUSTER_CONFIG" || bad "run smoke-rebuild ($rc): $ran"
dep "$C/staging.json" run smoke-restore.sh
[[ $rc -eq 0 && $(grep '^RAN smoke-restore.sh' "$LOG") == *"args=" ]] && ok "run smoke-restore.sh with no arguments works" || bad "run smoke-restore ($rc)"
dep "$C/staging.json" run smoke-rebuild.sh "$C/dev.json"; refused "smoke-rebuild.sh with another configuration" "takes only --preflight"
dep "$C/staging.json" run smoke-restore.sh "$C/dev.json"; refused "smoke-restore.sh with another configuration" "takes only --clean-up FOLDER"
dep "$C/staging.json" run smoke-restore.sh --clean-up; refused "smoke-restore.sh --clean-up without a folder" "takes only --clean-up FOLDER"
dep "$C/staging.json" run smoke-restore.sh --clean-up /kept --other; refused "smoke-restore.sh --clean-up with more" "takes only --clean-up FOLDER"
dep "$C/staging.json" run smoke-restore.sh --clean-up "/kept/a b"
[[ $rc -eq 0 && $(grep '^RAN smoke-restore.sh' "$LOG") == *"args=--clean-up /kept/a b" ]] && ok "run passes smoke-restore.sh the folder to clean up" || bad "run clean-up ($rc): $(tail -2 "$TMP/out")"
dep "$C/staging.json" run smoke-restore.sh --clean-up kept/here
[[ $rc -eq 0 && $(grep '^RAN smoke-restore.sh' "$LOG") == *"args=--clean-up $REPO/kept/here" ]] && ok "a relative one is where it was named, outside the copy" || bad "relative clean-up ($rc): $(tail -2 "$TMP/out")"

# ---- Recovery scripts that main's latest commit does not list do not run. In a repository of its own.
R2="$TMP/remote2.git" REPO2="$TMP/repo2"
git clone -q --bare "$REMOTE" "$R2" && git clone -q "$R2" "$REPO2" && cfg "$C/rv.json" ".deployRepository = \"$R2\"" || bad "cannot make the second repository"
later() { (cd "$REPO2" && git checkout -q main && "$@" && git add -A && git commit -qm later && git push -q origin main && git fetch -q origin); }
OLD=$(git -C "$REPO2" rev-parse origin/main)
WAS=$(cat "$REPO2/scripts/recovery-accepted.txt")
later bash -c 'echo "echo a safeguard" >> scripts/scratch-table.sh; bash scripts/recovery-checksum.sh > scripts/recovery-accepted.txt' || bad "cannot commit a later safeguard"
for s in restore.sh smoke-rebuild.sh smoke-restore.sh; do
  dep "$REPO2" --commit "$OLD" "$C/rv.json" run "$s"
  [[ $rc -eq 2 && $(<"$TMP/out") == *"has other recovery scripts than those main's latest commit accepts"*"A restore that commit began can be finished only while"* ]] && ! grep -q '^RAN ' "$LOG" &&
    ok "an older commit's $s without main's safeguards does not run" || bad "older $s ($rc): $(tail -2 "$TMP/out")"
done
dep "$REPO2" "$C/rv.json" run restore.sh
[[ $rc -eq 0 ]] && grep -q '^RAN restore.sh' "$LOG" && ok "main's latest recovery scripts run" || bad "latest recovery ($rc): $(tail -2 "$TMP/out")"
# Kept on main's list, with the reason, the older ones run; part of a checksum is not on the list.
later bash -c 'echo "$1 as safe: the change was to a message only" >> scripts/recovery-accepted.txt' _ "$WAS" || bad "cannot commit an older line"
dep "$REPO2" --commit "$OLD" "$C/rv.json" run restore.sh
[[ $rc -eq 0 ]] && grep -q '^RAN restore.sh' "$LOG" && ok "an older commit's recovery scripts run while main lists them" || bad "listed older ($rc): $(tail -2 "$TMP/out")"
later bash -c 'sed -i "s/^$1/${1}0/" scripts/recovery-accepted.txt' _ "$WAS" || bad "cannot commit another line"
dep "$REPO2" --commit "$OLD" "$C/rv.json" run restore.sh
[[ $rc -eq 2 ]] && ! grep -q '^RAN ' "$LOG" && ok "and not on a line that only begins like theirs" || bad "longer line ($rc): $(tail -2 "$TMP/out")"
later rm scripts/recovery-accepted.txt || bad "cannot commit without the list"
dep "$REPO2" --commit "$OLD" "$C/rv.json" run restore.sh
[[ $rc -eq 2 && $(<"$TMP/out") == *"does not say which recovery scripts are safe to run"* ]] && ! grep -q '^RAN ' "$LOG" &&
  ok "with no list on main, an older commit's scripts do not run" || bad "no list on main ($rc): $(tail -2 "$TMP/out")"

# ---- The real operator scripts refuse a checked configuration outside a prepared copy.
mkdir -p "$TMP/ops/scripts" "$TMP/ops/infrastructure"
for s in restore.sh smoke-rebuild.sh smoke-restore.sh log-names.sh installation.sh scratch-table.sh; do cp "$HERE/$s" "$TMP/ops/scripts/"; done
cfg "$C/ops-retain.json" '.processing = {enabled: true}'
cfg "$C/ops-destroy.json" '.processing = {enabled: true} | .removalPolicy = "destroy"'
cfg "$C/ops-norepo.json" '.processing = {enabled: true} | del(.deployRepository)'
op() { : > "$LOG"; (cd "$TMP/ops" && env "$@") > "$TMP/out" 2>&1; rc=$?; }
want="checked configuration (INV-DEP1)" in=(MUSTER_DEPLOY_ROOT="$TMP/ops" MUSTER_DEPLOY_REPOSITORY="$REMOTE")
# Before any of the checkout's own code, the configuration's reader included.
refuses() { [[ $rc -ne 0 && $(<"$TMP/out") == *"$want"* ]] && ! grep -qE '^(PNPM|CDK|RAN|AWS|CHECKCONFIG)' "$LOG" && ok "$1" || bad "$1 ($rc): $(tail -2 "$TMP/out")"; }
goes_on() { [[ $(<"$TMP/out") != *"$want"* ]] && grep -q '^AWS .* :: sts get-caller-identity' "$LOG" && ok "$1" || bad "$1 ($rc): $(tail -2 "$TMP/out") // $(cat "$LOG")"; }
op bash "$TMP/ops/scripts/restore.sh" "$C/ops-retain.json" --run-id r1 --yes
refuses "restore.sh refuses outside a prepared copy, before any AWS call"
op SMOKE_CONFIRM=staging VERIFY_CONFIRM=staging bash "$TMP/ops/scripts/smoke-rebuild.sh" "$C/ops-retain.json"
refuses "smoke-rebuild.sh refuses outside a prepared copy, before any AWS call"
op SMOKE_CONFIRM=staging bash "$TMP/ops/scripts/smoke-restore.sh" "$C/ops-destroy.json"
refuses "smoke-restore.sh refuses outside a prepared copy, before any AWS call"
op "${in[@]}" bash "$TMP/ops/scripts/restore.sh" "$C/ops-retain.json" --run-id r1 --yes
goes_on "restore.sh goes on inside a prepared copy for its repository, to its first AWS call"
op "${in[@]}" SMOKE_CONFIRM=staging VERIFY_CONFIRM=staging bash "$TMP/ops/scripts/smoke-rebuild.sh" "$C/ops-retain.json"
goes_on "smoke-rebuild.sh goes on inside a prepared copy for its repository, to its first AWS call"
op "${in[@]}" SMOKE_CONFIRM=staging bash "$TMP/ops/scripts/smoke-restore.sh" "$C/ops-destroy.json"
goes_on "smoke-restore.sh goes on inside a prepared copy for its repository, to its first AWS call"
op MUSTER_DEPLOY_ROOT="$TMP/ops" MUSTER_DEPLOY_REPOSITORY="https://example.com/someone/else.git" bash "$TMP/ops/scripts/restore.sh" "$C/ops-retain.json" --run-id r1 --yes
refuses "a copy prepared for another repository does not count"
op MUSTER_DEPLOY_ROOT="$TMP/ops" bash "$TMP/ops/scripts/restore.sh" "$C/ops-retain.json" --run-id r1 --yes
refuses "a prepared-copy root without its repository does not count"
op MUSTER_DEPLOY_ROOT="$TMP/ops" MUSTER_DEPLOY_REPOSITORY= bash "$TMP/ops/scripts/restore.sh" "$C/ops-norepo.json" --run-id r1 --yes
refuses "a configuration and a copy that both name no repository do not count"
op "${in[@]}" bash "$TMP/ops/scripts/restore.sh" "$C/ops-norepo.json" --run-id r1 --yes
refuses "a configuration with no deployRepository does not count"
op MUSTER_DEPLOY_ROOT="$TMP/elsewhere" MUSTER_DEPLOY_REPOSITORY="$REMOTE" bash "$TMP/ops/scripts/restore.sh" "$C/ops-retain.json" --run-id r1 --yes
refuses "a copy prepared elsewhere does not count"

[[ $fails -eq 0 ]] && echo "PASS deploy" || { echo "FAIL deploy: $fails"; exit 1; }
