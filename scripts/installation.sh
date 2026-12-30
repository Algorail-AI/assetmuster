# shellcheck shell=bash
# Sourced by the operator scripts that act on a deployed installation: whose stacks these are, and
# what is deployed in them. Read-only.
#
# The caller sets PREFIX, ENVIRONMENT, REGION and ACCOUNT first. Nothing here exits: every function
# answers with an exit code, and says on stderr why it could not.
#
# Two installations can give one stack name (`muster-qa` with `dev`, and `muster` with `qa-dev`), so
# a name alone proves nothing: every stack must carry both of its installation's tags
# (infrastructure/lib/app.ts), and what is read from a stack comes from the same answer as its tags.

installation_say() { echo "installation: $*" >&2; }

# installation_own_file CONFIG: the operator's own file, to name in messages and offer to update.
# scripts/deploy.sh hands a script its checked copy, which it also names in MUSTER_CONFIG, and the
# operator's file in MUSTER_CONFIG_ORIGINAL. That name counts for that very copy only: left over in
# the environment beside any other file, it would name the wrong one.
installation_own_file() {
  if [[ -n "${MUSTER_CONFIG_ORIGINAL:-}" && -n "${MUSTER_CONFIG:-}" && "$1" -ef "$MUSTER_CONFIG" ]]; then
    printf '%s\n' "$MUSTER_CONFIG_ORIGINAL"
  else
    printf '%s\n' "$1"
  fi
}

# aws_missing OPERATION NAME TEXT: whether TEXT, what the AWS CLI said when a call failed, holds that
# operation's own answer that NAME does not exist: the whole line, as AWS words it, so neither
# another call's error nor one about a longer name counts. AWS CLI 2.38 and later put
# "aws: [ERROR]: " before the line, earlier versions print it bare. When the CLI got no credentials,
# the text holds whatever the program that should have given them printed: no answer of AWS's.
aws_missing() {
  local line error said
  case "$1" in
    DescribeStacks) error=ValidationError said="Stack with id $2 does not exist" ;;
    DescribeTable) error=ResourceNotFoundException said="Requested resource not found: Table: $2 not found" ;;
    GetFunction) error=ResourceNotFoundException said="Function not found: arn:PARTITION:lambda:$REGION:$ACCOUNT:function:$2" ;;
    GetRole) error=NoSuchEntity said="The role with name $2 cannot be found." ;;
    *) return 1 ;;
  esac
  [[ "$3" != *"Error when retrieving credentials"* ]] || return 1
  while IFS= read -r line; do
    line=${line#"aws: [ERROR]: "}
    # The partition is the one part not known here.
    [[ "$line" =~ \ arn:([a-z-]+):lambda: ]] && line=${line/":${BASH_REMATCH[1]}:"/:PARTITION:}
    [[ "$line" == "An error occurred ($error) when calling the $1 operation: $said" ]] && return 0
  done <<<"$3"
  return 1
}

# counted: the sum of the counts on standard input, one a line (the CLI gives one for each page).
# Fails when there is none, or when one is not a count: neither is zero.
counted() { awk '!/^[0-9]+$/ { bad = 1 } { n += $1 } END { if (bad || NR == 0) exit 1; print n + 0 }'; }

# installation_table FAMILY GENERATION: that table's name, as infrastructure/lib/config.ts makes it.
installation_table() {
  if [[ $2 == 1 && $1 != inventory ]]; then echo "$PREFIX-$ENVIRONMENT-$1"; else echo "$PREFIX-$ENVIRONMENT-$1-g$2"; fi
}

