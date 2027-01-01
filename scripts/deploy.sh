#!/usr/bin/env bash
# Run a CDK step for a deployment configuration (INV-DEP1).
#
#   scripts/deploy.sh [--copy] [--commit REF] CONFIG diff|deploy|destroy [STACK...] [OPTIONS]
#   scripts/deploy.sh [--copy] [--commit REF] CONFIG bootstrap [--profile NAME]
#   scripts/deploy.sh [--commit REF] CONFIG run restore.sh|smoke-rebuild.sh|smoke-restore.sh [ARGS...]
#
# --copy selects the evidence-copy app (bin/evidence-copy.ts) instead of the main one, and needs
# evidenceCopy.enabled. --commit deploys another commit than the one checked out (a rollback to a
# commit older than this script, say). OPTIONS are --all, --exclusively (-e), --require-approval
# VALUE, --profile NAME and, for destroy, --force (-f). Nothing else reaches CDK: no other app,
# build, output or context. The deployed-state check's overrides are OPTIONS too, for it alone:
# --allow STACK/LOGICAL-ID:OPERATION and --adopt STACK-ID for deploy and destroy, and
# --switch inventory:FROM:TO with --rebuild-run RUN-ID for deploy (scripts/check-deployed.sh).
# --refresh-site, for a deploy that includes the web stack, makes the web deployment copy this
# build to the site even when nothing else changed, then fetches the site's index.html and one
# hashed file it names and compares them with the build just uploaded (docs/operations/
# web-interface.md says when: after a web rollback CloudFormation had to complete by skipping
# that copy). bootstrap takes no target: it bootstraps the account and region the
# configuration names (with --copy, the evidence copy's). CDK reads the app even to bootstrap, so
# bootstrap synthesizes the main app first, as deploy does. diff compares templates only, so it
# changes nothing in AWS.
#
# The configuration file is read once, into a private copy that every check and step uses.
#
# A configuration is disposable when its environment is dev or test and its removalPolicy is
# destroy. Its stacks are deployed from this working folder, as they are. Every other
# configuration is checked, and so is every bootstrap, since that changes a setup stack the whole
# account and region share:
#   - the configuration names its account and region, and deployRepository: the repository whose
#     main branch may deploy it, spelled as a git remote here spells it;
#   - that main is fetched afresh, and the commit must be on it (an older one is fine: a rollback);
#   - the commit must hold no symbolic link or submodule;
#   - the commit is copied into a temporary folder, and every file there is checked against the
#     commit's own record of it; packages are installed there afresh, the web interface is built
#     and the app synthesized there, the web files CDK staged must be exactly that build, and CDK
#     deploys exactly that synthesized result;
#   - installing, building and synthesizing see only PATH, a temporary home and proxy settings;
#     CDK's AWS step also sees your AWS_* settings and your ~/.aws folder, and nothing else of
#     yours: no Node, npm or CDK setting, and no CDK cache. Settings are handed over in the
#     environment only, never on a command line, where other users could read an AWS secret.
# Every deploy and destroy, disposable or checked, synthesizes into a temporary folder, runs the
# deployed-state check (scripts/check-deployed.sh, INV-DEP3) on that result with your AWS settings,
# and hands CDK exactly that result. The check is read-only, needs the aws CLI, and refuses what
# would lose data or widen access unless an override names it. On a checked configuration it runs
# from the checked copy of main's latest commit, so its rules are today's whatever the commit
# deployed. A checked deploy, destroy or run of a commit other than main's latest also reads the
# configuration with main's latest rules first, so an older commit's looser rules cannot accept a
# file today's refuse.
# diff on a checked configuration is a preview of any commit, in the same kind of copy. It runs
# that commit's code, so preview only commits you would run yourself (AGENTS.md: a branch from
# outside the maintainers is data). run prepares the copy with every check and runs the operator
# script from it, in the same clean environment; given a checked configuration, those scripts
# refuse to start anywhere else.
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
APP=$APP_MAIN COPY=0 PICK='' APPK=main
while [[ ${1:-} == --* ]]; do
  case $1 in
    --copy) APP=$APP_COPY COPY=1 APPK=copy; shift ;;
    --commit) [[ -n ${2:-} ]] || die "--commit takes a commit"; PICK=$2; shift 2 ;;
    --commit=*) PICK=${1#*=}; [[ -n $PICK ]] || die "--commit takes a commit"; shift ;;
    *) usage ;;
  esac
