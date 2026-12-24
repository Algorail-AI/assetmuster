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

# The version of the recovery scripts' safeguards. scripts/deploy.sh runs them from an older commit
# only when that commit has the same number as main's latest: an older one lacks a safeguard.
# shellcheck disable=SC2034 # read by scripts/deploy.sh
RECOVERY_VERSION=1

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

# installation_table FAMILY GENERATION: that table's name, as infrastructure/lib/config.ts makes it.
installation_table() {
  if [[ $2 == 1 && $1 != inventory ]]; then echo "$PREFIX-$ENVIRONMENT-$1"; else echo "$PREFIX-$ENVIRONMENT-$1-g$2"; fi
}

# installation_stack SUFFIX [REGION]: print the stack's description, as JSON.
#   0  printed: it exists, in this account and region, with this installation's tags
#   1  it does not exist (CloudFormation said exactly that; nothing is printed)
#   2  it could not be read, or it is not this installation's (said on stderr)
installation_stack() {
  local name="$PREFIX-$ENVIRONMENT-$1" region=${2:-$REGION} answer err said missing rc
  missing="An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id $name does not exist"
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
  # Its own answer that the stack does not exist, the whole line: AWS CLI 2.38 and later put
  # "aws: [ERROR]: " before it (after a blank line), earlier versions print it bare.
  grep -qxF -e "$missing" -e "aws: [ERROR]: $missing" <<<"$said" && return 1
  said=$(grep -m1 -v '^[[:space:]]*$' <<<"$said")
  installation_say "cannot read stack $name: ${said:0:300}"
  return 2
}

# stack_output STACK-JSON KEY: that output's value, or nothing when the stack has no such output.
stack_output() { jq -r --arg k "$2" '[.Outputs[]? | select(.OutputKey == $k) | .OutputValue][0] // empty' <<<"$1"; }
stack_id() { jq -r .StackId <<<"$1"; }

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

