#!/usr/bin/env bash
# The deployed-state check (INV-DEP3): compare a synthesized deployment with what is deployed, and
# refuse a deploy or destroy that would lose data or widen access without being told to.
#
#   scripts/check-deployed.sh ASSEMBLY CONFIG deploy|destroy [STACK...] [OPTIONS]
#
# ASSEMBLY is the folder CDK synthesized (cdk synth --output), CONFIG the configuration it was
# synthesized from. STACK names (CDK's patterns, * allowed), --all and --exclusively say which
# stacks the command acts on, as they do for CDK. --profile NAME reads AWS as that profile.
# The overrides, each for one deliberate change:
#   --allow STACK/LOGICAL-ID:remove     remove a table, bucket or user pool from a stack
#   --allow STACK/LOGICAL-ID:deletable  let a retained resource be deleted with its stack
#   --allow STACK/LOGICAL-ID:rename     give a bucket another name (which replaces it)
#   --allow storage/EvidenceCopy:redirect   point evidence replication at another bucket
#   --allow ingestion/IamRoutes:enable      serve the IAM administration routes again
#   --switch inventory:FROM:TO --rebuild-run RUN-ID   make a rebuilt inventory generation live
#   --adopt STACK-ID                    an untagged stack is this installation's
# STACK in --allow is the stack's name, or its last part (storage, ingestion, archive,
# processing, web, evidence-copy). An override that matches nothing refuses the deploy.
#
# Read-only: it calls sts get-caller-identity, cloudformation describe-stacks and get-template,
# and for a switch dynamodb get-item (on the control table) and describe-table (on the target).
# Exit codes: 0 nothing refused, 1 refused (each reason printed), 2 it could not check.
#
# A guard in Muster's own script, not a security boundary: CloudFormation run by hand, a second
# deploy started between this check and CloudFormation (CDK's approval prompt included), and the
# recovery scripts are outside it (docs/operations/deployment.md, "The deployed-state check").
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

die() { echo "check-deployed: $*" >&2; exit 2; }
usage() { sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }
for tool in aws jq; do command -v "$tool" >/dev/null || die "$tool is required"; done

[[ $# -ge 3 ]] || usage
ASSEMBLY=$1 CONFIG=$2 COMMAND=$3; shift 3
[[ $COMMAND == deploy || $COMMAND == destroy ]] || usage
[[ -f $ASSEMBLY/manifest.json ]] || die "no synthesized deployment in $ASSEMBLY"
[[ -f $CONFIG ]] || die "no configuration at $CONFIG"

PATTERNS=() ALL=false EXCLUSIVELY=false PROFILE='' ALLOW=() ADOPT=() SWITCH='' RUN=''
while [[ $# -gt 0 ]]; do
  case $1 in
    --all) ALL=true ;;
    --exclusively | -e) EXCLUSIVELY=true ;;
    --profile) [[ ${2:-} =~ ^[A-Za-z0-9._-]+$ ]] || die "--profile takes a profile name"; PROFILE=$2; shift ;;
    --allow) [[ ${2:-} =~ ^[A-Za-z0-9-]+/[A-Za-z0-9]+:(remove|deletable|rename|redirect|enable)$ ]] ||
        die "--allow takes STACK/LOGICAL-ID:remove, :deletable, :rename, :redirect or :enable"
      ALLOW+=("$2"); shift ;;
    --adopt) [[ ${2:-} =~ ^arn:[a-z-]+:cloudformation:[a-z0-9-]+:[0-9]{12}:stack/[A-Za-z][A-Za-z0-9-]*/[0-9a-f-]{36}$ ]] ||
        die "--adopt takes a stack ID (arn:...:cloudformation:...:stack/NAME/ID)"
      ADOPT+=("$2"); shift ;;
    --switch) [[ ${2:-} =~ ^inventory:[0-9]{1,6}:[0-9]{1,6}$ ]] ||
        die "--switch takes inventory:FROM:TO (observations and control switch only through restore.sh)"
      SWITCH=$2; shift ;;
    --rebuild-run) [[ ${2:-} =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "--rebuild-run takes a rebuild run ID"
      RUN=$2; shift ;;
    -*) die "unknown option $1" ;;
    *) [[ $1 =~ ^[A-Za-z0-9*][A-Za-z0-9*-]*$ ]] || die "not a stack name: $1"; PATTERNS+=("$1") ;;
  esac
  shift
