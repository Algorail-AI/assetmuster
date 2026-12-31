#!/usr/bin/env bash
# The deployed-state check (INV-DEP3): compare a synthesized deployment with what is deployed, and
# refuse a deploy or destroy that would lose data or widen access without being told to.
#
#   scripts/check-deployed.sh ASSEMBLY CONFIG deploy|destroy --app main|copy [STACK...] [OPTIONS]
#
# ASSEMBLY is the folder CDK synthesized (cdk synth --output), CONFIG the configuration it was
# synthesized from, and --app which of Muster's apps it is: main (bin/muster.ts), which holds the
# storage stack, or copy (bin/evidence-copy.ts), which holds the evidence-copy stack alone. STACK names (CDK's patterns, * allowed), --all and --exclusively say which
# stacks the command acts on, as they do for CDK. --profile NAME reads AWS as that profile.
# The overrides, each for one deliberate change to a stack the command acts on:
#   --allow STACK/LOGICAL-ID:remove     remove a table, bucket or user pool from a stack, or the log
#                                       group an earlier version's rebuild runner had to itself
#   --allow STACK/LOGICAL-ID:deletable  let a retained resource be deleted with its stack
#   --allow STACK/LOGICAL-ID:rename     give a bucket another name (which replaces it)
#   --allow STACK/LogGroups:rename      rename a stack's log groups, deleting the old ones
#   --allow storage/EvidenceCopy:redirect   replicate evidence elsewhere, or stop replicating it
#   --allow ingestion/IamRoutes:enable      serve the IAM administration routes again
#   --allow processing/RebuildRunner:replace  replace the rebuild runner with another version's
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
usage() { sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }
for tool in aws jq; do command -v "$tool" >/dev/null || die "$tool is required"; done

[[ $# -ge 3 ]] || usage
ASSEMBLY=$1 CONFIG=$2 COMMAND=$3; shift 3
[[ $COMMAND == deploy || $COMMAND == destroy ]] || usage
[[ -f $ASSEMBLY/manifest.json ]] || die "no synthesized deployment in $ASSEMBLY"
[[ -f $CONFIG ]] || die "no configuration at $CONFIG"

GEN='[1-9][0-9]{0,5}' # a generation number, without leading zeros
PATTERNS=() ALL=false EXCLUSIVELY=false PROFILE='' ALLOW=() ADOPT=() SWITCH='' RUN='' APPK=''
while [[ $# -gt 0 ]]; do
  case $1 in
    --app) [[ ${2:-} == main || ${2:-} == copy ]] || die "--app takes main or copy"; APPK=$2; shift ;;
    --all) ALL=true ;;
    --exclusively | -e) EXCLUSIVELY=true ;;
    --profile) [[ ${2:-} =~ ^[A-Za-z0-9._-]+$ ]] || die "--profile takes a profile name"; PROFILE=$2; shift ;;
    --allow) [[ ${2:-} =~ ^[A-Za-z0-9-]+/[A-Za-z0-9]+:(remove|deletable|rename|redirect|enable|replace)$ ]] ||
        die "--allow takes STACK/LOGICAL-ID:remove, :deletable, :rename, :redirect, :enable or :replace"
      ALLOW+=("$2"); shift ;;
    --adopt) [[ ${2:-} =~ ^arn:[a-z-]+:cloudformation:[a-z0-9-]+:[0-9]{12}:stack/[A-Za-z][A-Za-z0-9-]*/[0-9a-f-]{36}$ ]] ||
        die "--adopt takes a stack ID (arn:...:cloudformation:...:stack/NAME/ID)"
      ADOPT+=("$2"); shift ;;
    --switch) [[ ${2:-} =~ ^inventory:$GEN:$GEN$ ]] ||
        die "--switch takes inventory:FROM:TO, generation numbers without leading zeros (observations and control switch only through restore.sh)"
      SWITCH=$2; shift ;;
    --rebuild-run) [[ ${2:-} =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "--rebuild-run takes a rebuild run ID"
      RUN=$2; shift ;;
    -*) die "unknown option $1" ;;
    *) [[ $1 =~ ^[A-Za-z0-9*][A-Za-z0-9*-]*$ ]] || die "not a stack name: $1"; PATTERNS+=("$1") ;;
  esac
  shift