done
[[ $# -ge 2 ]] || usage
ORIG_CONFIG=$1 COMMAND=$2; shift 2
[[ -f $ORIG_CONFIG ]] || die "no configuration file at $ORIG_CONFIG"
ORIG_CONFIG="$(cd "$(dirname "$ORIG_CONFIG")" && pwd -P)/$(basename "$ORIG_CONFIG")"

TMP=$(mktemp -d) || die "cannot create a temporary directory"
[[ -n $TMP && -d $TMP && $TMP != / ]] || die "no temporary directory"
TMP=$(cd "$TMP" && pwd -P)
MAIN_REF=''
cleanup() {
  [[ -z $MAIN_REF ]] || git -c core.hooksPath=/dev/null -C "$ROOT" update-ref -d "$MAIN_REF" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT
# The configuration as it is now: every check and step below reads these bytes, so editing or
# replacing the file meanwhile changes nothing here.
CONFIG="$TMP/config.json"
cp -- "$ORIG_CONFIG" "$CONFIG" || die "cannot read $ORIG_CONFIG"
jq -e 'type == "object"' "$CONFIG" >/dev/null 2>&1 || die "$ORIG_CONFIG is not a JSON object"

# ---- What reaches CDK: a short list of options, checked one by one. The stacks named, --all,
# --exclusively and --profile also reach the deployed-state check (SELECT); its overrides reach it
# alone (CHECK_ARGS).
CDK_ARGS=() SCRIPT='' SCRIPT_ARGS=() SELECT=() CHECK_ARGS=() REFRESH=0
# The stacks named, and --all: what this deploy covers, apart from any option's value.
TARGETS=()
unset MUSTER_REFRESH_SITE
profile_ok() { [[ $1 =~ ^[A-Za-z0-9._-]+$ ]] || die "--profile takes a profile name"; }
approval_ok() { [[ $1 =~ ^(never|any-change|broadening)$ ]] || die "--require-approval takes never, any-change or broadening"; }
# check_opt OPTION VALUE: an override for the deployed-state check, in the form it takes.
check_opt() {
  [[ $COMMAND != diff ]] || die "$1 is for deploy or destroy: a preview changes nothing"
  case $1 in
    --allow) [[ $2 =~ ^[A-Za-z0-9-]+/[A-Za-z0-9]+:(remove|deletable|rename|redirect|enable|replace)$ ]] ||
        die "--allow takes STACK/LOGICAL-ID:remove, :deletable, :rename, :redirect, :enable or :replace" ;;
    --adopt) [[ $2 =~ ^arn:[a-z-]+:cloudformation:[a-z0-9-]+:[0-9]{12}:stack/[A-Za-z][A-Za-z0-9-]*/[0-9a-f-]{36}$ ]] ||
        die "--adopt takes a stack ID (arn:...:cloudformation:...:stack/NAME/ID)" ;;
    --switch) [[ $COMMAND == deploy ]] || die "--switch is for deploy"
      [[ $2 =~ ^inventory:([1-9][0-9]{0,5}):([1-9][0-9]{0,5})$ && ${BASH_REMATCH[1]} != "${BASH_REMATCH[2]}" ]] ||
        die "--switch takes inventory:FROM:TO, two different generation numbers without leading zeros" ;;
    --rebuild-run) [[ $COMMAND == deploy ]] || die "--rebuild-run is for deploy"
      [[ $2 =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "--rebuild-run takes a rebuild run ID" ;;
  esac
  CHECK_ARGS+=("$1" "$2")
}
case $COMMAND in
  diff | deploy | destroy)
    while [[ $# -gt 0 ]]; do
      case $1 in
        --all | --exclusively | -e) CDK_ARGS+=("$1") SELECT+=("$1"); [[ $1 != --all ]] || TARGETS+=("$1") ;;
        --force | -f) [[ $COMMAND == destroy ]] || die "$1 is for destroy only"; CDK_ARGS+=("$1") ;;
        --require-approval) approval_ok "${2:-}"; CDK_ARGS+=("$1" "$2"); shift ;;
        --require-approval=*) approval_ok "${1#*=}"; CDK_ARGS+=("$1") ;;
        --profile) profile_ok "${2:-}"; CDK_ARGS+=("$1" "$2") SELECT+=("$1" "$2"); shift ;;
        --profile=*) profile_ok "${1#*=}"; CDK_ARGS+=("$1") SELECT+=(--profile "${1#*=}") ;;
        --allow | --adopt | --switch | --rebuild-run) check_opt "$1" "${2:-}"; shift ;;
        --refresh-site) [[ $COMMAND == deploy ]] || die "--refresh-site is for deploy"; REFRESH=1 ;;
        --allow=* | --adopt=* | --switch=* | --rebuild-run=*) check_opt "${1%%=*}" "${1#*=}" ;;
        -*) die "$1 is not passed to CDK (allowed: --all, --exclusively, --require-approval, --profile, --force for destroy, --refresh-site for deploy; and for the deployed-state check --allow, --adopt, --switch, --rebuild-run)" ;;
        *) [[ $1 =~ ^[A-Za-z0-9*][A-Za-z0-9*-]*$ ]] || die "not a stack name: $1"; CDK_ARGS+=("$1") SELECT+=("$1") TARGETS+=("$1") ;;
      esac
      shift
    done
    has() { local a; for a in ${CHECK_ARGS[@]+"${CHECK_ARGS[@]}"}; do [[ $a == "$1" ]] && return 0; done; return 1; }
    if has --switch || has --rebuild-run; then
      has --switch && has --rebuild-run || die "--switch and --rebuild-run go together: the switch and the finished rebuild run that filled it"
    fi
    # A preview compares templates only: no change set, no upload, nothing written in AWS.
    [[ $COMMAND == diff ]] && CDK_ARGS=(--method=template ${CDK_ARGS[@]+"${CDK_ARGS[@]}"}) ;;
  bootstrap)
    while [[ $# -gt 0 ]]; do
      case $1 in
        --profile) profile_ok "${2:-}"; CDK_ARGS+=("$1" "$2"); shift ;;
        --profile=*) profile_ok "${1#*=}"; CDK_ARGS+=("$1") ;;
        *) die "bootstrap takes no target or other option ($1): it bootstraps the account and region the configuration names" ;;
      esac
      shift
    done ;;
  run)
    [[ $COPY -eq 0 ]] || die "--copy does not apply to run"
    SCRIPT=${1:-}; shift || true
    # The script gets the copy every check here reads: restore.sh as its argument, the smoke scripts
    # in MUSTER_CONFIG. Your own file's name goes along in MUSTER_CONFIG_ORIGINAL, for messages and
    # for restore.sh, which offers to update it at the end if it is still what was read here.
    case $SCRIPT in
      restore.sh) SCRIPT_ARGS=("$CONFIG" "$@") ;;
      smoke-rebuild.sh) [[ $# -eq 0 || ($# -eq 1 && $1 == --preflight) ]] ||
          die "smoke-rebuild.sh takes only --preflight here; its configuration is $ORIG_CONFIG"
        SCRIPT_ARGS=("$@") ;;
      smoke-restore.sh) [[ $# -eq 0 || ($# -eq 2 && $1 == --clean-up && -n $2) ]] ||
          die "smoke-restore.sh takes only --clean-up FOLDER here; its configuration is $ORIG_CONFIG"
        # Made absolute: the script starts in another folder.
        [[ $# -eq 0 || $2 == /* ]] || set -- "$1" "$PWD/$2"
        SCRIPT_ARGS=("$@") ;;
      *) die "run takes restore.sh, smoke-rebuild.sh or smoke-restore.sh" ;;
    esac ;;
  *) usage ;;
esac

[[ $COMMAND != deploy && $COMMAND != destroy ]] || command -v aws >/dev/null ||
  die "the aws CLI is required: the deployed-state check reads what is deployed with it"
# The deployed-state check: this working folder's for a disposable configuration, the checked copy
# of main's latest commit's for any other (set below).
CHECK="$ROOT/scripts/check-deployed.sh"
# cdk_profile DIR...: refuse a CDK settings file that names an AWS profile. CDK would deploy with
# it, and the deployed-state check, which reads AWS with the aws CLI, would not.
cdk_profile() {
  local f
  for f in "$@"; do
    [[ -f $f ]] || continue
    [[ $(jq -r 'if type == "object" and has("profile") then "set" else "" end' "$f" 2>/dev/null) != set ]] ||
      die "$f names an AWS profile for CDK, which the deployed-state check would not use: remove it and pass --profile"
  done
}
ENVIRONMENT=$(jq -r '.environment // ""' "$CONFIG")
REMOVAL=$(jq -r '.removalPolicy // ""' "$CONFIG")
DISPOSABLE=0
[[ ($ENVIRONMENT == dev || $ENVIRONMENT == test) && $REMOVAL == destroy ]] && DISPOSABLE=1
# Bootstrap synthesizes the main app whatever the target: CDK only needs a finished result to read.
[[ $COMMAND == bootstrap ]] && APP=$APP_MAIN
WEB=0
[[ $APP == "$APP_MAIN" && $(jq -r '.web.hosting == true' "$CONFIG") == true ]] && WEB=1
WEB_STACK="$(jq -r '.namePrefix // "muster"' "$CONFIG")-$ENVIRONMENT-web"
if [[ $REFRESH -eq 1 ]]; then
  [[ $WEB -eq 1 ]] || die "--refresh-site needs web.hosting in the configuration (and not --copy)"
  command -v curl >/dev/null || die "--refresh-site needs curl, to fetch what the site serves afterwards"
  # The web stack must be in this deploy: --all, or named (as a stack, not as a profile, say).
  in_targets() { local a; for a in ${TARGETS[@]+"${TARGETS[@]}"}; do [[ $a == "$1" ]] && return 0; done; return 1; }
  in_targets --all || in_targets "$WEB_STACK" || die "--refresh-site needs $WEB_STACK in this deploy: name it, or use --all"
  # A value of its own each time, which the web deployment carries as one extra property
  # (bin/muster.ts), so CloudFormation updates it and the helper copies the build again.
  REFRESH_ID=$(date -u +%Y%m%dT%H%M%SZ)-$(od -An -N2 -tx2 /dev/urandom | tr -d ' \n')
  [[ $REFRESH_ID =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{4}$ ]] || die "cannot make a refresh marker; nothing deployed"
  note "the web deployment copies this build to the site again (marker $REFRESH_ID)"
fi
SYNTH_ENV=()
[[ $REFRESH -eq 0 ]] || SYNTH_ENV=(MUSTER_REFRESH_SITE="$REFRESH_ID")

# web_sources: the web deployment's two sources in the synthesized result, as its template names
# them: site (the staged build) and generated (its config.json).
web_sources() {
  OUT="$TMP/out"
  mapfile -t tpls < <(grep -l '"Custom::CDKBucketDeployment"' "$OUT"/*.template.json || true)
  [[ ${#tpls[@]} -eq 1 ]] || die "expected one web deployment in the synthesized templates, found ${#tpls[@]}; nothing deployed"
  manifest=${tpls[0]%.template.json}.assets.json
  # Each source is the bucket and object the template names; the asset list says which staged
  # folder CDK uploads to exactly that place. Read into a variable first: a failure inside <(...)
  # would not reach the || below.
  sources=$(jq -r '[.Resources[] | select(.Type == "Custom::CDKBucketDeployment")]
    | if length == 1 then .[0].Properties else error("deployments") end
    | [.SourceBucketNames, .SourceObjectKeys]
    | if all(.[]; type == "array" and length == 2 and all(.[]; type == "string"))
      then .[0][0], .[1][0], .[0][1], .[1][1] else error("sources") end' "${tpls[0]}") ||
    die "cannot read the web deployment's sources; nothing deployed"
  mapfile -t src <<<"$sources"
  [[ ${#src[@]} -eq 4 ]] || die "cannot read the web deployment's sources; nothing deployed"
  site='' generated=''
  for i in 0 2; do
    dir=$(jq -r --arg b "${src[$i]}" --arg k "${src[$((i + 1))]}" '[.files[]
      | select(any(.destinations[]; .bucketName == $b and .objectKey == $k))]
      | if length == 1 and .[0].source.packaging == "zip" then .[0].source.path else empty end' "$manifest") || dir=''
    [[ $dir =~ ^asset\.[0-9a-f]+$ && -d $OUT/$dir ]] || die "the web deployment names an upload that was not staged; nothing deployed"
    if [[ -f $OUT/$dir/index.html ]]; then site=$OUT/$dir; else generated=$OUT/$dir; fi
  done
  [[ -n $site && -n $generated ]] || die "the web deployment's sources are not the site and its config.json; nothing deployed"
}

# refresh_marked: after web_sources, the web deployment must carry this run's marker. A commit
# from before --refresh-site ignores it, and CloudFormation would skip an unchanged deployment.
refresh_marked() {
  [[ $(jq -r --arg m "$REFRESH_ID" '[.Resources[] | select(.Type == "Custom::CDKBucketDeployment")
    | .Properties.MusterRefreshSite == $m] == [true]' "${tpls[0]}") == true ]] ||
    die "this build's web deployment does not carry the --refresh-site marker (a commit from before --refresh-site?); nothing deployed"
}

# served FOLDER plain|checked: after a --refresh-site deploy, the site must serve this build. For
# a checked configuration, the AWS step and the fetch run in the cleaned environment (in_env), the
# fetch with no AWS setting, no function and no curl setting of yours.
# index.html is never cached and the helper waited for its invalidation; the hashed file is
# fetched by its own name. Both are compared with the build CDK uploaded, byte for byte.
served() {
  local dir=$1 region url file f prof=() prev='' run_aws=(command) run_get=(command)
  [[ $2 != checked ]] || run_aws=(in_env aws) run_get=(in_env base)
  region=$(jq -r '.region // ""' "$CONFIG")
  # The profile CDK deployed with, if one was named.
  for f in ${SELECT[@]+"${SELECT[@]}"}; do [[ $prev == --profile ]] && prof=(--profile "$f"); prev=$f; done
  url=$(cd "$dir" && "${run_aws[@]}" aws ${prof[@]+"${prof[@]}"} cloudformation describe-stacks --region "$region" \
    --stack-name "$WEB_STACK" --query "Stacks[0].Outputs[?OutputKey=='WebUrl'].OutputValue | [0]" --output json) ||
    die "deployed, but cannot read the site's address from $WEB_STACK, to check what it serves"
  url=$(jq -r 'if type == "string" then . else "" end' <<<"$url" 2>/dev/null) || url=''
  [[ $url =~ ^https://[A-Za-z0-9.-]+$ ]] || die "deployed, but $WEB_STACK gives no site address to check"
  file=$(grep -oE '/assets/[A-Za-z0-9._-]+\.(js|css)' "$site/index.html" | head -n 1) || file=''
  [[ -n $file && -f $site$file ]] || die "deployed, but this build's index.html names no hashed file to check"
  for f in /index.html "$file"; do
    rm -f "$TMP/served"
    "${run_get[@]}" curl -q -fsS --proto =https --max-time 60 -o "$TMP/served" "$url$f" ||
      die "deployed, but cannot fetch $url$f to check what the site serves"
    cmp -s "$TMP/served" "$site$f" ||
      die "deployed, but $url$f is not this build's: the site serves another build (docs/operations/web-interface.md, When a web stack update fails)"
  done
  note "the site at $url serves this build"
}
if [[ $COPY -eq 1 ]]; then
  [[ $(jq -r '.evidenceCopy.enabled == true' "$CONFIG") == true ]] || die "$ORIG_CONFIG does not enable evidenceCopy; --copy has nothing to work on"
fi
if [[ $COMMAND == bootstrap ]]; then
  # The configuration's own account and region (with --copy, the evidence copy's, which default to
  # the deployment's).
  if [[ $COPY -eq 1 ]]; then
    TARGET_ACCOUNT=$(jq -r '.evidenceCopy.account // .account // ""' "$CONFIG")
    TARGET_REGION=$(jq -r '.evidenceCopy.region // .region // ""' "$CONFIG")
  else
    TARGET_ACCOUNT=$(jq -r '.account // ""' "$CONFIG") TARGET_REGION=$(jq -r '.region // ""' "$CONFIG")
  fi
  [[ $TARGET_ACCOUNT =~ ^[0-9]{12}$ && $TARGET_REGION =~ ^[a-z]{2}(-gov)?(-iso[a-z]?)?-[a-z]+-[0-9]$ ]] ||
    die "$ORIG_CONFIG names no account and region to bootstrap"
fi

# ---- A disposable configuration: this working folder, as it is.
if [[ $DISPOSABLE -eq 1 && $COMMAND != bootstrap ]]; then
  [[ -z $PICK ]] || die "--commit is for a checked configuration; a disposable one deploys this working folder"
  if [[ $COMMAND == run ]]; then
    # The file as you wrote it, read by this folder's rules before the script rewrites its copies.
    (cd "$ROOT/infrastructure" && pnpm -s exec tsx bin/check-config.ts "$CONFIG" >&2) ||
      die "$ORIG_CONFIG does not pass this working folder's rules; nothing run"
    # An edit made since then would not be used: stop rather than run without it.
    cmp -s "$ORIG_CONFIG" "$CONFIG" || die "$ORIG_CONFIG changed since this run read it; nothing run"
    (env -u MUSTER_DEPLOY_ROOT -u MUSTER_DEPLOY_REPOSITORY MUSTER_CONFIG="$CONFIG" MUSTER_CONFIG_ORIGINAL="$ORIG_CONFIG" \
      bash "$ROOT/scripts/$SCRIPT" ${SCRIPT_ARGS[@]+"${SCRIPT_ARGS[@]}"}) && rc=0 || rc=$?
    exit "$rc"
  fi
  if [[ $WEB -eq 1 ]]; then
    pnpm --dir "$ROOT" --filter @muster/frontend -s build >&2 || die "cannot build the web interface"
  fi
  if [[ $COMMAND == diff ]]; then
    (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$CONFIG" pnpm -s exec cdk diff --app "$APP" \
      ${CDK_ARGS[@]+"${CDK_ARGS[@]}"}) && rc=0 || rc=$?
    exit "$rc"
  fi
  # Synthesized once, checked against what is deployed, and that result deployed or destroyed. The
  # check runs where CDK does, so a relative AWS setting means the same file to both.
  if [[ $COMMAND == deploy || $COMMAND == destroy ]]; then
    [[ -f $CHECK && -f $ROOT/scripts/check-deployed.jq ]] || die "$CHECK is missing: deploy from a complete checkout"
    # CDK reads ~/.cdk.json from HOME when it is set, and otherwise from the account's home: the
    # two agree only when HOME is set, and as a full path, since CDK runs in another folder.
    [[ ${HOME:-} == /* ]] || die "HOME is not set to a full path: CDK reads its own settings from your home folder, and so must this script"
    cdk_profile "$ROOT/infrastructure/cdk.json" "$HOME/.cdk.json"
  fi
  (cd "$ROOT/infrastructure" && { [[ $REFRESH -eq 0 ]] || export MUSTER_REFRESH_SITE="$REFRESH_ID"; } &&
    MUSTER_CONFIG="$CONFIG" pnpm -s exec cdk synth --quiet --app "$APP" --output "$TMP/out" >&2) ||
    die "synthesis failed; nothing deployed"
  [[ $REFRESH -eq 0 ]] || { web_sources && refresh_marked; }
  if [[ $COMMAND == deploy || $COMMAND == destroy ]]; then
    (cd "$ROOT/infrastructure" && bash "$CHECK" "$TMP/out" "$CONFIG" "$COMMAND" --app "$APPK" ${SELECT[@]+"${SELECT[@]}"} \
      ${CHECK_ARGS[@]+"${CHECK_ARGS[@]}"}) ||
      die "the deployed-state check refused or could not check this $COMMAND; nothing deployed"
  fi
  (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$CONFIG" pnpm -s exec cdk "$COMMAND" --app "$TMP/out" \
    ${CDK_ARGS[@]+"${CDK_ARGS[@]}"}) && rc=0 || rc=$?
  [[ $rc -eq 0 && $REFRESH -eq 1 ]] || exit "$rc"
  served "$ROOT/infrastructure" plain
  exit 0
fi

# ---- A checked configuration, or a bootstrap.
[[ $(jq -r '.account // ""' "$CONFIG") =~ ^[0-9]{12}$ && $(jq -r '.region // ""' "$CONFIG") =~ ^[a-z0-9-]+$ ]] ||
  die "$ORIG_CONFIG must name its account and region: a checked configuration deploys only where it says"
# Git reads this checkout only, with no hook, no replaced object and no graft: no setting in the
# environment may point it elsewhere or change what a commit holds.
while read -r var; do unset "$var"; done < <(compgen -e | grep '^GIT_' || true)
export GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null
# (Git reads the empty graft file and would say grafts are deprecated; that hint is turned off.)
g() { git -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null -c advice.graftFileDeprecated=false -C "$ROOT" "$@"; }
top=$(g rev-parse --show-toplevel 2>/dev/null) || die "$ROOT is not a git checkout: deploy from a clone of the repository"
[[ "$(cd "$top" && pwd -P)" == "$ROOT" ]] || die "$ROOT is not the top of a git checkout"
if [[ -n $PICK ]]; then
  COMMIT=$(g rev-parse --verify --quiet "$PICK^{commit}") || die "no commit $PICK"
else
  COMMIT=$(g rev-parse --verify --quiet 'HEAD^{commit}') || die "no commit is checked out"
fi
[[ $(g rev-parse --is-shallow-repository) == false ]] ||
  die "this clone is shallow, so its history cannot be checked: run git fetch --unshallow"

# canon ADDRESS: one spelling per repository address. Scheme and host are not case sensitive; the
# port (a default one aside), the path and its case, and any .git ending are kept. Over ssh the
# login is kept too, since it says whose repository a path names; elsewhere a user name is only a
# credential, and is dropped with any password. user@host:path is the ssh address it stands for,
# its path relative to the home folder there (/~/) unless it starts with /.
canon() {
  local a=${1%/} scheme auth user='' path host port
  if [[ $a =~ ^([A-Za-z][A-Za-z0-9+.-]*)://([^/]*)(.*)$ ]]; then
    scheme=${BASH_REMATCH[1],,} auth=${BASH_REMATCH[2]} path=${BASH_REMATCH[3]}
    [[ $scheme == file ]] && { printf '%s' "$path"; return; }
    if [[ $auth == *@* ]]; then
      [[ $scheme == ssh ]] && { user=${auth%@*}; user=${user%%:*}@; }
      auth=${auth##*@}
    fi
    # host[:port], the host perhaps a bracketed IPv6 address
    if [[ $auth =~ ^(\[[^]]*\])(:([0-9]*))?$ || $auth =~ ^([^:]*)(:([0-9]*))?$ ]]; then
      host=${BASH_REMATCH[1]} port=${BASH_REMATCH[3]}
    else
      printf '%s' "$a"; return
    fi
    [[ $scheme:$port == https:443 || $scheme:$port == ssh:22 || $scheme:$port == http:80 ]] && port=''
    printf '%s://%s%s%s%s' "$scheme" "$user" "${host,,}" "${port:+:$port}" "$path"
  elif [[ $a =~ ^([^@/:]+@)?([^/:]+):(.*)$ ]]; then
    path=${BASH_REMATCH[3]}
    [[ $path == /* ]] || path=/~/$path
    printf 'ssh://%s%s%s' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2],,}" "$path"
  else
    printf '%s' "$a"
  fi
}
# redact: the text on standard input with every address's user name, password, query and fragment
# removed, for messages, git's own included.
redact() { sed -E -e 's|([A-Za-z][A-Za-z0-9+.-]*://)[^/@[:space:]]*@|\1|g' -e 's|(://[^[:space:]?#]*)[?#][^[:space:]]*|\1|g'; }

if [[ $COMMAND == diff ]]; then
  note "a preview of $COMMIT; a deploy of this configuration needs a commit on the designated main"
else
  WANT=$(jq -r 'if (.deployRepository | type) == "string" then .deployRepository else "" end' "$CONFIG")
  [[ -n $WANT ]] || die "$ORIG_CONFIG has no deployRepository: name the repository whose main branch may deploy (see infrastructure/config/dev.example.json)"
  # The forms the configuration's validator accepts: no relative path, no remote helper (which
  # needs a name:: in front), and no query or fragment, which could carry a token.
  [[ $WANT =~ ^(https://|ssh://|file://|git@[^[:space:]:/]+:|/)[^[:space:]\"\\?#]+$ && $WANT != *[?#]* ]] ||
    die "deployRepository in $ORIG_CONFIG is not a git remote address (https://, ssh://, the git@ form or a local path, with no ? or #)"
  REMOTE='' matches=0
  while read -r r; do
    [[ -n $r ]] || continue
    if [[ $(canon "$(g remote get-url "$r")") == "$(canon "$WANT")" ]]; then
      matches=$((matches + 1)); [[ -n $REMOTE ]] || REMOTE=$r
    fi
  done < <(g remote)
  [[ -n $REMOTE ]] || die "no git remote has the address in deployRepository; add one with git remote add, spelled as the configuration spells it"
  [[ $matches -eq 1 ]] || die "$matches git remotes have the address in deployRepository; keep one, so that which main decides is clear"
  note "checking against main of $REMOTE ($(g remote get-url "$REMOTE" | redact))"
  # Into a reference of this run's own, so nothing else fetching meanwhile can change what is checked.
  MAIN_REF="refs/muster-deploy/$$-$RANDOM"
  if ! fetch_err=$(g fetch --quiet --no-tags --no-write-fetch-head "$REMOTE" "+refs/heads/main:$MAIN_REF" 2>&1); then
    [[ -z $fetch_err ]] || redact <<<"$fetch_err" >&2
    die "cannot fetch main from $REMOTE; nothing deployed"
  fi
  MAIN=$(g rev-parse --verify --quiet "$MAIN_REF^{commit}") || die "no main fetched from $REMOTE"
  g update-ref -d "$MAIN_REF" && MAIN_REF=''
  g merge-base --is-ancestor "$COMMIT" "$MAIN" ||
    die "commit $COMMIT is not on main of $REMOTE: merge it first, or check out main"
fi

# copy_commit COMMIT DIR: a fresh copy of COMMIT in DIR, checked file by file against the commit's
# own record: regular files only, each with its mode and object.
copy_commit() {
  local commit=$1 dir=$2 entry meta path mode type oid i f
  local -a paths=() modes=() oids=() got=()
  g ls-tree -r -z --full-tree "$commit" > "$TMP/tree" || die "cannot read commit $commit"
  while IFS= read -r -d '' entry; do
    meta=${entry%%$'\t'*} path=${entry#*$'\t'}
    read -r mode type oid <<<"$meta"
    [[ $type == blob && ($mode == 100644 || $mode == 100755) ]] ||
      die "commit $commit holds a symbolic link or submodule ($path), which could point the build outside the repository"
    [[ $path != *$'\n'* ]] || die "commit $commit holds a file name with a line break"
    paths+=("$path") modes+=("$mode") oids+=("$oid")
  done < "$TMP/tree"
  [[ ${#paths[@]} -gt 0 ]] || die "commit $commit holds no files"
  mkdir "$dir" || die "cannot create $dir"
  g archive --format=tar "$commit" | env -u TAR_OPTIONS tar -x -f - -C "$dir" ||
    die "cannot copy commit $commit"
  # No local archive rule or extraction setting may add, drop or change a file.
  [[ -z $(find "$dir" ! -type f ! -type d -print -quit) ]] || die "the copy of $commit holds something other than files"
  [[ $(find "$dir" -type f | wc -l) -eq ${#paths[@]} ]] || die "the copy of $commit does not hold exactly its files"
  for path in "${paths[@]}"; do printf '%s\n' "$dir/$path"; done > "$TMP/paths"
  mapfile -t got < <(g hash-object --no-filters --stdin-paths < "$TMP/paths") || die "cannot check the copy of $commit"
  [[ ${#got[@]} -eq ${#paths[@]} ]] || die "cannot check the copy of $commit"
  for i in "${!paths[@]}"; do
    f="$dir/${paths[$i]}"
    [[ ${got[$i]} == "${oids[$i]}" ]] || die "the copy of ${paths[$i]} differs from commit $commit"
    if [[ ${modes[$i]} == 100755 ]]; then [[ -x $f ]]; else [[ ! -x $f ]]; fi ||
      die "the copy of ${paths[$i]} has the wrong mode"
  done
}

if [[ -n $PICK ]]; then
  note "deploying commit $COMMIT, not the one checked out"
elif [[ -n $(g status --porcelain) ]]; then
  note "uncommitted changes in $ROOT are left out: the copy holds commit $COMMIT only"
fi

# ---- A fresh copy of the commit, checked file by file, and built in a temporary folder.
mkdir "$TMP/home" "$TMP/awshome" "$TMP/store"
copy_commit "$COMMIT" "$TMP/src"

# in_env base|aws|ops [NAME=VALUE...] COMMAND...: run COMMAND with only the settings named here.
# Installing, building and synthesizing (base) see PATH, a temporary home and CDK cache, any proxy
# settings (with the extra certificate authority a TLS-inspecting proxy needs), a package registry
# setting (the lockfile's checksums still decide what is installed) and corepack's cache of pnpm,
# so the pnpm you have is used rather than fetched again. Steps that reach AWS (aws) also see your
# AWS_* settings and, through a temporary home of their own, your ~/.aws folder; an operator script
# (ops) also sees its own settings. Everything is set with shell builtins in a subshell, so no
# value, an AWS secret above all, is ever an argument to a program that others could read.
corepack_home=${COREPACK_HOME:-${XDG_CACHE_HOME:-${HOME:-/nonexistent}/.cache}/node/corepack}
[[ -d $corepack_home ]] || corepack_home=''
mkdir "$TMP/cdk"
[[ -d ${HOME:-/nonexistent}/.aws ]] && ln -s "$HOME/.aws" "$TMP/awshome/.aws"
in_env() {
  (
    # What this needs travels in the positional parameters, which clearing settings cannot touch
    # (a variable could be one the caller exported, and be cleared with the rest): the kind, the
    # temporary folder and corepack's cache, then the rest.
    set -- "$1" "$TMP" "$corepack_home" "${@:2}"
    export -n __ie_var __ie_fn __ie_drop 2>/dev/null || true
    __ie_drop=()
    # A readonly setting (SHELLOPTS or BASHOPTS, say) cannot be unset; env drops it, by name only.
    __ie_unset() { unset "$__ie_var" 2>/dev/null || __ie_drop+=(-u "$__ie_var"); }
    while IFS= read -r __ie_var; do
      case $__ie_var in
        PATH | HTTPS_PROXY | HTTP_PROXY | NO_PROXY | https_proxy | http_proxy | no_proxy | NODE_EXTRA_CA_CERTS | \
          npm_config_registry | NPM_CONFIG_REGISTRY) ;;
        AWS_*) [[ $1 != base ]] || __ie_unset ;;
        MUSTER_CONFIG | MUSTER_CONFIG_ORIGINAL | MUSTER_DEPLOY_ROOT | MUSTER_DEPLOY_REPOSITORY | MUSTER_RESTORE_STATE) __ie_unset ;;
        MUSTER_* | SMOKE_CONFIRM | VERIFY_CONFIRM | TERM | LANG | LC_* | TZ | TMPDIR) [[ $1 == ops ]] || __ie_unset ;;
        *) __ie_unset ;;
      esac
    done < <(compgen -e)
    # Functions exported by whoever started this script go too.
    while read -r _ _ __ie_fn; do unset -f "$__ie_fn"; done < <(declare -Fx)
    export HOME="$2/home" CDK_HOME="$2/cdk"
    [[ $1 == base ]] || export HOME="$2/awshome"
    [[ -z $3 ]] || export COREPACK_HOME="$3"
    shift 3
    while [[ ${1:-} =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; do export "$1"; shift; done
    [[ ${#__ie_drop[@]} -eq 0 ]] || exec env "${__ie_drop[@]}" "$@"
    exec "$@"
  )
}

note "installing packages afresh in $TMP/src"
(cd "$TMP/src" && in_env base pnpm install --frozen-lockfile --store-dir "$TMP/store" \
  --config.side-effects-cache=false >&2) || die "the package install failed; nothing deployed"

# An older commit's rules may be looser than today's: a deploy, destroy or run of anything but
# main's latest commit reads the configuration with main's latest rules too, in a checked copy of
# its own, which also holds the deployed-state check that judges it.
if [[ ($COMMAND == deploy || $COMMAND == destroy || $COMMAND == run) && $COMMIT != "$MAIN" ]]; then
  note "reading the configuration with the rules of main's latest commit, $MAIN"
  copy_commit "$MAIN" "$TMP/main"
  (cd "$TMP/main" && in_env base pnpm install --frozen-lockfile --store-dir "$TMP/store" \
    --config.side-effects-cache=false >&2) || die "the package install for main's latest commit failed; nothing deployed"
  (cd "$TMP/main/infrastructure" && in_env base pnpm -s exec tsx bin/check-config.ts "$CONFIG" >&2) ||
    die "$ORIG_CONFIG does not pass the rules of main's latest commit; nothing deployed"
fi
if [[ $WEB -eq 1 ]]; then
  (cd "$TMP/src" && in_env base pnpm --filter @muster/frontend -s build >&2) ||
    die "cannot build the web interface; nothing deployed"
fi

if [[ $COMMAND == run ]]; then
  # The recovery scripts of an older commit may lack a safeguard main's have now, and would then
  # act on the deployment without it: only the very scripts that main's latest commit lists run.
  if [[ $COMMIT != "$MAIN" ]]; then
    accepted="$TMP/main/scripts/recovery-accepted.txt" sum="$TMP/main/scripts/recovery-checksum.sh"
    [[ -f $accepted && -f $sum ]] ||
      die "main's latest commit does not say which recovery scripts are safe to run (scripts/recovery-accepted.txt); nothing run"
    have=$(bash "$sum" "$TMP/src/scripts") && [[ $have =~ ^[0-9a-f]{64}$ ]] && grep -qE "^$have( |\$)" "$accepted" ||
      die "commit $COMMIT has other recovery scripts than those main's latest commit accepts, so they may lack a safeguard: run it from main's latest commit; nothing run. A restore that commit began can be finished only while main's latest commit accepts its scripts"
  fi
  # The file as you wrote it, read by this commit's rules (main's latest are read above for any
  # other commit). The script then rewrites its own copies, and a key written twice would be gone
  # from them before it checks them. A commit older than the reader is read by main's alone.
  if [[ -f $TMP/src/infrastructure/bin/check-config.ts ]]; then
    (cd "$TMP/src/infrastructure" && in_env base pnpm -s exec tsx bin/check-config.ts "$CONFIG" >&2) ||
      die "$ORIG_CONFIG does not pass the rules of commit $COMMIT; nothing run"
  elif [[ $COMMIT == "$MAIN" ]]; then
    die "main's latest commit has no configuration reader (infrastructure/bin/check-config.ts); nothing run"
  else
    note "commit $COMMIT has no configuration reader of its own; main's latest rules read the file above"
  fi
  # The operator script's own settings pass through; nothing else of yours reaches its CDK steps.
  # Its restore state stays where you keep it (made absolute here, since the script starts in the
  # temporary folder), never in the copy, which is removed afterwards. Each script keeps its own
  # copy of the configuration as it starts, as this one does.
  state=${MUSTER_RESTORE_STATE:-${HOME:-/nonexistent}/.muster-restore}
  [[ $state == /* ]] || state="$PWD/$state"
  # The script gets the copy read and checked here. An edit made since then would not be used: stop
  # rather than run without it.
  cmp -s "$ORIG_CONFIG" "$CONFIG" || die "$ORIG_CONFIG changed since this run read it; nothing run"
  note "running $SCRIPT from $TMP/src"
  (cd "$TMP/src" && in_env ops MUSTER_RESTORE_STATE="$state" MUSTER_CONFIG="$CONFIG" MUSTER_CONFIG_ORIGINAL="$ORIG_CONFIG" \
    MUSTER_DEPLOY_ROOT="$TMP/src" MUSTER_DEPLOY_REPOSITORY="$WANT" bash "$TMP/src/scripts/$SCRIPT" ${SCRIPT_ARGS[@]+"${SCRIPT_ARGS[@]}"}) && rc=0 || rc=$?
  exit "$rc"
fi

# --refresh-site's marker, and nothing else new, reaches the app.
(cd "$TMP/src/infrastructure" && in_env base MUSTER_CONFIG="$CONFIG" ${SYNTH_ENV[@]+"${SYNTH_ENV[@]}"} pnpm -s exec cdk synth --quiet \
  --app "$APP" --output "$TMP/out" >&2) || die "synthesis failed; nothing deployed"

# The web files the deployment uploads, as its template names them, must be exactly the fresh
# build; the deployment's other source must be its generated config.json alone.
if [[ $WEB -eq 1 ]]; then
  web_sources
  [[ $REFRESH -eq 0 ]] || refresh_marked
  [[ -f $generated/config.json && ! -L $generated/config.json &&
    $(find "$generated" -mindepth 1 -print0 | tr -cd '\0' | wc -c) -eq 1 ]] ||
    die "the web deployment's generated source holds more than a config.json file; nothing deployed"
  [[ -z $(find "$site" ! -type f ! -type d -print -quit) ]] || die "the staged web files include something other than files; nothing deployed"
  dist="$TMP/src/frontend/dist"
  # File names compared with NUL separators, so no name with a line break can blur the lists, and
  # written to files, so a failed find or sort stops here rather than leaving two empty lists.
  (cd "$dist" && find . -type f ! -path ./config.json -print0 | LC_ALL=C sort -z) > "$TMP/web-built" &&
    (cd "$site" && find . -type f -print0 | LC_ALL=C sort -z) > "$TMP/web-staged" ||
    die "cannot list the web files; nothing deployed"
  [[ -s $TMP/web-staged ]] && cmp -s "$TMP/web-built" "$TMP/web-staged" ||
    die "the staged web files differ from the fresh build; nothing deployed"
  while IFS= read -r -d '' f; do
    cmp -s "$dist/$f" "$site/$f" || die "the staged web files differ from the fresh build; nothing deployed"
  done < "$TMP/web-staged"
fi

# The step with your AWS settings reads the synthesized result only: no app code runs in it. The
# deployed-state check runs first, from the checked copy of main's latest commit (so its rules are
# today's, whatever the commit), reading AWS with the same settings, from the same folder, as CDK.
cdk_aws() { (cd "$TMP/src/infrastructure" && in_env aws MUSTER_CONFIG="$CONFIG" pnpm -s exec cdk "$@"); }
if [[ $COMMAND == deploy || $COMMAND == destroy ]]; then
  CHECK_ROOT="$TMP/src"; [[ $COMMIT == "$MAIN" ]] || CHECK_ROOT="$TMP/main"
  CHECK="$CHECK_ROOT/scripts/check-deployed.sh"
  [[ -f $CHECK && -f $CHECK_ROOT/scripts/check-deployed.jq ]] ||
    die "main's latest commit has no deployed-state check (scripts/check-deployed.sh); nothing deployed"
  cdk_profile "$TMP/src/infrastructure/cdk.json"
  (cd "$TMP/src/infrastructure" && in_env aws bash "$CHECK" "$TMP/out" "$CONFIG" "$COMMAND" --app "$APPK" ${SELECT[@]+"${SELECT[@]}"} \
    ${CHECK_ARGS[@]+"${CHECK_ARGS[@]}"}) ||
    die "the deployed-state check refused or could not check this $COMMAND; nothing deployed"
fi
if [[ $COMMAND == bootstrap ]]; then
  cdk_aws bootstrap --app "$TMP/out" ${CDK_ARGS[@]+"${CDK_ARGS[@]}"} "aws://$TARGET_ACCOUNT/$TARGET_REGION" && rc=0 || rc=$?
else
  cdk_aws "$COMMAND" --app "$TMP/out" ${CDK_ARGS[@]+"${CDK_ARGS[@]}"} && rc=0 || rc=$?
fi
[[ $rc -eq 0 && $REFRESH -eq 1 ]] || exit "$rc"

served "$TMP/src/infrastructure" checked
exit 0
