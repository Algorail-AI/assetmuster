# shellcheck shell=bash
# Sourced by the `aws` stand-ins of the operator scripts' tests: CloudFormation's answers for one
# installation (muster, dev), whose storage, ingestion, archive and processing stacks are as the
# configurations $DEPLOYED/{storage,ingestion,archive,processing}.json leave them. A test's stand-in for
# `cdk deploy` copies the deployed configuration there, so what is deployed follows the script.
#
# This works out the tables and outputs on its own, not through scripts/installation.sh, which it
# is there to test. infrastructure/test/installation-state.test.ts compares that file with what the
# CDK app itself makes.
#
#   STUB_ABSENT, STUB_UNREADABLE, STUB_FOREIGN, STUB_UNTAGGED   stacks (short names, a list) that do
#       not exist, cannot be read, carry another installation's tags, or none
#   STUB_UNLISTED   stacks whose resources cannot be listed
#   STUB_UNTEMPLATED   stacks whose template cannot be read
#       Each is also read from a file, $DEPLOYED/{absent,unreadable,foreign,untagged,unlisted,
#       untemplated}, so that it can become true part way through a script; so is a stack's status,
#       from $DEPLOYED/status-NAME, and which were deleted and made again, from $DEPLOYED/again.
#   STUB_STACK_STATUS=NAME=STATUS   one stack's status
#   STUB_STACK_EDIT=NAME=JQ   a change to that stack's description
#   STUB_BOUND=NAME=JQ   a change to that stack's template
#   STUB_RESOURCES=JQ   a change to the list of the storage stack's resources
#   STUB_LISTS=WORDS   the first answers to the clean-ups' wait: fail, or busy
#   STUB_SETTINGS=JSON   the ingest and admin functions' settings, or denied
#   STUB_WHEN=PATTERN STUB_DO=COMMANDS   run once, just before the first call that matches
#   STUB_REMERGE, STUB_TODOSWEEP, STUB_PROJSWEEP, STUB_ARCHIVE   those functions' names (None: no
#       such output); STUB_FUNCTION, STUB_PAUSED, STUB_SHARDS, STUB_MODE, STUB_STAGE, STUB_PROTOCOL   override an
#       output that otherwise follows the configuration
#   STUB_DROPPED_TABLES   tables the storage stack once had and no longer holds

