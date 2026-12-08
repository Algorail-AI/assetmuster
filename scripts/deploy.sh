#!/usr/bin/env bash
# Run a CDK step for a deployment configuration (INV-DEP1).
#
#   scripts/deploy.sh [--copy] CONFIG diff|deploy|destroy [STACK...] [OPTIONS]
#   scripts/deploy.sh [--copy] CONFIG bootstrap [--profile NAME]
#   scripts/deploy.sh CONFIG run restore.sh|smoke-rebuild.sh|smoke-restore.sh [ARGS...]
#
# --copy selects the evidence-copy app (bin/evidence-copy.ts) instead of the main one. OPTIONS are
# --all, --exclusively (-e), --require-approval VALUE, --profile NAME and, for destroy, --force
# (-f). Nothing else reaches CDK: no other app, saved build or context. bootstrap takes no target;
# it bootstraps the account and region the configuration names (with --copy, the evidence copy's).
#
# A configuration is disposable when its environment is dev or test and its removalPolicy is
# destroy. Its stacks are deployed from this working folder, as they are. Every other
# configuration is checked, and so is every bootstrap, since that changes CDK's shared setup stack
# in the account:
#   - deployRepository in the configuration names the repository whose main branch may deploy;
#     a git remote with that address must exist, and its main is fetched afresh;
#   - the checked-out commit must be on that main (an older commit is fine: a rollback);
#   - the commit must hold no symbolic link or submodule;
#   - the commit's own files are then copied into a temporary folder (git archive), packages are
#     installed there afresh into a temporary store, the web interface is built there, the app is
#     synthesized there, the staged web files must match that fresh build, and CDK deploys exactly
#     that synthesized result. Nothing left in the working folder can reach the deployment.
# diff on a checked configuration is a preview: it runs from any commit, in the same kind of copy,
# which is removed afterwards. run prepares the copy, with every check, and runs the operator
# script from it; given a checked configuration, those scripts refuse to start anywhere else.
#
# A guard against mistakes, not a security boundary: running CDK or CloudFormation by hand, or
# acting in AWS directly, is outside it. AWS permissions are the boundary.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