done
[[ -n $APPK ]] || die "--app main or --app copy is required: which app $ASSEMBLY is decides which stacks it must hold"
[[ -n $SWITCH && -z $RUN ]] && die "--switch needs --rebuild-run: the finished rebuild run that filled the new generation"
[[ -z $SWITCH && -n $RUN ]] && die "--rebuild-run goes with --switch"
[[ $COMMAND == destroy && -n $SWITCH ]] && die "--switch is for deploy"
FROM='' TO=''
if [[ -n $SWITCH ]]; then
  FROM=${SWITCH#inventory:}; FROM=${FROM%%:*} TO=${SWITCH##*:}
  [[ $FROM != "$TO" ]] || die "--switch names generation $FROM twice"
fi

W=$(mktemp -d) || die "cannot create a temporary directory"
[[ -n $W && -d $W && $W != / ]] || die "no temporary directory"
trap 'rm -rf "$W"' EXIT

PREFIX=$(jq -r '.namePrefix // ""' "$CONFIG") ENVIRONMENT=$(jq -r '.environment // ""' "$CONFIG")
[[ $PREFIX =~ ^[a-z][a-z0-9-]*$ && $ENVIRONMENT =~ ^[a-z][a-z0-9-]*$ ]] || die "$CONFIG names no namePrefix and environment"
REMOVAL=$(jq -r '.removalPolicy // ""' "$CONFIG") || die "cannot read $CONFIG"
# Overrides name a stack by its last part; its full name is accepted too.
for i in "${!ALLOW[@]}"; do ALLOW[i]=${ALLOW[i]#"$PREFIX-$ENVIRONMENT-"}; done

# ---- The stacks the assembly would deploy, each with its own account and region. Every stack must
# be one this check knows, so none goes unjudged: no nested assembly, no nested stack.
jq -e --arg p "$PREFIX-$ENVIRONMENT-" '
  (.artifacts // {}) as $a
  | if ($a | type) != "object" then error("no artifacts") else . end
  | if any($a[]; .type == "cdk:cloud-assembly") then error("a nested assembly") else . end
  | [$a | to_entries[] | select(.value.type == "aws:cloudformation:stack")
     | {id: .key, name: (.value.properties.stackName // .key), display: (.value.displayName // .key), environment: (.value.environment // ""),
        template: (.value.properties.templateFile // ""), deps: [(.value.dependencies // [])[] | strings]}
     | .short = (if (.name | type) == "string" and (.name | startswith($p)) then .name[($p | length):] else "" end)]
  | if length > 0 then . else error("no stacks") end' "$ASSEMBLY/manifest.json" > "$W/stacks.json" 2>/dev/null ||
  die "cannot read the stacks in $ASSEMBLY"
# CDK picks stacks by their display name; this check judges them by ID and deploys them by name.
jq -e 'all(.[]; .name == .id and .display == .id)' "$W/stacks.json" >/dev/null 2>&1 ||
  die "a stack in $ASSEMBLY has a name or display name other than its ID, so CDK and this check could pick different stacks"
jq -r '.[] | [.name, .short, .environment, .template] | map(tostring | gsub("[\t\n]"; " ")) | @tsv' "$W/stacks.json" > "$W/stacks.tsv" ||
  die "cannot read the stacks in $ASSEMBLY"
NAMES=() SHORTS=() ACCOUNTS=() REGIONS=() TEMPLATES=()
while IFS=$'\t' read -r name short envr template; do
  [[ $name =~ ^[A-Za-z][A-Za-z0-9-]{0,127}$ ]] || die "not a stack name in $ASSEMBLY: $name"
  [[ $short =~ ^(storage|ingestion|archive|processing|web|evidence-copy)$ ]] ||
    die "$name is not a stack of $PREFIX-$ENVIRONMENT this check knows (storage, ingestion, archive, processing, web, evidence-copy)"
  [[ $envr =~ ^aws://([0-9]{12})/([a-z]{2}(-[a-z]+)+-[0-9]+)$ ]] ||
    die "$name has no account and region ($envr): the configuration must name account and region"
  account=${BASH_REMATCH[1]} region=${BASH_REMATCH[2]}
  [[ $template =~ ^[A-Za-z0-9._-]+\.template\.json$ && -f $ASSEMBLY/$template ]] || die "cannot find $name's template in $ASSEMBLY"
  jq -e '.Resources | type == "object" and all(.[]; .Type != "AWS::CloudFormation::Stack")' "$ASSEMBLY/$template" >/dev/null 2>&1 ||
    die "cannot read $name's template, or it holds a nested stack, which this check cannot judge"
  NAMES+=("$name") SHORTS+=("$short") ACCOUNTS+=("$account") REGIONS+=("$region") TEMPLATES+=("$template")
done < "$W/stacks.tsv"
COUNT=$(jq -e 'length' "$W/stacks.json") && [[ $COUNT -eq ${#NAMES[@]} ]] || die "cannot read the stacks in $ASSEMBLY"
# Each app holds the stacks it must: the main app its storage stack, whose tables every other
# stack's are judged against; the copy app its copy stack alone.
case $APPK in
  main) [[ " ${SHORTS[*]} " == *" storage "* ]] || die "$ASSEMBLY is not the main app: it holds no $PREFIX-$ENVIRONMENT-storage stack" ;;
  copy) [[ $COUNT -eq 1 && ${SHORTS[0]} == evidence-copy ]] || die "$ASSEMBLY is not the evidence-copy app: it must hold $PREFIX-$ENVIRONMENT-evidence-copy alone" ;;
esac

awsq() { aws ${PROFILE:+--profile "$PROFILE"} --output json "$@"; }
# CloudFormation's own answer that a stack does not exist, the whole line: AWS CLI 2.38 and later
# put "aws: [ERROR]: " before it (after a blank line), earlier versions print it bare.
gone() {
  local m="An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id $1 does not exist"
  grep -qxF -e "$m" -e "aws: [ERROR]: $m" "$W/err"
}
# The first line of the last error that says something (newer CLIs begin with a blank line).
err1() { grep -m1 -v '^[[:space:]]*$' "$W/err"; }

# ---- Whose credentials these are: every stack must be in that account. Asked in a stack's own
# region, so the answer comes from that partition.
awsq sts get-caller-identity --region "${REGIONS[0]}" --query Account > "$W/caller.json" 2>"$W/err" ||
  die "cannot read which account these credentials are for: $(err1)"
caller=$(jq -er 'strings' "$W/caller.json" 2>/dev/null) && [[ $caller =~ ^[0-9]{12}$ ]] ||
  die "cannot read which account these credentials are for"
for i in "${!NAMES[@]}"; do
  [[ ${ACCOUNTS[i]} == "$caller" ]] ||
    die "${NAMES[i]} is for account ${ACCOUNTS[i]}, but these credentials are for $caller: use that account's credentials (--profile)"
done

# describe NAME REGION ACCOUNT OUT: the stack's description in OUT.d.json and its deployed template
# in OUT.t.json (null for a stack that does not exist). The answer must be that very stack. A
# stack is new only on CloudFormation's own answer that it does not exist; anything else stops.
describe() {
  local name=$1 region=$2 account=$3 out=$4 id
  if awsq cloudformation describe-stacks --region "$region" --stack-name "$name" > "$out.d.json" 2>"$W/err"; then
    jq -e --arg n "$name" --arg re "^arn:aws[a-z-]*:cloudformation:$region:$account:stack/$name/[0-9a-f-]+$" \
      '(.Stacks | length) == 1 and (.Stacks[0] | .StackName == $n and (.StackStatus | type) == "string"
        and (.StackId | type) == "string" and (.StackId | test($re)))' "$out.d.json" >/dev/null 2>&1 ||
      die "cannot read $name's description from CloudFormation"
    id=$(jq -er '.Stacks[0].StackId' "$out.d.json") || die "cannot read $name's description from CloudFormation"
    awsq cloudformation get-template --region "$region" --stack-name "$id" --template-stage Original \
      --query TemplateBody > "$out.raw" 2>"$W/err" || die "cannot read $name's deployed template: $(err1)"
    jq -e 'if type == "string" then fromjson else . end | if type == "object" and (.Resources | type) == "object" then . else error("t") end' \
      "$out.raw" > "$out.t.json" 2>/dev/null || die "cannot read $name's deployed template"
    jq -e 'all(.Resources[]; .Type != "AWS::CloudFormation::Stack")' "$out.t.json" >/dev/null 2>&1 ||
      die "$name as deployed holds a nested stack, which this check cannot judge"
  elif gone "$name"; then
    echo '{"Stacks": []}' > "$out.d.json" && echo null > "$out.t.json" || die "cannot write in $W"
  else
    die "cannot read $name from CloudFormation: $(err1)"
  fi
}

# ---- Each stack as deployed, joined to its synthesized template by name: one record per stack.
PARTS=()
for i in "${!NAMES[@]}"; do
  describe "${NAMES[i]}" "${REGIONS[i]}" "${ACCOUNTS[i]}" "$W/s$i"
  jq -e -n --arg n "${NAMES[i]}" --slurpfile st "$W/stacks.json" --slurpfile d "$W/s$i.d.json" --slurpfile t "$W/s$i.t.json" \
    --slurpfile p "$ASSEMBLY/${TEMPLATES[i]}" \
    '[$st[0][] | select(.name == $n)] | if length == 1 then .[0] else error("x") end
     | . + {described: ($d[0].Stacks[0] // null), deployed: $t[0], proposed: $p[0]}' > "$W/s$i.json" 2>/dev/null ||
    die "cannot gather ${NAMES[i]}"
  PARTS+=("$W/s$i.json")
done
jq -e -s --argjson n "$COUNT" 'if length == $n then . else error("x") end' "${PARTS[@]}" > "$W/parts.json" 2>/dev/null ||
  die "cannot gather the stacks"

# ---- A deploy also reads the table consumers this deployment no longer holds (processing turned
# off, say) but which are still deployed: a switch or an unpause must account for them.
storage=''
for i in "${!NAMES[@]}"; do [[ ${SHORTS[i]} == storage ]] && storage=$i; done
OTHERS=()
if [[ $COMMAND == deploy && -n $storage ]]; then
  for short in ingestion archive processing; do
    name="$PREFIX-$ENVIRONMENT-$short" known=0
    for i in "${!NAMES[@]}"; do [[ ${NAMES[i]} == "$name" ]] && known=1; done
    [[ $known -eq 0 ]] || continue
    describe "$name" "${REGIONS[storage]}" "${ACCOUNTS[storage]}" "$W/o-$short"
    n=$(jq -e '.Stacks | length' "$W/o-$short.d.json" 2>/dev/null) || die "cannot read $name from CloudFormation"
    [[ $n == 0 ]] && continue
    [[ $n == 1 ]] || die "cannot read $name from CloudFormation"
    jq -e -n --arg s "$short" --arg n "$name" --slurpfile d "$W/o-$short.d.json" --slurpfile t "$W/o-$short.t.json" \
      '{id: $n, short: $s, name: $n, deps: [], described: $d[0].Stacks[0], deployed: $t[0], proposed: null}' > "$W/o-$short.json" 2>/dev/null ||
      die "cannot gather $name"
    OTHERS+=("$W/o-$short.json")
  done
fi
if [[ ${#OTHERS[@]} -gt 0 ]]; then
  jq -e -s . "${OTHERS[@]}" > "$W/others.json" 2>/dev/null || die "cannot gather the deployed consumers"
else
  echo '[]' > "$W/others.json" || die "cannot write in $W"
fi

# ---- A switch reads the run that filled the new generation, from the control table the deployed
# storage stack names (the rules hold that name to the stack's template), and when the target
# was created.
echo null > "$W/run.json" && echo null > "$W/target.json" || die "cannot write in $W"
if [[ -n $SWITCH ]]; then
  [[ -n $storage ]] || die "--switch needs the storage stack in the deployment"
  region=${REGIONS[storage]}
  control=$(jq -r '[.Stacks[0].Outputs // [] | .[] | select(.OutputKey == "ControlTableName") | .OutputValue] | .[0] // empty' "$W/s$storage.d.json") ||
    die "cannot read the deployed storage stack's outputs"
  [[ $control =~ ^$PREFIX-$ENVIRONMENT-control(-g$GEN)?$ ]] || die "--switch needs the deployed storage stack's ControlTableName output"
  key=$(jq -cn --arg r "REBUILD#$RUN" '{pk: {S: $r}, sk: {S: "RUN"}}') || die "cannot write the run's key"
  awsq dynamodb get-item --region "$region" --table-name "$control" --key "$key" --consistent-read \
    > "$W/item.json" 2>"$W/err" || die "cannot read rebuild run $RUN from $control: $(err1)"
  # The run record in plain JSON: each attribute's string or number, a map or flag as present.
  jq -e 'if type != "object" then error("x") else . end
    | .Item // null | if . == null then null else with_entries(.value |= (.S // .N // (if .M then "map" elif .BOOL != null then .BOOL else "other" end))) end' \
    "$W/item.json" > "$W/run.json" 2>/dev/null || [[ $(jq -c '.Item // null' "$W/item.json" 2>/dev/null) == null ]] ||
    die "cannot read rebuild run $RUN from $control"
  target="$PREFIX-$ENVIRONMENT-inventory-g$TO"
  if awsq dynamodb describe-table --region "$region" --table-name "$target" --query Table.CreationDateTime \
    > "$W/target.raw" 2>"$W/err"; then
    jq -e '{created: .}' "$W/target.raw" > "$W/target.json" 2>/dev/null || die "cannot read when $target was created"
  elif grep -q '(ResourceNotFoundException)' "$W/err"; then
    echo '{"missing": true}' > "$W/target.json" || die "cannot write in $W"
  else
    die "cannot read $target: $(err1)"
  fi
fi

# ---- Everything the rules need, in one document; then the rules, whose answer must be whole.
args() { if [[ $# -eq 0 ]]; then echo '[]'; else printf '%s\n' "$@" | jq -R . | jq -s .; fi; }
jq -e -n --slurpfile parts "$W/parts.json" --slurpfile others "$W/others.json" \
  --slurpfile run "$W/run.json" --slurpfile target "$W/target.json" \
  --arg prefix "$PREFIX" --arg environment "$ENVIRONMENT" --arg command "$COMMAND" --arg removal "$REMOVAL" \
  --argjson all "$ALL" --argjson exclusively "$EXCLUSIVELY" \
  --argjson patterns "$(args ${PATTERNS[@]+"${PATTERNS[@]}"})" --argjson allow "$(args ${ALLOW[@]+"${ALLOW[@]}"})" \
  --argjson adopt "$(args ${ADOPT[@]+"${ADOPT[@]}"})" --arg from "$FROM" --arg to "$TO" --arg run_id "$RUN" \
  '{prefix: $prefix, environment: $environment, command: $command, removal: $removal, all: $all,
    exclusively: $exclusively, patterns: $patterns, allow: $allow, adopt: $adopt,
    switch: (if $from == "" then null else {from: ($from | tonumber), to: ($to | tonumber)} end),
    runId: $run_id, run: $run[0], target: $target[0], others: $others[0], stacks: $parts[0]}' > "$W/state.json" 2>/dev/null ||
  die "cannot gather the stacks"

jq -f "$HERE/check-deployed.jq" "$W/state.json" > "$W/result.json" 2>"$W/err" ||
  die "cannot apply the rules: $(err1)"
jq -e -s 'length == 1 and (.[0] | (.notes | type) == "array" and (.refusals | type) == "array"
  and all(.notes[], .refusals[]; type == "string"))' "$W/result.json" >/dev/null 2>&1 || die "the rules gave no answer"
refused=$(jq -e '.refusals | length' "$W/result.json") || die "the rules gave no answer"
jq -r '.notes[] | "check-deployed: " + .' "$W/result.json" >&2 || die "the rules gave no answer"
if [[ $refused -gt 0 ]]; then
  jq -r '.refusals[] | "check-deployed: refused: " + .' "$W/result.json" >&2
  echo "check-deployed: nothing was changed; docs/operations/deployment.md, \"The deployed-state check\", says what each refusal means" >&2
  exit 1
fi
echo "check-deployed: $COUNT stacks match what is deployed for this $COMMAND" >&2