# installation_owned CONFIG: every stack `cdk deploy --all` would touch, where it exists, is this
# installation's and settled. 0 yes, 2 no or unreadable (said on stderr).
installation_owned() {
  local suffix region stack rc copy
  copy=$(jq -r 'if .evidenceCopy.enabled == true and (.evidenceCopy.account // .account) == .account
    then .evidenceCopy.region // .region else "" end' "$1") || return 2
  for suffix in storage ingestion archive processing web evidence-copy; do
    region=$REGION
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
  done
}

# installation_pause: whether ingestion and administration are paused, as JSON, from the settings the
# two functions run with now. Each answer must hold the function's own MUSTER_ENVIRONMENT, so one
# without its settings is not taken for "not paused". 0 printed, 2 not (said on stderr).
installation_pause() {
  local ingest admin
  ingest=$(aws lambda get-function-configuration --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-ingest" \
    --query 'Environment.Variables.[MUSTER_ENVIRONMENT, MUSTER_MAINTENANCE_INGESTION]' --output json) &&
    admin=$(aws lambda get-function-configuration --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-admin" \
      --query 'Environment.Variables.[MUSTER_ENVIRONMENT, MUSTER_MAINTENANCE_CONFIGURATION]' --output json) &&
    jq -cen --argjson i "$ingest" --argjson a "$admin" --arg e "$ENVIRONMENT" \
      'select($i[0] == $e and $a[0] == $e) | {ingestion: ($i[1] == "true"), configuration: ($a[1] == "true")}' 2>/dev/null || {
    installation_say "cannot read whether ingestion and administration are paused"
    return 2
  }
}

# installation_state: what is deployed, as JSON: the storage stack's id, its live tables and every
# table it holds by family and generation; whether ingestion and administration are paused (null
# when there is no ingestion stack); and the processing stack's pause and rebuild runner (null when
# there is no processing stack). 0 printed, 2 not (said on stderr).
installation_state() {
  local storage ingestion processing tables rc
  storage=$(installation_stack storage) && rc=0 || rc=$?
  if [[ $rc -ne 0 ]]; then
    [[ $rc -ne 1 ]] || installation_say "stack $PREFIX-$ENVIRONMENT-storage does not exist"
    return 2
  fi
  ingestion=$(installation_stack ingestion) && rc=0 || rc=$?
  [[ $rc -ne 2 ]] || return 2
  if [[ $rc -eq 0 ]]; then ingestion=$(installation_pause) || return 2; else ingestion=null; fi
  processing=$(installation_stack processing) && rc=0 || rc=$?
  [[ $rc -ne 2 ]] || return 2
  [[ $rc -eq 0 ]] || processing=null
  # By the stack's id, so the tables are those of the stack whose tags were just read.
  if ! tables=$(aws cloudformation list-stack-resources --region "$REGION" --stack-name "$(stack_id "$storage")" --output json); then
    installation_say "cannot list the tables of stack $PREFIX-$ENVIRONMENT-storage"
    return 2
  fi
  jq -ce -n --arg b "$PREFIX-$ENVIRONMENT-" --argjson s "$storage" --argjson p "$processing" --argjson i "$ingestion" --argjson r "$tables" '
    def out($st; $k): [$st.Outputs[]? | select(.OutputKey == $k) | .OutputValue][0] // null;
    # Generation 1 of observations and control keeps the bare name; every other table ends in -gN.
    def generation: . as $n | first(
      (("observations", "control") as $f | select($n == $b + $f) | {f: $f, g: 1}),
      (("observations", "control", "inventory") as $f | select($n | startswith($b + $f + "-g"))
        | ($n[($b + $f + "-g" | length):]) | select(test("^[1-9][0-9]*$")) | {f: $f, g: tonumber}),
      {f: "unknown", g: $n});
    ($r.StackResourceSummaries | if type == "array" then . else error("no resources") end) as $all
    | [$all[] | select(.ResourceType == "AWS::DynamoDB::Table" and (.ResourceStatus | IN("DELETE_COMPLETE", "DELETE_SKIPPED") | not))
        | .PhysicalResourceId | generation] as $t
    | {storage: {id: $s.StackId,
        live: {observations: out($s; "ObservationsTableName"), control: out($s; "ControlTableName"), inventory: out($s; "InventoryTableName")},
        tables: (reduce ("observations", "control", "inventory", "unknown") as $f ({}; .[$f] = ([$t[] | select(.f == $f) | .g] | sort)))},
       ingestion: $i,
       processing: (if $p == null then null else {paused: out($p; "Paused"), runner: (out($p; "RebuildFunctionName") != null),
         target: out($p; "RebuildTargetTable"), mode: out($p; "RebuildMode"),
         stage: out($p; "RestoreStage"), control: out($p; "RestoreControlTable")} end)}' 2>/dev/null || {
    installation_say "cannot read what stack $PREFIX-$ENVIRONMENT-storage holds"
    return 2
  }
}

# installation_wanted CONFIG: what a deploy of that configuration leaves, in the same form (without
# the stack's id). The table names are infrastructure/lib/config.ts's.
installation_wanted() {
  jq -ce --arg b "$PREFIX-$ENVIRONMENT-" '
    def name($f; $g): $b + $f + (if $g == 1 and $f != "inventory" then "" else "-g\($g)" end);
    def live($f): .[$f].tableGeneration // 1;
    def held($f): [live($f), (.[$f].retainedGenerations // [])[]];
    (.rebuild.enabled == true) as $runner
    | (if $runner and .rebuild.mode == "restore" then .rebuild.restore else null end) as $restore
    | {storage: {
        live: {observations: name("observations"; live("observations")), control: name("control"; live("control")), inventory: name("inventory"; live("inventory"))},
        tables: {
          observations: (held("observations") + (if $restore.stage == "observations" then [$restore.observationsGeneration] else [] end) | unique),
          control: (held("control") + (if $restore.stage == "observations" then [$restore.controlGeneration] else [] end) | unique),
          inventory: (held("inventory") + (if $runner then [.rebuild.targetGeneration] else [] end) | unique),
          unknown: []}},
       ingestion: {ingestion: (.maintenance.ingestion == true), configuration: (.maintenance.configuration == true)},
       processing: (if .processing.enabled != true then null else {
         paused: (if .processing.paused == true then "true" else "false" end), runner: $runner,
         target: (if $runner then name("inventory"; .rebuild.targetGeneration) else null end),
         mode: (if $runner then .rebuild.mode // "repair" else null end),
         stage: ($restore.stage // null),
         control: (if $restore == null then null else name("control"; $restore.controlGeneration) end)} end)}' "$1"
}

# installation_differences STATE WANTED [storage|ingestion|processing]: one line for each way what is deployed
# differs from what a configuration gives; nothing when they agree.
installation_differences() {
  jq -rn --argjson d "$1" --argjson w "$2" --arg only "${3:-}" '
    def list: "[" + (map(tostring) | join(" ")) + "]";
    def runner: if . == null then "no processing stack" elif .runner | not then "no rebuild runner"
      else "a \(.mode // "?") runner" + (if .stage then " in its \(.stage) stage" else "" end) + " filling \(.target // "?")"
        + (if .control then ", its run recorded in \(.control)" else "" end) end;
    def part($p): $only == "" or $only == $p;
    (if part("storage") | not then empty else
      (("observations", "control", "inventory") as $f
        | select($d.storage.tables[$f] != $w.storage.tables[$f])
        | "\($f) generations: the configuration names \($w.storage.tables[$f] | list), the storage stack has \($d.storage.tables[$f] | list)"),
      (("observations", "control", "inventory") as $f
        | select($d.storage.live[$f] != $w.storage.live[$f])
        | "live \($f) table: the configuration says \($w.storage.live[$f]), the deployed one is \($d.storage.live[$f] // "unreadable")"),
      (select($d.storage.tables.unknown != []) | "the storage stack has tables this version does not know: \($d.storage.tables.unknown | list)") end),
    (if part("ingestion") | not then empty else
      # An ingestion stack that does not exist takes nothing in.
      (("ingestion", "configuration") as $k
        | select($d.ingestion != null and $d.ingestion[$k] != $w.ingestion[$k])
        | "maintenance.\($k): the configuration says \($w.ingestion[$k]), the deployed function runs with \($d.ingestion[$k])") end),
    (if part("processing") | not then empty else
      # A processing stack that does not exist yet holds nothing to lose: the next deploy makes it.
      (select($d.processing != null or $w.processing.runner)
        | select(($d.processing | del(.paused)?) != ($w.processing | del(.paused)?))
        | "rebuild runner: the configuration gives \($w.processing | runner), but deployed is \($d.processing | runner)"),
      (select($d.processing != null and $w.processing != null and $d.processing.paused != $w.processing.paused)
        | "processing.paused: the configuration says \($w.processing.paused), the deployed stack \($d.processing.paused // "does not say")") end)'
}

# installation_at DIR STAGE...: whether the storage, ingestion and processing stacks are each exactly
# as one of the configurations DIR/STAGE.json leaves it. A deploy that stopped part way leaves one stack a
# stage behind the other, so each is compared on its own. 0 yes; 1 no (INSTALLATION_WHY says how
# the first that is not differs from the first stage named); 2 cannot tell (said on stderr).
INSTALLATION_WHY=''
installation_at() {
  local dir=$1 now wanted stack stage found differences
  shift
  INSTALLATION_WHY=''
  now=$(installation_state) || return 2
  for stack in storage ingestion processing; do
    found=0 INSTALLATION_WHY=''
    for stage in "$@"; do
      if ! wanted=$(installation_wanted "$dir/$stage.json"); then
        installation_say "cannot read the table generations in $dir/$stage.json"
        return 2
      fi
      if ! differences=$(installation_differences "$now" "$wanted" "$stack"); then
        installation_say "cannot compare what is deployed with $dir/$stage.json"
        return 2
      fi
      [[ -n "$differences" ]] || { found=1 INSTALLATION_WHY=''; break; }
      [[ -n "$INSTALLATION_WHY" ]] || INSTALLATION_WHY=$differences
    done
    [[ $found -eq 1 ]] || return 1
  done
}