die() { echo "deploy: $*" >&2; exit 2; }
note() { echo "deploy: $*" >&2; }
usage() { sed -n '2,6p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }

for tool in git jq pnpm tar; do command -v "$tool" >/dev/null || die "$tool is required"; done

APP_MAIN='npx tsx bin/muster.ts'
APP_COPY='npx tsx bin/evidence-copy.ts'
APP=$APP_MAIN COPY=0
if [[ ${1:-} == --copy ]]; then APP=$APP_COPY COPY=1; shift; fi
[[ $# -ge 2 ]] || usage
CONFIG=$1 COMMAND=$2; shift 2
[[ -f $CONFIG ]] || die "no configuration file at $CONFIG"
CONFIG="$(cd "$(dirname "$CONFIG")" && pwd -P)/$(basename "$CONFIG")"
jq -e 'type == "object"' "$CONFIG" >/dev/null 2>&1 || die "$CONFIG is not a JSON object"

# ---- What reaches CDK: a short list of options, checked one by one.
CDK_ARGS=() SCRIPT='' SCRIPT_ARGS=()
case $COMMAND in
  diff | deploy | destroy)
    while [[ $# -gt 0 ]]; do
      case $1 in
        --all | --exclusively | -e) CDK_ARGS+=("$1") ;;
        --force | -f) [[ $COMMAND == destroy ]] || die "$1 is for destroy only"; CDK_ARGS+=("$1") ;;
        --require-approval) [[ ${2:-} =~ ^(never|any-change|broadening)$ ]] || die "--require-approval takes never, any-change or broadening"
          CDK_ARGS+=("$1" "$2"); shift ;;
        --require-approval=*) [[ ${1#*=} =~ ^(never|any-change|broadening)$ ]] || die "--require-approval takes never, any-change or broadening"
          CDK_ARGS+=("$1") ;;
        --profile) [[ ${2:-} =~ ^[A-Za-z0-9._-]+$ ]] || die "--profile takes a profile name"; CDK_ARGS+=("$1" "$2"); shift ;;
        --profile=*) [[ ${1#*=} =~ ^[A-Za-z0-9._-]+$ ]] || die "--profile takes a profile name"; CDK_ARGS+=("$1") ;;
        -*) die "$1 is not passed to CDK (allowed: --all, --exclusively, --require-approval, --profile, --force for destroy)" ;;
        *) [[ $1 =~ ^[A-Za-z0-9*][A-Za-z0-9*-]*$ ]] || die "not a stack name: $1"; CDK_ARGS+=("$1") ;;
      esac
      shift
    done ;;
  bootstrap)
    while [[ $# -gt 0 ]]; do
      case $1 in
        --profile) [[ ${2:-} =~ ^[A-Za-z0-9._-]+$ ]] || die "--profile takes a profile name"; CDK_ARGS+=("$1" "$2"); shift ;;
        --profile=*) [[ ${1#*=} =~ ^[A-Za-z0-9._-]+$ ]] || die "--profile takes a profile name"; CDK_ARGS+=("$1") ;;
        *) die "bootstrap takes no target or other option ($1): it bootstraps the account and region the configuration names" ;;
      esac
      shift
    done ;;
  run)
    [[ $COPY -eq 0 ]] || die "--copy does not apply to run"
    SCRIPT=${1:-}; shift || true
    # The script works on the configuration given here: restore.sh takes it as its argument, the
    # smoke scripts read it from MUSTER_CONFIG.
    case $SCRIPT in
      restore.sh) SCRIPT_ARGS=("$CONFIG" "$@") ;;
      smoke-rebuild.sh) [[ $# -eq 0 || ($# -eq 1 && $1 == --preflight) ]] ||
          die "smoke-rebuild.sh takes only --preflight here; its configuration is $CONFIG"
        SCRIPT_ARGS=("$@") ;;
      smoke-restore.sh) [[ $# -eq 0 ]] || die "smoke-restore.sh takes no arguments here; its configuration is $CONFIG" ;;
      *) die "run takes restore.sh, smoke-rebuild.sh or smoke-restore.sh" ;;
    esac ;;
  *) usage ;;
esac

ENVIRONMENT=$(jq -r '.environment // ""' "$CONFIG")
REMOVAL=$(jq -r '.removalPolicy // ""' "$CONFIG")
HOSTING=$(jq -r 'if .web.hosting == true then "true" else "false" end' "$CONFIG")
DISPOSABLE=0
[[ ($ENVIRONMENT == dev || $ENVIRONMENT == test) && $REMOVAL == destroy ]] && DISPOSABLE=1
WEB=0
[[ $COPY -eq 0 && $HOSTING == true && $COMMAND != bootstrap ]] && WEB=1
if [[ $COMMAND == bootstrap ]]; then
  # The configuration's own account and region (with --copy, the evidence copy's). A bootstrap
  # given an account and region does not run the app, so nothing is built or synthesized for it.
  if [[ $COPY -eq 1 ]]; then
    TARGET_ACCOUNT=$(jq -r '.evidenceCopy.account // .account // ""' "$CONFIG")
    TARGET_REGION=$(jq -r '.evidenceCopy.region // .region // ""' "$CONFIG")
  else
    TARGET_ACCOUNT=$(jq -r '.account // ""' "$CONFIG") TARGET_REGION=$(jq -r '.region // ""' "$CONFIG")
  fi
  [[ $TARGET_ACCOUNT =~ ^[0-9]{12}$ && $TARGET_REGION =~ ^[a-z]{2}(-gov)?(-iso[a-z]?)?-[a-z]+-[0-9]$ ]] ||
    die "$CONFIG names no account and region to bootstrap"
fi

# ---- A disposable configuration: this working folder, as it is.
if [[ $DISPOSABLE -eq 1 && $COMMAND != bootstrap ]]; then
  if [[ $COMMAND == run ]]; then
    exec env MUSTER_CONFIG="$CONFIG" MUSTER_DEPLOY_CONFIG="$CONFIG" bash "$ROOT/scripts/$SCRIPT" "${SCRIPT_ARGS[@]}"
  fi
  if [[ $WEB -eq 1 ]]; then
    pnpm --dir "$ROOT" --filter @muster/frontend -s build >&2 || die "cannot build the web interface"
  fi
  cd "$ROOT/infrastructure"
  exec env MUSTER_CONFIG="$CONFIG" pnpm -s exec cdk "$COMMAND" --app "$APP" "${CDK_ARGS[@]}"
fi

# ---- A checked configuration, or a bootstrap.
# Git reads this checkout only: no setting in the environment may point it elsewhere.
while read -r var; do unset "$var"; done < <(compgen -e | grep '^GIT_' || true)
export GIT_TERMINAL_PROMPT=0
g() { git -C "$ROOT" "$@"; }
top=$(g rev-parse --show-toplevel 2>/dev/null) || die "$ROOT is not a git checkout: deploy from a clone of the repository"
[[ "$(cd "$top" && pwd -P)" == "$ROOT" ]] || die "$ROOT is not the top of a git checkout"
COMMIT=$(g rev-parse --verify --quiet 'HEAD^{commit}') || die "no commit is checked out"
[[ $(g rev-parse --is-shallow-repository) == false ]] ||
  die "this clone is shallow, so its history cannot be checked: run git fetch --unshallow"

if [[ $COMMAND == diff ]]; then
  note "a preview of $COMMIT; a deploy of this configuration needs a commit on the designated main"
else
  # norm URL: host and path, lower case, without a scheme, user, port, trailing slash or .git.
  norm() {
    local u=${1,,}
    u=${u%/}; u=${u%.git}; u=${u%/}
    case $u in
      *://*) u=${u#*://}; u=${u#*@}; local host=${u%%/*} path=${u#*/}; u="${host%%:*}/$path" ;;
      *@*:*) u=${u#*@}; u="${u%%:*}/${u#*:}" ;;
    esac
    printf '%s' "$u"
  }
  WANT=$(jq -r 'if (.deployRepository | type) == "string" then .deployRepository else "" end' "$CONFIG")
  [[ -n $WANT ]] || die "$CONFIG has no deployRepository: name the repository whose main branch may deploy (see infrastructure/config/dev.example.json)"
  REMOTE=''
  while read -r r; do
    [[ -n $r ]] || continue
    if [[ $(norm "$(g remote get-url "$r")") == "$(norm "$WANT")" ]]; then REMOTE=$r; break; fi
  done < <(g remote)
  [[ -n $REMOTE ]] || die "no git remote has the address $WANT (deployRepository); add one with git remote add"
  note "checking against main of $REMOTE ($(g remote get-url "$REMOTE"))"
  g fetch --quiet --no-tags "$REMOTE" "+refs/heads/main:refs/remotes/$REMOTE/main" ||
    die "cannot fetch main from $REMOTE; nothing deployed"
  g merge-base --is-ancestor "$COMMIT" "refs/remotes/$REMOTE/main" ||
    die "commit $COMMIT is not on main of $REMOTE: merge it first, or check out main"
fi
if [[ -n $(g ls-tree -r "$COMMIT" | awk '$1 == "120000" || $1 == "160000"') ]]; then
  die "commit $COMMIT holds a symbolic link or submodule, which could point the build outside the repository"
fi
[[ -z $(g status --porcelain) ]] || note "uncommitted changes in $ROOT are left out: the copy holds commit $COMMIT only"

# ---- A fresh copy of the commit, built in a temporary folder.
TMP=$(mktemp -d) || die "cannot create a temporary directory"
[[ -n $TMP && -d $TMP && $TMP != / ]] || die "no temporary directory"
TMP=$(cd "$TMP" && pwd -P)
trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/src" "$TMP/home" "$TMP/store"
g archive --format=tar "$COMMIT" | tar -x -C "$TMP/src" || die "cannot copy commit $COMMIT"

# Installs, builds and synthesis see only PATH, a temporary HOME and any proxy settings (with
# the extra certificate authority a TLS-inspecting proxy needs).
clean_env=(env -i PATH="$PATH" HOME="$TMP/home")
for var in HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy NODE_EXTRA_CA_CERTS; do
  [[ -n ${!var:-} ]] && clean_env+=("$var=${!var}")
done
note "installing packages afresh in $TMP/src"
(cd "$TMP/src" && "${clean_env[@]}" pnpm install --frozen-lockfile --store-dir "$TMP/store" \
  --config.side-effects-cache=false >&2) || die "the package install failed; nothing deployed"
if [[ $WEB -eq 1 ]]; then
  (cd "$TMP/src" && "${clean_env[@]}" pnpm --filter @muster/frontend -s build >&2) ||
    die "cannot build the web interface; nothing deployed"
fi

if [[ $COMMAND == run ]]; then
  note "running $SCRIPT from $TMP/src"
  (cd "$TMP/src" && MUSTER_CONFIG="$CONFIG" MUSTER_DEPLOY_ROOT="$TMP/src" MUSTER_DEPLOY_CONFIG="$CONFIG" \
    bash "$TMP/src/scripts/$SCRIPT" "${SCRIPT_ARGS[@]}") && rc=0 || rc=$?
  exit "$rc"
fi

# The last step runs with your AWS settings, and reads the synthesized result only: no app code.
cdk() { (cd "$TMP/src/infrastructure" && env -u NODE_OPTIONS MUSTER_CONFIG="$CONFIG" pnpm -s exec cdk "$@"); }
if [[ $COMMAND == bootstrap ]]; then
  cdk bootstrap "${CDK_ARGS[@]}" "aws://$TARGET_ACCOUNT/$TARGET_REGION"
  exit
fi

(cd "$TMP/src/infrastructure" && "${clean_env[@]}" MUSTER_CONFIG="$CONFIG" pnpm -s exec cdk synth --quiet \
  --app "$APP" --output "$TMP/out" >&2) || die "synthesis failed; nothing deployed"

# The web files CDK staged must be exactly the fresh build (the generated config.json aside).
if [[ $WEB -eq 1 ]]; then
  staged=()
  for d in "$TMP/out"/asset.*/; do [[ -f $d/index.html ]] && staged+=("${d%/}"); done
  [[ ${#staged[@]} -eq 1 ]] || die "expected one staged web asset, found ${#staged[@]}; nothing deployed"
  diff -r -x config.json "$TMP/src/frontend/dist" "${staged[0]}" >/dev/null ||
    die "the staged web files differ from the fresh build; nothing deployed"
fi

cdk "$COMMAND" --app "$TMP/out" "${CDK_ARGS[@]}"