stub_tables() { # the tables the storage stack holds, one a line
  jq -r 'def names($f; $extra): ([(.[$f].tableGeneration // 1), (.[$f].retainedGenerations // [])[]] + $extra)[]
      | if . == 1 and $f != "inventory" then "muster-dev-" + $f else "muster-dev-" + $f + "-g" + tostring end;
    (if .rebuild.enabled == true then . else del(.rebuild) end) as $c | $c
    | ($c.rebuild.restore | select(.stage == "observations")) // {} | . as $r | $c
    | names("observations"; [$r.observationsGeneration // empty]),
      names("control"; [$r.controlGeneration // empty]),
      names("inventory"; [$c.rebuild.targetGeneration // empty])' "$DEPLOYED/storage.json"
}
stub_marked() { # stub_marked KIND STACK
  local listed="STUB_${1^^}" more=''
  [[ ! -s "$DEPLOYED/$1" ]] || more=$(<"$DEPLOYED/$1")
  [[ " ${!listed:-} $more " == *" $2 "* ]]
}
stub_when() { # stub_when CALL
  # shellcheck disable=SC2053 # a pattern on purpose
  if [[ -n ${STUB_WHEN:-} && ! -e "$DEPLOYED/did" && "$1" == $STUB_WHEN ]]; then
    : > "$DEPLOYED/did"
    eval "$STUB_DO"
  fi
}
stub_settings() { # lambda get-function-configuration, of the ingest or the admin function
  local key
  case "$*" in *" muster-dev-ingest "*) key=ingestion ;; *" muster-dev-admin "*) key=configuration ;; *) echo "stub: whose settings? $*" >&2; exit 99 ;; esac
  [[ "${STUB_SETTINGS:-}" != denied ]] || { echo "An error occurred (AccessDeniedException) when calling the GetFunctionConfiguration operation" >&2; exit 254; }
  [[ -z "${STUB_SETTINGS:-}" ]] || { echo "$STUB_SETTINGS"; return 0; }
  jq -c --arg k "$key" '["dev", (if .maintenance[$k] == true then "true" else null end)]' "$DEPLOYED/ingestion.json"
}
# stub_template STACK [JQ]: its functions, with the tables their settings name. The rebuild runner of a
# restore works on tables that are not live yet, as in the real stack.
stub_template() {
  jq --arg s "$1" 'def name($f; $g): "muster-dev-" + $f + if $g == 1 and $f != "inventory" then "" else "-g\($g)" end;
    def live($f): name($f; .[$f].tableGeneration // 1);
    def fn($n; $v): {Type: "AWS::Lambda::Function", Properties: {FunctionName: "muster-dev-\($n)", Environment: {Variables: ({MUSTER_ENVIRONMENT: "dev"} + $v)}}};
    {MUSTER_OBSERVATIONS_TABLE: live("observations"), MUSTER_CONTROL_TABLE: live("control")} as $two | ($two + {MUSTER_INVENTORY_TABLE: live("inventory")}) as $all
    | {Resources: ({Other: {Type: "AWS::SQS::Queue", Properties: {}}} + if $s == "ingestion" then {Ingest: fn("ingest"; $two), Read: fn("read"; $all), Auth: fn("auth"; {})}
        elif $s == "archive" then {Archiver: fn("archiver"; $two)}
        elif $s == "processing" then {Worker: fn("processworker"; $all), Sweep: fn("decisionarchive"; $two)}
          + (if .rebuild.enabled == true then {Runner: fn("rebuild"; {MUSTER_OBSERVATIONS_TABLE: name("observations"; .rebuild.restore.observationsGeneration // 1),
              MUSTER_CONTROL_TABLE: name("control"; .rebuild.restore.controlGeneration // 1), MUSTER_REBUILD_LIVE_TABLE: live("inventory")})} else {} end)
        elif $s == "storage" and .evidenceCopy.enabled == true then {CopyPolicy: {Type: "AWS::IAM::Policy", Properties: {PolicyDocument: {Statement: [
            {Sid: "CopyToDestination", Action: ["s3:ReplicateObject", "s3:ReplicateTags"], Condition: {StringEquals: {"aws:ResourceAccount": (.evidenceCopy.account // .account | tostring)}}},
            {Sid: "ReadForReplication", Action: "s3:GetReplicationConfiguration"}]}}}}
        else {} end)} | '"${2:-.}" "$DEPLOYED/$1.json"
}
stub_cfn() {
  # A web or an evidence-copy stack is there when the ingestion stack's configuration has one.
  if [[ -z ${STUB_ABSENT+set} ]]; then
    case "$*" in
      *-web*) jq -e '.web.hosting == true' "$DEPLOYED/ingestion.json" >/dev/null || STUB_ABSENT=web ;;
      *-evidence-copy*) jq -e '.evidenceCopy.enabled == true' "$DEPLOYED/ingestion.json" >/dev/null || STUB_ABSENT=evidence-copy ;;
    esac
  fi
  local name='' prev='' a short status=UPDATE_COMPLETE tags id outputs live region=''
  for a in "$@"; do [[ $prev == --stack-name ]] && name=$a; [[ $prev == --region ]] && region=$a; prev=$a; done
  # The clean-ups' wait lists every stack's status.
  if [[ -z $name ]]; then
    local n words
    n=$(($(cat "$DEPLOYED/lists" 2>/dev/null || echo 0) + 1)); echo "$n" > "$DEPLOYED/lists"
    read -r -a words <<<"${STUB_LISTS:-}"
    case "${words[$((n - 1))]:-}" in
      fail) echo "An error occurred (Throttling) when calling the DescribeStacks operation" >&2; exit 254 ;;
      busy) printf 'UPDATE_COMPLETE\tUPDATE_IN_PROGRESS\n' ;;
      *) echo UPDATE_COMPLETE ;;
    esac
    return 0
  fi
  [[ $name != arn:* ]] || { name=${name#*:stack/}; name=${name%%/*}; }
  short=${name#muster-dev-}
  [[ ${STUB_STACK_STATUS:-} != "$short="* ]] || status=${STUB_STACK_STATUS#*=}
  [[ ! -s "$DEPLOYED/status-$short" ]] || status=$(cat "$DEPLOYED/status-$short")
  if stub_marked unreadable "$short"; then
    printf '\naws: [ERROR]: An error occurred (Throttling) when calling the %s operation: Rate exceeded\n' "$2" >&2
    exit 254
  fi
  if stub_marked absent "$short"; then
    printf '\naws: [ERROR]: An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id %s does not exist\n' "$name" >&2
    exit 254
  fi
  # A stack deleted and made again has a new id: $DEPLOYED/again lists those.
  id="arn:aws:cloudformation:$region:123456789012:stack/$name/${short:0:1}1"
  ! stub_marked again "$short" || id+=again
  if [[ $2 == list-stack-resources ]]; then
    ! stub_marked unlisted "$short" || { echo "An error occurred (Throttling) when calling the ListStackResources operation" >&2; exit 254; }
    case "$*" in *--query*) echo "${STUB_LOGS_IN_STACK:-0}"; return 0 ;; esac
    stub_tables | jq -Rn --arg dropped "${STUB_DROPPED_TABLES:-}" '[inputs] | {StackResourceSummaries: (
      map({ResourceType: "AWS::DynamoDB::Table", PhysicalResourceId: ., ResourceStatus: "UPDATE_COMPLETE"})
      + ($dropped | split(" ") | map(select(. != "") | {ResourceType: "AWS::DynamoDB::Table", PhysicalResourceId: ., ResourceStatus: "DELETE_SKIPPED"}))
      + [{ResourceType: "AWS::S3::Bucket", PhysicalResourceId: "muster-dev-evidence", ResourceStatus: "CREATE_COMPLETE"},
         {ResourceType: "Custom::S3AutoDeleteObjects", PhysicalResourceId: "x", ResourceStatus: "CREATE_COMPLETE"}])}
      | '"${STUB_RESOURCES:-.}"
    return 0
  fi
  if [[ $2 == get-template ]]; then
    ! stub_marked untemplated "$short" || { echo "An error occurred (Throttling) when calling the GetTemplate operation" >&2; exit 254; }
    local change=.
    [[ ${STUB_BOUND:-} != "$short="* ]] || change=${STUB_BOUND#*=}
    stub_template "$short" "$change"
    return 0
  fi
  case "$*" in *StackStatus*) echo "$status"; return 0 ;; esac
  tags='[{"Key":"muster:prefix","Value":"muster"},{"Key":"muster:environment","Value":"dev"}]'
  ! stub_marked foreign "$short" || tags='[{"Key":"muster:prefix","Value":"muster-dev"},{"Key":"muster:environment","Value":"x"}]'
  ! stub_marked untagged "$short" || tags='[]'
  outputs='[]'
  case "$short" in
    storage)
      outputs=$(jq -c 'def name($f): (.[$f].tableGeneration // 1) as $g | "muster-dev-" + $f + if $g == 1 and $f != "inventory" then "" else "-g\($g)" end;
        {EvidenceBucketName: "muster-dev-evidence", ObservationsTableName: name("observations"), ControlTableName: name("control"), InventoryTableName: name("inventory")}
        + (if .evidenceCopy.enabled != true then {} else (.evidenceCopy.region // .region) as $r
            | {EvidenceCopyRegion: $r, EvidenceCopyBucketName: (.evidenceCopy.bucketName // "muster-dev-evidence-copy-\(.evidenceCopy.account // .account)-\($r)")} end)
        | to_entries | map({OutputKey: .key, OutputValue: .value})' "$DEPLOYED/storage.json") ;;
    processing)
      outputs=$(jq -c --arg remerge "${STUB_REMERGE:-None}" --arg todo "${STUB_TODOSWEEP:-None}" --arg proj "${STUB_PROJSWEEP:-None}" \
        --arg archive "${STUB_ARCHIVE:-None}" --arg fn "${STUB_FUNCTION-muster-dev-rebuild}" --arg paused "${STUB_PAUSED:-}" \
        --arg shards "${STUB_SHARDS:-}" --arg mode "${STUB_MODE:-}" --arg stage "${STUB_STAGE:-}" --arg protocol "${STUB_PROTOCOL:-}" '
        def dflt($v): if . == "" then $v else . end;
        . as $c
        | {WorkerFunctionName: "muster-dev-processworker", Paused: ($paused | dflt(($c.processing.paused // false) | tostring)),
         RemergeFunctionName: $remerge, TodoSweepFunctionName: $todo, ProjectionSweepFunctionName: $proj, DecisionArchiveFunctionName: $archive}
        + if $c.rebuild.enabled != true then {} else
            {RebuildFunctionName: $fn, RebuildRoleName: "muster-dev-rebuild-role", RebuildTargetTable: "muster-dev-inventory-g\($c.rebuild.targetGeneration)",
             RebuildShards: ($shards | dflt(($c.rebuild.shards // 32) | tostring)), RebuildMode: ($mode | dflt($c.rebuild.mode // "repair")), RebuildProtocol: ($protocol | dflt("2"))} end
        + if $c.rebuild.enabled != true or $c.rebuild.mode != "restore" then {} else
            {RestoreStage: ($stage | dflt($c.rebuild.restore.stage)),
             RestoreObservationsTable: ("muster-dev-observations" + if $c.rebuild.restore.observationsGeneration == 1 then "" else "-g\($c.rebuild.restore.observationsGeneration)" end),
             RestoreControlTable: ("muster-dev-control" + if $c.rebuild.restore.controlGeneration == 1 then "" else "-g\($c.rebuild.restore.controlGeneration)" end)} end
        | to_entries | map(select(.value != "None" and .value != "") | {OutputKey: .key, OutputValue: .value})' "$DEPLOYED/processing.json") ;;
  esac
  local answer
  printf -v answer '{"StackName":"%s","StackId":"%s","StackStatus":"%s","Tags":%s,"Outputs":%s}' "$name" "$id" "$status" "$tags" "$outputs"
  if [[ ${STUB_STACK_EDIT:-} == "$short="* ]]; then jq -c "{Stacks: [${STUB_STACK_EDIT#*=}]}" <<<"$answer"; else echo "{\"Stacks\":[$answer]}"; fi
}