done
[[ -n $SWITCH && -z $RUN ]] && die "--switch needs --rebuild-run: the finished rebuild run that filled the new generation"
[[ -z $SWITCH && -n $RUN ]] && die "--rebuild-run goes with --switch"
[[ $COMMAND == destroy && -n $SWITCH ]] && die "--switch is for deploy"

W=$(mktemp -d) || die "cannot create a temporary directory"
[[ -n $W && -d $W && $W != / ]] || die "no temporary directory"
trap 'rm -rf "$W"' EXIT

PREFIX=$(jq -r '.namePrefix // ""' "$CONFIG") ENVIRONMENT=$(jq -r '.environment // ""' "$CONFIG")
[[ $PREFIX =~ ^[a-z][a-z0-9-]*$ && $ENVIRONMENT =~ ^[a-z][a-z0-9-]*$ ]] || die "$CONFIG names no namePrefix and environment"
# Overrides name a stack by its last part; its full name is accepted too.
for i in "${!ALLOW[@]}"; do ALLOW[i]=${ALLOW[i]#"$PREFIX-$ENVIRONMENT-"}; done

# ---- The stacks the assembly would deploy, each with its own account and region.
jq -e --arg p "$PREFIX-$ENVIRONMENT-" '[.artifacts // {} | to_entries[] | select(.value.type == "aws:cloudformation:stack")
  | {id: .key, name: (.value.properties.stackName // .key), environment: .value.environment,
     template: .value.properties.templateFile,
     deps: [(.value.dependencies // [])[]]}
  | .short = (if (.name | startswith($p)) then .name[($p | length):] else .name end)]
  | if length > 0 then . else error("no stacks") end' "$ASSEMBLY/manifest.json" > "$W/stacks.json" 2>/dev/null ||
  die "cannot read the stacks in $ASSEMBLY"
mapfile -t NAMES < <(jq -r '.[].name' "$W/stacks.json")
mapfile -t ENVS < <(jq -r '.[].environment' "$W/stacks.json")
mapfile -t TEMPLATES < <(jq -r '.[].template' "$W/stacks.json")
for i in "${!NAMES[@]}"; do
  [[ ${ENVS[i]} =~ ^aws://[0-9]{12}/[a-z0-9-]+$ ]] ||
    die "${NAMES[i]} has no account and region (${ENVS[i]}): the configuration must name account and region"
  [[ ${TEMPLATES[i]} =~ ^[A-Za-z0-9._-]+\.template\.json$ && -f $ASSEMBLY/${TEMPLATES[i]} ]] ||
    die "cannot find ${NAMES[i]}'s template in $ASSEMBLY"
done

awsq() { aws ${PROFILE:+--profile "$PROFILE"} --output json "$@"; }

# ---- Whose credentials these are: every stack must be in that account.
caller=$(awsq sts get-caller-identity --query Account 2>"$W/err" | jq -r . 2>/dev/null) ||
  die "cannot read which account these credentials are for: $(head -1 "$W/err")"
[[ $caller =~ ^[0-9]{12}$ ]] || die "cannot read which account these credentials are for"
for i in "${!NAMES[@]}"; do
  account=${ENVS[i]#aws://}; account=${account%%/*}
  [[ $account == "$caller" ]] ||
    die "${NAMES[i]} is for account $account, but these credentials are for $caller: use that account's credentials (--profile)"
done

# ---- Each stack as deployed: its status, tags, outputs and template. A stack is new only on
# CloudFormation's own answer that it does not exist; any other failure stops the check.
for i in "${!NAMES[@]}"; do
  name=${NAMES[i]} region=${ENVS[i]##*/}
  if awsq cloudformation describe-stacks --region "$region" --stack-name "$name" > "$W/d$i.json" 2>"$W/err"; then
    jq -e '.Stacks | length == 1 and (.[0].StackStatus | type) == "string" and (.[0].StackId | type) == "string"' \
      "$W/d$i.json" >/dev/null 2>&1 || die "cannot read $name's description from CloudFormation"
    stack_id=$(jq -r '.Stacks[0].StackId' "$W/d$i.json")
    if ! awsq cloudformation get-template --region "$region" --stack-name "$stack_id" --template-stage Original \
      --query TemplateBody > "$W/t$i.raw" 2>"$W/err"; then
      die "cannot read $name's deployed template: $(head -1 "$W/err")"
    fi
    jq -e 'if type == "string" then fromjson else . end | if type == "object" and (.Resources | type) == "object" then . else error("t") end' \
      "$W/t$i.raw" > "$W/t$i.json" 2>/dev/null || die "cannot read $name's deployed template"
  elif grep -q "Stack with id $name does not exist" "$W/err"; then
    echo '{"Stacks": []}' > "$W/d$i.json"; echo null > "$W/t$i.json"
  else
    die "cannot read $name from CloudFormation: $(head -1 "$W/err")"
  fi
done

# ---- A deploy also reads the table consumers this deployment no longer holds (processing turned
# off, say) but which are still deployed: a switch or an unpause must account for them.
echo '[]' > "$W/others.json"
storage=$(jq -r --arg n "$PREFIX-$ENVIRONMENT-storage" 'map(.name) | index($n) // empty' "$W/stacks.json")
if [[ $COMMAND == deploy && -n $storage ]]; then
  region=${ENVS[storage]##*/}
  for short in ingestion archive processing; do
    name="$PREFIX-$ENVIRONMENT-$short"
    [[ -z $(jq -r --arg n "$name" 'map(.name) | index($n) // empty' "$W/stacks.json") ]] || continue
    if awsq cloudformation describe-stacks --region "$region" --stack-name "$name" > "$W/od.json" 2>"$W/err"; then
      jq -e '.Stacks | length == 1 and (.[0].StackId | type) == "string"' "$W/od.json" >/dev/null 2>&1 ||
        die "cannot read $name's description from CloudFormation"
      awsq cloudformation get-template --region "$region" --stack-name "$(jq -r '.Stacks[0].StackId' "$W/od.json")" \
        --template-stage Original --query TemplateBody > "$W/ot.raw" 2>"$W/err" || die "cannot read $name's deployed template: $(head -1 "$W/err")"
      jq -e 'if type == "string" then fromjson else . end | if type == "object" then . else error("t") end' "$W/ot.raw" > "$W/ot.json" 2>/dev/null ||
        die "cannot read $name's deployed template"
      jq --arg s "$short" --arg n "$name" --slurpfile d "$W/od.json" --slurpfile t "$W/ot.json" \
        '. + [{short: $s, name: $n, described: $d[0].Stacks[0], deployed: $t[0], proposed: null}]' "$W/others.json" > "$W/o2.json" &&
        mv "$W/o2.json" "$W/others.json"
    elif ! grep -q "Stack with id $name does not exist" "$W/err"; then
      die "cannot read $name from CloudFormation: $(head -1 "$W/err")"
    fi
  done
fi

# ---- A switch reads the run that filled the new generation, and when the target was created.
echo null > "$W/run.json"; echo null > "$W/target.json"
if [[ -n $SWITCH ]]; then
  [[ -n $storage ]] || die "--switch needs the storage stack in the deployment"
  region=${ENVS[storage]##*/}
  control=$(jq -r '[.Stacks[0].Outputs // [] | .[] | select(.OutputKey == "ControlTableName") | .OutputValue] | .[0] // empty' "$W/d$storage.json")
  [[ $control =~ ^[A-Za-z0-9._-]+$ ]] || die "--switch needs the deployed storage stack's ControlTableName output"
  to=${SWITCH##*:}
  key=$(jq -cn --arg r "REBUILD#$RUN" '{pk: {S: $r}, sk: {S: "RUN"}}')
  awsq dynamodb get-item --region "$region" --table-name "$control" --key "$key" --consistent-read \
    > "$W/item.json" 2>"$W/err" || die "cannot read rebuild run $RUN from $control: $(head -1 "$W/err")"
  jq -e 'type == "object"' "$W/item.json" >/dev/null 2>&1 || die "cannot read rebuild run $RUN from $control"
  # The run record in plain JSON: each attribute's string or number, a map or flag as present.
  jq '.Item // null | if . == null then null else with_entries(.value |= (.S // .N // (if .M then "map" elif .BOOL != null then .BOOL else "other" end))) end' \
    "$W/item.json" > "$W/run.json"
  target="$PREFIX-$ENVIRONMENT-inventory-g$to"
  if awsq dynamodb describe-table --region "$region" --table-name "$target" --query Table.CreationDateTime \
    > "$W/target.raw" 2>"$W/err"; then
    jq '{created: .}' "$W/target.raw" > "$W/target.json" 2>/dev/null || die "cannot read when $target was created"
  elif grep -q ResourceNotFoundException "$W/err"; then
    echo '{"missing": true}' > "$W/target.json"
  else
    die "cannot read $target: $(head -1 "$W/err")"
  fi
fi

# ---- Everything the rules need, in one document.
{
  for i in "${!NAMES[@]}"; do
    jq -n --slurpfile d "$W/d$i.json" --slurpfile t "$W/t$i.json" --slurpfile n "$ASSEMBLY/${TEMPLATES[i]}" \
      '{described: ($d[0].Stacks[0] // null), deployed: $t[0], proposed: $n[0]}'
  done
} | jq -s . > "$W/parts.json" || die "cannot gather the stacks"
args() { if [[ $# -eq 0 ]]; then echo '[]'; else printf '%s\n' "$@" | jq -R . | jq -s .; fi; }
jq -n --slurpfile stacks "$W/stacks.json" --slurpfile parts "$W/parts.json" --slurpfile others "$W/others.json" \
  --slurpfile run "$W/run.json" --slurpfile target "$W/target.json" \
  --arg prefix "$PREFIX" --arg environment "$ENVIRONMENT" --arg command "$COMMAND" \
  --arg removal "$(jq -r '.removalPolicy // ""' "$CONFIG")" \
  --argjson all "$ALL" --argjson exclusively "$EXCLUSIVELY" \
  --argjson patterns "$(args ${PATTERNS[@]+"${PATTERNS[@]}"})" --argjson allow "$(args ${ALLOW[@]+"${ALLOW[@]}"})" \
  --argjson adopt "$(args ${ADOPT[@]+"${ADOPT[@]}"})" --arg switch "$SWITCH" --arg run_id "$RUN" \
  '{prefix: $prefix, environment: $environment, command: $command, removal: $removal, all: $all,
    exclusively: $exclusively, patterns: $patterns, allow: $allow, adopt: $adopt,
    switch: (if $switch == "" then null else ($switch | split(":") | {from: (.[1] | tonumber), to: (.[2] | tonumber)}) end),
    runId: $run_id, run: $run[0], target: $target[0], others: $others[0],
    stacks: [range($stacks[0] | length) as $i | $stacks[0][$i] + $parts[0][$i]]}' > "$W/state.json" ||
  die "cannot gather the stacks"

jq -f "$HERE/check-deployed.jq" "$W/state.json" > "$W/result.json" 2>"$W/err" ||
  die "cannot apply the rules: $(head -1 "$W/err")"
jq -r '.notes[] | "check-deployed: " + .' "$W/result.json" >&2
if [[ $(jq '.refusals | length' "$W/result.json") -gt 0 ]]; then
  jq -r '.refusals[] | "check-deployed: refused: " + .' "$W/result.json" >&2
  echo "check-deployed: nothing was changed; docs/operations/deployment.md, \"The deployed-state check\", says what each refusal means" >&2
  exit 1
fi
echo "check-deployed: $(jq '.stacks | length' "$W/state.json") stacks match what is deployed for this $COMMAND" >&2
