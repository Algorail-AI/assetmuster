# shellcheck shell=bash
# Sourced by the `aws` stand-ins of the operator scripts' tests: CloudFormation's answers for one
# installation (muster, dev), whose storage, ingestion and processing stacks are as the
# configurations $DEPLOYED/{storage,ingestion,processing}.json leave them. A test's stand-in for
# `cdk deploy` copies the deployed configuration there, so what is deployed follows the script.
#
# This works out the tables and outputs on its own, not through scripts/installation.sh, which it
# is there to test. infrastructure/test/installation-state.test.ts compares that file with what the
# CDK app itself makes.
#
#   STUB_ABSENT, STUB_UNREADABLE, STUB_FOREIGN, STUB_UNTAGGED   stacks (short names, a list) that do
#       not exist, cannot be read, carry another installation's tags, or none
#   STUB_UNLISTED   stacks whose resources cannot be listed
#       Each is also read from a file, $DEPLOYED/{absent,unreadable,foreign,untagged,unlisted}, so
#       that it can become true part way through a script.
#   STUB_STACK_STATUS=NAME=STATUS   one stack's status
#   STUB_STACK_EDIT=NAME=JQ   a change to that stack's description
#   STUB_LISTS=WORDS   the first answers to the clean-ups' wait: fail, or busy
#   STUB_SETTINGS=JSON   the ingest and admin functions' settings, or denied
#   STUB_WHEN=PATTERN STUB_DO=COMMANDS   run once, just before the first call that matches
#   STUB_REMERGE, STUB_TODOSWEEP, STUB_PROJSWEEP, STUB_ARCHIVE   those functions' names (None: no
#       such output); STUB_FUNCTION, STUB_PAUSED, STUB_SHARDS, STUB_MODE, STUB_STAGE   override an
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
  local listed="STUB_${1^^}"
  [[ " ${!listed:-} $(cat "$DEPLOYED/$1" 2>/dev/null) " == *" $2 "* ]]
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
stub_cfn() {
  : "${STUB_ABSENT=web evidence-copy}"
  local name='' prev='' a short status=UPDATE_COMPLETE tags id outputs live
  for a in "$@"; do [[ $prev == --stack-name ]] && name=$a; prev=$a; done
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
  if stub_marked unreadable "$short"; then
    printf '\naws: [ERROR]: An error occurred (Throttling) when calling the %s operation: Rate exceeded\n' "$2" >&2
    exit 254
  fi
  if stub_marked absent "$short"; then
    printf '\naws: [ERROR]: An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id %s does not exist\n' "$name" >&2
    exit 254
  fi
  id="arn:aws:cloudformation:example-region-1:123456789012:stack/$name/${short:0:1}1"
  if [[ $2 == list-stack-resources ]]; then
    ! stub_marked unlisted "$short" || { echo "An error occurred (Throttling) when calling the ListStackResources operation" >&2; exit 254; }
    case "$*" in *--query*) echo "${STUB_LOGS_IN_STACK:-0}"; return 0 ;; esac
    stub_tables | jq -Rn --arg dropped "${STUB_DROPPED_TABLES:-}" '[inputs] | {StackResourceSummaries: (
      map({ResourceType: "AWS::DynamoDB::Table", PhysicalResourceId: ., ResourceStatus: "UPDATE_COMPLETE"})
      + ($dropped | split(" ") | map(select(. != "") | {ResourceType: "AWS::DynamoDB::Table", PhysicalResourceId: ., ResourceStatus: "DELETE_SKIPPED"}))
      + [{ResourceType: "AWS::S3::Bucket", PhysicalResourceId: "muster-dev-evidence", ResourceStatus: "CREATE_COMPLETE"}])}'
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
        | to_entries | map({OutputKey: .key, OutputValue: .value})' "$DEPLOYED/storage.json") ;;
    processing)
      outputs=$(jq -c --arg remerge "${STUB_REMERGE:-None}" --arg todo "${STUB_TODOSWEEP:-None}" --arg proj "${STUB_PROJSWEEP:-None}" \
        --arg archive "${STUB_ARCHIVE:-None}" --arg fn "${STUB_FUNCTION-muster-dev-rebuild}" --arg paused "${STUB_PAUSED:-}" \
        --arg shards "${STUB_SHARDS:-}" --arg mode "${STUB_MODE:-}" --arg stage "${STUB_STAGE:-}" '
        def dflt($v): if . == "" then $v else . end;
        . as $c
        | {WorkerFunctionName: "muster-dev-processworker", Paused: ($paused | dflt(($c.processing.paused // false) | tostring)),
         RemergeFunctionName: $remerge, TodoSweepFunctionName: $todo, ProjectionSweepFunctionName: $proj, DecisionArchiveFunctionName: $archive}
        + if $c.rebuild.enabled != true then {} else
            {RebuildFunctionName: $fn, RebuildRoleName: "muster-dev-rebuild-role", RebuildTargetTable: "muster-dev-inventory-g\($c.rebuild.targetGeneration)",
             RebuildShards: ($shards | dflt(($c.rebuild.shards // 32) | tostring)), RebuildMode: ($mode | dflt($c.rebuild.mode // "repair"))} end
        + if $c.rebuild.enabled != true or $c.rebuild.mode != "restore" then {} else
            {RestoreStage: ($stage | dflt($c.rebuild.restore.stage)),
             RestoreControlTable: ("muster-dev-control" + if $c.rebuild.restore.controlGeneration == 1 then "" else "-g\($c.rebuild.restore.controlGeneration)" end)} end
        | to_entries | map(select(.value != "None" and .value != "") | {OutputKey: .key, OutputValue: .value})' "$DEPLOYED/processing.json") ;;
  esac
  local change=.
  [[ ${STUB_STACK_EDIT:-} != "$short="* ]] || change=${STUB_STACK_EDIT#*=}
  printf '{"StackName":"%s","StackId":"%s","StackStatus":"%s","Tags":%s,"Outputs":%s}\n' "$name" "$id" "$status" "$tags" "$outputs" |
    jq -c "{Stacks: [$change]}"
}