# installation_stack SUFFIX [REGION]: print the stack's description, as JSON.
#   0  printed: it exists, in this account and region, with this installation's tags
#   1  it does not exist (CloudFormation said exactly that; nothing is printed)
#   2  it could not be read, or it is not this installation's (said on stderr)
installation_stack() {
  local name="$PREFIX-$ENVIRONMENT-$1" region=${2:-$REGION} answer err said rc
  # Kept apart, so a warning the CLI prints beside a good answer does not spoil it.
  err=$(mktemp) || { installation_say "cannot create a temporary file"; return 2; }
  answer=$(aws cloudformation describe-stacks --region "$region" --stack-name "$name" --output json 2>"$err") && rc=0 || rc=$?
  said=$(cat "$err")
  rm -f "$err"
  if [[ $rc -eq 0 ]]; then
    if ! answer=$(jq -ce --arg n "$name" --arg id ":cloudformation:$region:$ACCOUNT:stack/$name/" \
      'select((.Stacks | length) == 1) | .Stacks[0]
       | select(.StackName == $n and (.StackId | type) == "string" and (.StackId | contains($id)) and (.StackStatus | type) == "string")' \
      <<<"$answer" 2>/dev/null); then
      installation_say "cannot read stack $name's description"
      return 2
    fi
    if ! jq -e --arg p "$PREFIX" --arg e "$ENVIRONMENT" '[.Tags[]? | {(.Key): .Value}] | add // {}
      | .["muster:prefix"] == $p and .["muster:environment"] == $e' <<<"$answer" >/dev/null; then
      installation_say "stack $name is not tagged as prefix $PREFIX, environment $ENVIRONMENT, so it is not known to be this installation's (one deployed before the tags existed gets them from its next deploy)"
      return 2
    fi
    printf '%s\n' "$answer"
    return 0
  fi
  aws_missing DescribeStacks "$name" "$said" && return 1
  said=$(grep -m1 -v '^[[:space:]]*$' <<<"$said")
  installation_say "cannot read stack $name: ${said:0:300}"
  return 2
}

# stack_output STACK-JSON KEY: that output's value, or nothing when the stack has no such output.
stack_output() { jq -r --arg k "$2" '[.Outputs[]? | select(.OutputKey == $k) | .OutputValue][0] // empty' <<<"$1"; }
stack_id() { jq -r .StackId <<<"$1"; }

# installation_plain FILE: the configuration with every number spelled plainly (1, never 1.0 or 1e0)
# and the account as text, which is how infrastructure/lib/config.ts reads them. A table's name is
# made from its generation, so a spelling must not make another name.
installation_plain() {
  jq 'walk(if type == "number" then . + 0 else . end) | if (.account | type) == "number" then .account |= tostring else . end' "$1"
}

# installation_config FILE OUT: check FILE as the CDK app would, then write it to OUT, plainly. Do
# this before anything is read from it: names from it go into paths and AWS calls, and writing it
# again would hide a key given twice. 0 written, 1 not valid, 2 not written (INSTALLATION_WHY).
installation_config() {
  local said root
  root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || return 2
  if ! said=$(cd "$root/infrastructure" && pnpm -s exec tsx bin/check-config.ts "$1" 2>&1); then
    INSTALLATION_WHY=$(grep -v ': valid$' <<<"$said" | head -3)
    INSTALLATION_WHY=${INSTALLATION_WHY//"$1: "/}
    return 1
  fi
  installation_plain "$1" > "$2" && [[ -s "$2" ]] || { INSTALLATION_WHY="cannot write $2"; return 2; }
}

# installation_settled STACK-JSON: whether nothing is in progress and nothing failed half-way.
installation_settled() {
  jq -e '.StackStatus as $s | any("CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE",
    "IMPORT_COMPLETE", "IMPORT_ROLLBACK_COMPLETE"; . == $s)' <<<"$1" >/dev/null
}

# installation_wait SUFFIX...: wait until none of those stacks has an operation in progress (an
# interrupted deploy leaves CloudFormation finishing on its own), up to 30 minutes. A read that
# fails says nothing, so it is waited out too. 0 none has, 1 gave up.
installation_wait() {
  local suffix own='' states
  # By exact name: another installation's stacks can begin the same way.
  for suffix in "$@"; do own+="${own:+ || }StackName=='$PREFIX-$ENVIRONMENT-$suffix'"; done
  for _ in {1..180}; do
    states=$(aws cloudformation describe-stacks --region "$REGION" --query "Stacks[?$own].StackStatus" --output text 2>/dev/null) &&
      [[ "$states" != *_IN_PROGRESS* ]] && return 0
    sleep 10
  done
  return 1
}

# installation_pause: whether ingestion and administration are paused, as JSON, from the settings the
# two functions run with now. Each answer must be exactly the two settings asked for, with the
# function's own MUSTER_ENVIRONMENT, so a partial one is not taken for "not paused". 0 printed, 2 not
# (said on stderr).
installation_pause() {
  local ingest admin
  ingest=$(aws lambda get-function-configuration --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-ingest" \
    --query 'Environment.Variables.[MUSTER_ENVIRONMENT, MUSTER_MAINTENANCE_INGESTION]' --output json) &&
    admin=$(aws lambda get-function-configuration --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-admin" \
      --query 'Environment.Variables.[MUSTER_ENVIRONMENT, MUSTER_MAINTENANCE_CONFIGURATION]' --output json) &&
    jq -cen --argjson i "$ingest" --argjson a "$admin" --arg e "$ENVIRONMENT" '
      def paused: select(type == "array" and length == 2 and .[0] == $e and (.[1] == null or .[1] == "true")) | .[1] == "true";
      [($i | paused), ($a | paused)] | select(length == 2) | {ingestion: .[0], configuration: .[1]}' 2>/dev/null || {
    installation_say "cannot read whether ingestion and administration are paused"
    return 2
  }
}

# installation_uses STACK-JSON: the live tables that stack's functions are set to use, by family, as
# JSON. The storage stack says which tables are live; a stack deployed at another time can still
# write to the ones before. The rebuild runner is left out: its tables are its own outputs. 0
# printed, 2 not (said on stderr).
installation_uses() {
  local template name
  name=$(jq -r .StackName <<<"$1")
  # By the stack's id, so the template is that of the stack whose tags were just read.
  template=$(aws cloudformation get-template --region "$REGION" --stack-name "$(stack_id "$1")" --template-stage Original \
    --query TemplateBody --output json) &&
    installation_bound <<<"$template" || {
    installation_say "cannot read which tables stack $name uses"
    return 2
  }
}
# installation_bound: the same, from a template on standard input. Every Muster function takes its
# tables from these settings alone (backend/src/config.ts). A setting that is not a plain name (a
# reference, say) cannot be judged, and each stack has at least one function that uses observations.
installation_bound() {
  jq -ce --arg runner "$PREFIX-$ENVIRONMENT-rebuild" '
    (if type == "string" then fromjson else . end).Resources
    | [.[] | select(.Type == "AWS::Lambda::Function") | .Properties | select(.FunctionName != $runner) | .Environment.Variables // {}] as $settings
    | def names($k): [$settings[] | select(has($k)) | .[$k]] | unique | if all(.[]; type == "string") then . else error("not a name") end;
      {observations: names("MUSTER_OBSERVATIONS_TABLE"), control: names("MUSTER_CONTROL_TABLE"), inventory: names("MUSTER_INVENTORY_TABLE")}
    | select(.observations != [])' 2>/dev/null
}

# installation_copier STACK-JSON: the account whose bucket the storage stack may copy the evidence
# into, as JSON. Its outputs name the bucket and the region only; the account is a condition on the
# copying role's permission, so that is what is read. 0 printed, 2 not (said on stderr).
installation_copier() {
  local template
  template=$(aws cloudformation get-template --region "$REGION" --stack-name "$(stack_id "$1")" --template-stage Original \
    --query TemplateBody --output json) &&
    installation_copied <<<"$template" || {
    installation_say "cannot read which account stack $(jq -r .StackName <<<"$1") copies the evidence to"
    return 2
  }
}
# installation_copied: the same, from a template on standard input. A permission without the
# condition reaches a bucket in any account; two that differ cannot be judged.
installation_copied() {
  jq -ce '
    (if type == "string" then fromjson else . end).Resources
    | [.[] | select(.Type | IN("AWS::IAM::Policy", "AWS::IAM::ManagedPolicy", "AWS::IAM::Role")) | .Properties
        | (.PolicyDocument, (.Policies // [] | .[].PolicyDocument)) | objects | [.Statement] | flatten | .[]
        | select([.Action] | flatten | any(.[]; . == "s3:ReplicateObject")) | .Condition.StringEquals["aws:ResourceAccount"] // "any"]
    | flatten | unique | select(length == 1) | .[0] | strings' 2>/dev/null
}

# installation_state CONFIG: what is deployed, as JSON: each stack's id; the storage stack's live
# tables, every table it holds, by family and generation, and where it copies the evidence to; which
# tables the other stacks use; whether ingestion and administration are paused; and the processing
# stack's pause and rebuild runner. A stack that does not exist is null. Every stack
# `cdk deploy --all` of that configuration touches must, where it exists, be this installation's and
# settled, by the same answers the state is read from. 0 printed, 2 not, or one is not (said on
# stderr).
installation_state() {
  local suffix region stack rc copy copier=null paused=null tables
  local -A stacks uses=([ingestion]=null [archive]=null [processing]=null)
  # The copy's account is text in the file; the deployment's may be written as a number.
  copy=$(jq -r 'if .evidenceCopy.enabled == true and (.evidenceCopy.account // .account | tostring) == (.account | tostring)
    then .evidenceCopy.region // .region else "" end' "$1") || return 2
  for suffix in storage ingestion archive processing web evidence-copy; do
    region=$REGION stacks[$suffix]=null
    if [[ $suffix == evidence-copy ]]; then
      [[ -n $copy ]] || continue
      region=$copy
    fi
    stack=$(installation_stack "$suffix" "$region") && rc=0 || rc=$?
    [[ $rc -ne 1 ]] || continue
    [[ $rc -eq 0 ]] || return 2
    if ! installation_settled "$stack"; then
      installation_say "stack $PREFIX-$ENVIRONMENT-$suffix is $(jq -r .StackStatus <<<"$stack"): wait for its deploy to finish, or repair it, first"
      return 2
    fi
    stacks[$suffix]=$stack
  done
  if [[ ${stacks[storage]} == null ]]; then
    installation_say "stack $PREFIX-$ENVIRONMENT-storage does not exist"
    return 2
  fi
  # Of these two, only whether they exist is compared.
  for suffix in web evidence-copy; do [[ ${stacks[$suffix]} == null ]] || stacks[$suffix]='{}'; done
  for suffix in ingestion archive processing; do
    [[ ${stacks[$suffix]} == null ]] || uses[$suffix]=$(installation_uses "${stacks[$suffix]}") || return 2
  done
  [[ -z $(stack_output "${stacks[storage]}" EvidenceCopyBucketName) ]] || copier=$(installation_copier "${stacks[storage]}") || return 2
  [[ ${stacks[ingestion]} == null ]] || paused=$(installation_pause) || return 2
  if ! tables=$(aws cloudformation list-stack-resources --region "$REGION" --stack-name "$(stack_id "${stacks[storage]}")" --output json); then
    installation_say "cannot list the tables of stack $PREFIX-$ENVIRONMENT-storage"
    return 2
  fi
  jq -ce -n --arg b "$PREFIX-$ENVIRONMENT-" --argjson s "${stacks[storage]}" --argjson i "${stacks[ingestion]}" --argjson a "${stacks[archive]}" \
    --argjson p "${stacks[processing]}" --argjson iu "${uses[ingestion]}" --argjson au "${uses[archive]}" --argjson pu "${uses[processing]}" \
    --argjson paused "$paused" --argjson copier "$copier" --argjson w "${stacks[web]}" --argjson c "${stacks[evidence-copy]}" --argjson r "$tables" '
    def out($st; $k): [$st.Outputs[]? | select(.OutputKey == $k) | .OutputValue][0] // null;
    # Generation 1 of observations and control keeps the bare name; every other table ends in -gN.
    def generation: . as $n | first(
      (("observations", "control") as $f | select($n == $b + $f) | {f: $f, g: 1}),
      (("observations", "control", "inventory") as $f | select($n | startswith($b + $f + "-g"))
        | ($n[($b + $f + "-g" | length):]) | select(test("^[1-9][0-9]*\\z")) | tonumber | select(. > 1 or $f == "inventory") | {f: $f, g: .}),
      {f: "unknown", g: $n});
    ($r.StackResourceSummaries | if type == "array" and length > 0 then . else error("no resources") end) as $all
    # A row must say what it is of, in full (AWS::DynamoDB::Table, Custom::Name): one that does not
    # could be a table. (\z is the very end; $ would let a line break follow.)
    | if all($all[]; (.ResourceType | type) == "string"
          and (.ResourceType | test("^([A-Za-z0-9]+::[A-Za-z0-9]+::[A-Za-z0-9]+(::MODULE)?|Custom::[A-Za-z0-9_@-]+)\\z"))
          and (.ResourceStatus | type) == "string" and (.ResourceStatus | test("^[A-Z_]+\\z"))) then . else error("a partial answer") end
    | [$all[] | select(.ResourceType == "AWS::DynamoDB::Table" and (.ResourceStatus | IN("DELETE_COMPLETE", "DELETE_SKIPPED") | not))
        | .PhysicalResourceId | if type == "string" then generation else error("a table without a name") end] as $t
    | {ids: {storage: $s.StackId, ingestion: $i.StackId, archive: $a.StackId, processing: $p.StackId},
       storage: {
        live: {observations: out($s; "ObservationsTableName"), control: out($s; "ControlTableName"), inventory: out($s; "InventoryTableName")},
        copy: ({bucket: out($s; "EvidenceCopyBucketName"), region: out($s; "EvidenceCopyRegion"), account: $copier} | if all(.[]; . == null) then null else . end),
        tables: (reduce ("observations", "control", "inventory", "unknown") as $f ({}; .[$f] = ([$t[] | select(.f == $f) | .g] | sort)))},
       ingestion: (if $i == null then null else {uses: $iu, maintenance: $paused} end),
       archive: (if $a == null then null else {uses: $au} end),
       web: $w, "evidence-copy": $c,
       processing: (if $p == null then null else {uses: $pu, paused: out($p; "Paused"),
         runner: ({function: out($p; "RebuildFunctionName"), target: out($p; "RebuildTargetTable"), shards: out($p; "RebuildShards"),
           mode: out($p; "RebuildMode"), stage: out($p; "RestoreStage"), observations: out($p; "RestoreObservationsTable"),
           control: out($p; "RestoreControlTable")} | if all(.[]; . == null) then null else . end)} end)}' 2>/dev/null || {
    installation_say "cannot read what stack $PREFIX-$ENVIRONMENT-storage holds"
    return 2
  }
}

# installation_wanted CONFIG: what a deploy of that configuration leaves, in the same form (without
# the stacks' ids). The table names are infrastructure/lib/config.ts's. The app always makes the
# storage, ingestion and archive stacks, and the others when the configuration asks for them (the
# evidence copy's only when it is in the same account).
installation_wanted() {
  installation_plain "$1" | jq -ce --arg b "$PREFIX-$ENVIRONMENT-" '
    def name($f; $g): $b + $f + (if $g == 1 and $f != "inventory" then "" else "-g\($g)" end);
    def live($f): .[$f].tableGeneration // 1;
    def held($f): [live($f), (.[$f].retainedGenerations // [])[]];
    (.rebuild.enabled == true) as $runner
    | (if $runner and .rebuild.mode == "restore" then .rebuild.restore else null end) as $restore
    | {observations: [name("observations"; live("observations"))], control: [name("control"; live("control"))], inventory: [name("inventory"; live("inventory"))]} as $uses
    | (.evidenceCopy.account // .account | tostring) as $copyAccount | (.evidenceCopy.region // .region) as $copyRegion
    | {storage: {
        live: ($uses | map_values(.[0])),
        copy: (if .evidenceCopy.enabled == true
          then {bucket: (.evidenceCopy.bucketName // ($b + "evidence-copy-\($copyAccount)-\($copyRegion)")), region: $copyRegion, account: $copyAccount} else null end),
        tables: {
          observations: (held("observations") + (if $restore.stage == "observations" then [$restore.observationsGeneration] else [] end) | unique),
          control: (held("control") + (if $restore.stage == "observations" then [$restore.controlGeneration] else [] end) | unique),
          inventory: (held("inventory") + (if $runner then [.rebuild.targetGeneration] else [] end) | unique),
          unknown: []}},
       ingestion: {uses: $uses, maintenance: {ingestion: (.maintenance.ingestion == true), configuration: (.maintenance.configuration == true)}},
       archive: {uses: ($uses | .inventory = [])},
       web: (if .web.hosting == true then {} else null end),
       "evidence-copy": (if .evidenceCopy.enabled == true and $copyAccount == .account then {} else null end),
       processing: (if .processing.enabled != true then null else {uses: $uses,
         paused: (if .processing.paused == true then "true" else "false" end),
         runner: (if $runner | not then null else {function: ($b + "rebuild"),
           target: name("inventory"; .rebuild.targetGeneration), shards: (.rebuild.shards // 32 | tostring), mode: (.rebuild.mode // "repair"),
           stage: ($restore.stage // null),
           observations: (if $restore == null then null else name("observations"; $restore.observationsGeneration) end),
           control: (if $restore == null then null else name("control"; $restore.controlGeneration) end)} end)} end)}'
}

# installation_is DIR STAGE...: whether the deployment, as last read into INSTALLATION_NOW, is what
# one of the configurations DIR/STAGE.json leaves, or part way from one to the next in the order
# given. A deploy that stopped part way leaves whole stacks at its new stage and whole stacks at the
# one before; every other stack depends on storage, which is therefore never behind them. So each
# stack must be, in everything compared, at one of those stages, and none past the storage stack.
# With INSTALLATION_IDS set (the `ids` of an earlier state), they must also be those very stacks: a
# deployment deleted and made again has the same names and tags. 0 yes; 1 no (INSTALLATION_WHY: one
# line for each difference from the first stage named); 2 cannot tell (said on stderr).
#
# Compared: the tables by family and generation, which are live, which each stack uses, where the
# storage stack copies the evidence to, the ingestion, administration and processing pauses, the
# rebuild runner, and that every stack the configuration asks for exists. Nothing else: an alarm or
# a retention period changed by another deploy is not noticed. Nor is a web or an evidence-copy
# stack that the configuration no longer asks for, which no deploy of it touches.
INSTALLATION_IDS=''
INSTALLATION_NOW=''
INSTALLATION_WHY=''
installation_is() {
  local dir=$1 stage wanted stages='[]'
  shift
  for stage in "$@"; do
    if ! wanted=$(installation_wanted "$dir/$stage.json") ||
      ! stages=$(jq -c --arg n "$stage" --argjson w "$wanted" '. + [{name: $n, wants: $w}]' <<<"$stages"); then
      installation_say "cannot read the table generations in $dir/$stage.json"
      return 2
    fi
  done
  if ! INSTALLATION_WHY=$(jq -rn --argjson d "$INSTALLATION_NOW" --argjson stages "$stages" --argjson ids "${INSTALLATION_IDS:-null}" '
    def list: "[" + (map(tostring) | join(" ")) + "]";
    def copy: if . == null then "no copy" else "one in bucket \(.bucket // "?"), region \(.region // "?"), account \(.account // "?")" end;
    def runner: if . == null then "no rebuild runner" else "a \(.mode // "?") runner" + (if .stage then " in its \(.stage) stage" else "" end)
      + " (\(.function // "?"), \(.shards // "?") shards) filling \(.target // "?")"
      + (if .observations then " from \(.observations)" else "" end) + (if .control then ", its run recorded in \(.control)" else "" end) end;
    # One line for each way that stack, as deployed, differs from what $w gives.
    def differences($stack; $w): $d[$stack] as $has | $w[$stack] as $gets
      | if $stack == "storage" then
          (("observations", "control", "inventory") as $f
            | select($has.tables[$f] != $gets.tables[$f])
            | "\($f) generations: the configuration names \($gets.tables[$f] | list), the storage stack has \($has.tables[$f] | list)"),
          (("observations", "control", "inventory") as $f
            | select($has.live[$f] != $gets.live[$f])
            | "live \($f) table: the configuration says \($gets.live[$f]), the deployed one is \($has.live[$f] // "unreadable")"),
          (select($has.copy != $gets.copy)
            | "evidence copy: the configuration gives \($gets.copy | copy), the storage stack makes \($has.copy | copy)"),
          (select($has.tables.unknown != []) | "the storage stack has tables this version does not know: \($has.tables.unknown | list)")
        elif $gets == null and ($has == null or $stack == "web") then empty
        elif $has == null then "the \($stack) stack does not exist, and the configuration has one"
        elif $gets == null then "there is a \($stack) stack, and the configuration has none"
        elif $stack == "web" or $stack == "evidence-copy" then empty
        else
          (("observations", "control", "inventory") as $f
            | select($has.uses[$f] != $gets.uses[$f])
            | "\($f) table in use: the configuration gives the \($stack) stack \($gets.uses[$f] | list), its functions use \($has.uses[$f] | list)"),
          (if $stack == "ingestion" then
            ("ingestion", "configuration") as $k
            | select($has.maintenance[$k] != $gets.maintenance[$k])
            | "maintenance.\($k): the configuration says \($gets.maintenance[$k]), the deployed function runs with \($has.maintenance[$k])"
          elif $stack == "processing" then
            (select($has.runner != $gets.runner)
              | "rebuild runner: the configuration gives \($gets.runner | runner), but deployed is \($has.runner | runner)"),
            (select($has.paused != $gets.paused)
              | "processing.paused: the configuration says \($gets.paused), the deployed stack \($has.paused // "does not say")")
          else empty end)
        end;
    [("storage", "ingestion", "archive", "processing", "web", "evidence-copy") as $s
      | {stack: $s, at: [range(0; $stages | length) as $i | select([differences($s; $stages[$i].wants)] == []) | $i]}] as $places
    | [("storage", "ingestion", "archive", "processing") as $s | select($ids != null and $ids[$s] != $d.ids[$s]) | $s] as $others
    | if $others != [] then "the \($others[]) stack is not the one this began with: it was deleted, or made again, since"
      elif any($places[]; .at == []) then $places[] | select(.at == []) | differences(.stack; $stages[0].wants)
      else ($places[0].at | max) as $storage | $places[1:][] | select((.at | min) > $storage)
        | "the \(.stack) stack is already at \($stages[.at | min].name), and the storage stack only at \($stages[$storage].name): no deploy leaves them so"
      end' 2>/dev/null); then
    installation_say "cannot compare what is deployed with the configurations in $dir"
    return 2
  fi
  [[ -z "$INSTALLATION_WHY" ]]
}

# installation_at DIR STAGE...: read what is deployed into INSTALLATION_NOW, then installation_is.
installation_at() {
  INSTALLATION_WHY=''
  INSTALLATION_NOW=$(installation_state "$1/$2.json") || return 2
  installation_is "$@"
}
