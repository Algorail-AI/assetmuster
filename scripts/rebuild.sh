#!/usr/bin/env bash
# Run a repair rebuild (ADR-0017 section 13): regenerate every inventory projection, into a fresh
# table, from the recorded decisions and the evidence they were decided from.
#
# NETWORK: yes. Uses Lambda, CloudFormation, CloudWatch, DynamoDB and STS with the AWS credentials
# in your environment. Only these credentials can run a rebuild: nothing in Muster may invoke the
# rebuild function.
#
#   bash scripts/rebuild.sh path/to/config.json [--run-id ID] [--confirm] [--state FOLDER]
#
# Before you run it, deploy with the pipeline quiesced and the runner enabled:
#   "processing": { "enabled": true, "paused": true },
#   "rebuild":    { "enabled": true, "targetGeneration": <a generation no table has> }
#
# What it does:
#   1. Checks the pipeline is quiesced: the worker's stream mapping is disabled and its reserved
#      concurrency is zero. Waits until 15 minutes (the Lambda maximum) have passed since the
#      mapping was disabled, then confirms no worker has run in the last 5 minutes. The re-merge
#      pass, the to-do sweep and the projection sweep, which also write the live tables and run
#      for up to 15 minutes, must have reserved concurrency zero too; it waits until 16 minutes
#      after each one's CloudFormation resource last changed (when its concurrency became zero),
#      then confirms it has not run in the last 5 minutes either.
#      In a repair rebuild it then waits, up to 30 minutes (MUSTER_REBUILD_DRAIN_SECONDS), until
#      every decision is in S3: the decision-archive sweep keeps running while the pipeline is
#      paused and copies what the stream did not (ADR-0017 section 13, step 3). It refuses if
#      decisions are still uncopied then, rather than start a run that would stop on them.
#   2. Checks the target table is empty, unless it is resuming this run id.
#   3. Estimates the cost (about $3.50 per million decisions, section 14), from an upper bound on
#      the archived decisions (the evidence bucket's object count). Above
#      rebuild.confirmAboveUsd (default $100) it stops unless you pass --confirm.
#   4. Saves the run's receipt: a random token and the target table's own id, in a private folder
#      ($HOME/.muster-rebuild, or --state), before the run exists. The runner writes both into the
#      run's record and into the target table in one transaction, so one run owns the table, and
#      works only for a caller that holds the receipt. Resume a run from the same machine.
#   5. Starts the run, then invokes every shard (rebuild.shards, default 32) at once, round after
#      round, until the run is done or stopped (ADR-0018 section 8). Each invocation works for
#      about 12 minutes and checkpoints; the last shard to finish a phase moves the run to the
#      next. A failed invocation is retried in the next round, and the run resumes.
#
#   6. Once the run is done, sets the runner's reserved concurrency to zero, so nothing can start,
#      and waits 16 minutes for anything already running to end; each new attempt at the proof waits
#      again. Then it proves the rebuilt table against the run's own record, and compares it with
#      the live table (compare-cli.ts); the answer is kept in compare.json beside the receipt. Only
#      then does it exit with 0. A restore's table is proven alone: its original may be lost. The
#      comparison needs free disk space there, about the size of the tables it reads (encrypted
#      temporary files, removed at the end).
#
# Afterwards, switch by deploying with inventory.tableGeneration set to the target generation, the old
# one in inventory.retainedGenerations, rebuild.enabled false and processing.paused false.
# Re-running with the same --run-id resumes a run, or proves a finished one again; a stopped run stays stopped (start a new one
# into a fresh table after fixing the cause).
#
# Both stacks must carry this installation's tags (scripts/installation.sh): two installations can
# give one stack name.
#
# An evidence restore (ADR-0018) runs through scripts/restore.sh, which deploys each stage and
# calls this script once per stage. In restore mode the run's checkpoint is in the fresh control
# copy, restore.sh makes the estimate, and a stage whose phases are finished exits with 3.
#
# Exit codes: 0 the run is done and its table proven, 1 it stopped for an operator or failed, 2 usage, setup, or a
# safety refusal (nothing was changed), 3 a restore finished this stage's phases and waits for
# the other stage's deploy.
set -uo pipefail
# Everything written here is this user's alone: the receipt, and what the proof found.
umask 077
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" || exit 2
# shellcheck source=scripts/log-names.sh
source "$(dirname "${BASH_SOURCE[0]}")/log-names.sh" || exit 2
# shellcheck source=scripts/installation.sh
source "$(dirname "${BASH_SOURCE[0]}")/installation.sh" || exit 2

QUIESCE_SECONDS=900
IDLE_SECONDS=300
# A 15-minute function's timeout, and a minute's margin.
LONG_RUN_SECONDS=960
# How long a repair rebuild waits for every decision to reach S3, and how often it looks.
DRAIN_SECONDS=${MUSTER_REBUILD_DRAIN_SECONDS:-1800}
[[ "$DRAIN_SECONDS" =~ ^[0-9]+$ ]] || { echo "rebuild: MUSTER_REBUILD_DRAIN_SECONDS must be a whole number of seconds" >&2; exit 2; }
DRAIN_POLL_SECONDS=60
DOLLARS_PER_MILLION=3.50
# The version of the runner's records and requests: RUN_VERSION in backend/src/rebuild/claim.ts, and
# the deployed runner's RebuildProtocol output.
PROTOCOL=2

die() {
  echo "rebuild: $*" >&2
  exit 2
}
# one FILTER [JQ-OPTIONS]: standard input's one JSON object, when FILTER holds for it; otherwise
# nothing, and a failure. Nothing at all, or two answers, is never an object: `jq -e` alone calls
# empty input a success in older versions.
one() {
  local filter=$1
  shift
  jq -cs "$@" "if length == 1 and (.[0] | type == \"object\" and ($filter)) then .[0] else error(\"not one\") end" 2>/dev/null
}
usage() { sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'; }

CONFIG=""
RUN_ID_GIVEN=0
RUN_ID="rebuild-$(date -u +%Y%m%d%H%M%S)"
CONFIRM=0
STATE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    --run-id) [[ $# -ge 2 ]] || die "--run-id needs a value"; RUN_ID=$2 RUN_ID_GIVEN=1; shift 2 ;;
    --confirm) CONFIRM=1; shift ;;
    --state) [[ -n "${2:-}" ]] || die "--state needs a folder"; STATE=$2; shift 2 ;;
    -*) die "unknown option $1 (see --help)" ;;
    *) [[ -z "$CONFIG" ]] || die "one configuration file only"; CONFIG=$1; shift ;;
  esac
done
[[ -n "$CONFIG" ]] || die "name the deployment configuration (see --help)"
[[ "$RUN_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "--run-id must be 1-64 letters, digits, . _ or -"
for tool in aws jq pnpm; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
# The proof needs this at the end, hours from now: its packages must be here before anything starts.
compare_cli() { (cd "$ROOT" && pnpm -s --filter @muster/backend exec tsx src/rebuild/compare-cli.ts "$@"); }
[[ $(compare_cli 2>/dev/null) == "usage: compare-cli.ts"* ]] || die "cannot run the comparison that proves a rebuild; install the packages first (make setup)"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG has no account"
LIMIT=$(jq -r '.rebuild.confirmAboveUsd // 100' "$CONFIG")
SHARDS=$(jq -r '.rebuild.shards // 32' "$CONFIG")
[[ "$SHARDS" =~ ^[0-9]+$ && $SHARDS -ge 1 && $SHARDS -le 256 ]] || die "rebuild.shards must be 1 to 256"
MAX_FAILURES=4
# At most this many invocations at once from this machine (each AWS CLI takes tens of MB).
PARALLEL=32
[[ $(jq -r '.rebuild.enabled // false' "$CONFIG") == true ]] ||
  die "$CONFIG does not have rebuild.enabled; deploy with it (and processing.paused) first"
CALLER=$(aws sts get-caller-identity --region "$REGION" --query Account --output text) || die "no AWS credentials"
[[ "$CALLER" == "$ACCOUNT" ]] || die "your credentials are for account $CALLER, but $CONFIG is for $ACCOUNT"
[[ $(jq -r '.fipsEndpoints // false' "$CONFIG") == true ]] && export AWS_USE_FIPS_ENDPOINT=true

# Each stack is read once, and must carry this installation's tags: everything below that is waited
# for, read or invoked is named by these two answers. A stack that cannot be read stops the script,
# so a failed read never passes for "not deployed", which would skip a wait.
PROCESSING=$(installation_stack processing) && rc=0 || rc=$?
[[ $rc -ne 1 ]] || die "the rebuild runner is not deployed; deploy $CONFIG (rebuild.enabled) first"
[[ $rc -eq 0 ]] || die "cannot use the processing stack (above); nothing was changed"
STORAGE=$(installation_stack storage) || die "cannot use the storage stack; nothing was changed"
output() { # output processing|storage KEY: the value; fails when that stack has no such output
  local value
  if [[ $1 == storage ]]; then value=$(stack_output "$STORAGE" "$2"); else value=$(stack_output "$PROCESSING" "$2"); fi
  [[ -n "$value" ]] && printf '%s\n' "$value"
}
FUNCTION=$(output processing RebuildFunctionName) ||
  die "the rebuild runner is not deployed; deploy $CONFIG (rebuild.enabled) first"
# A runner of another version would misread this script's requests, or not look for an owner at all.
[[ $(output processing RebuildProtocol) == "$PROTOCOL" ]] ||
  die "the deployed rebuild runner is of another version than this script; deploy $CONFIG from this checkout first"
WORKER=$(output processing WorkerFunctionName) || die "cannot read WorkerFunctionName"
# Every stack with this version's runner names these. A name that is missing never means that there
# is nothing to wait for: the function may be there, and writing.
REMERGE=$(output processing RemergeFunctionName) || die "the processing stack does not name its re-merge pass; deploy $CONFIG first"
TODOSWEEP=$(output processing TodoSweepFunctionName) || die "the processing stack does not name its to-do sweep; deploy $CONFIG first"
PROJECTIONSWEEP=$(output processing ProjectionSweepFunctionName) || die "the processing stack does not name its projection sweep; deploy $CONFIG first"
TARGET=$(output processing RebuildTargetTable) || die "cannot read RebuildTargetTable"
# The runner checks every invocation against its deployed shard count; invoking another number
# would leave shards waiting for ever, so the two must agree before anything starts.
RUNNER_SHARDS=$(output processing RebuildShards) || die "cannot read RebuildShards"
[[ "$RUNNER_SHARDS" == "$SHARDS" ]] ||
  die "the deployed runner has $RUNNER_SHARDS shards but $CONFIG says $SHARDS; deploy $CONFIG first"
OBS_TABLE=$(output storage ObservationsTableName) || die "cannot read ObservationsTableName"
BUCKET=$(output storage EvidenceBucketName) || die "cannot read EvidenceBucketName"
MODE=$(output processing RebuildMode) || MODE=repair
[[ "$MODE" == $(jq -r '.rebuild.mode // "repair"' "$CONFIG") ]] ||
  die "the deployed runner is in $MODE mode but $CONFIG says $(jq -r '.rebuild.mode // "repair"' "$CONFIG"); deploy $CONFIG first"
if [[ "$MODE" == restore ]]; then
  # A restore keeps its checkpoint in the fresh control copy, which is not live in its first stage.
  CONTROL=$(output processing RestoreControlTable) || die "cannot read RestoreControlTable"
  STAGE=$(output processing RestoreStage) || die "cannot read RestoreStage"
  [[ "$STAGE" == $(jq -r '.rebuild.restore.stage' "$CONFIG") ]] ||
    die "the deployed runner is in the $STAGE stage but $CONFIG names another; deploy $CONFIG first"
else
  CONTROL=$(output storage ControlTableName) || die "cannot read ControlTableName"
  LIVE=$(output storage InventoryTableName) || die "cannot read InventoryTableName"
fi
[[ $(output processing Paused) == true ]] || die "the deployed pipeline is not paused (processing.paused)"
TMP=$(mktemp -d) || { echo "rebuild: cannot create a temporary directory" >&2; exit 1; }
WORK=""
trap 'rm -rf "$TMP" ${WORK:+"$WORK"}' EXIT

echo "rebuild: $PREFIX-$ENVIRONMENT, $MODE run $RUN_ID, into $TARGET"

# epoch TIME LABEL: a time AWS gave, as seconds: ISO 8601, or epoch seconds with
# cli_timestamp_format=none. An empty one is refused: `date` reads it as last midnight.
epoch() {
  local t=$1
  [[ "$t" =~ ^[0-9]+(\.[0-9]+)?$ ]] && t="@${t%%.*}"
  [[ "$t" =~ ^(@[0-9]+|[0-9]{4}-[0-9]{2}-[0-9]{2}T.+)$ ]] && date -u -d "$t" +%s 2>/dev/null ||
    die "cannot read when $2 ($1)"
}

# ---- 1. Quiesced: no worker can start, and none started before the pause is still running.
mapping=$(aws lambda list-event-source-mappings --region "$REGION" --function-name "$WORKER" \
  --query 'EventSourceMappings[0].[State, LastModified]' --output text) || die "cannot read the worker's stream mapping"
read -r state modified <<<"$mapping"
[[ "$state" == Disabled ]] || die "the worker's stream mapping is $state, not Disabled; deploy with processing.paused"
reserved=$(aws lambda get-function-concurrency --region "$REGION" --function-name "$WORKER" \
  --query ReservedConcurrentExecutions --output text) || die "cannot read the worker's concurrency"
[[ "$reserved" == 0 ]] || die "the worker's reserved concurrency is $reserved, not 0; deploy with processing.paused"
since=$(epoch "$modified" "the mapping was disabled") || exit 2
wait_for=$((since + QUIESCE_SECONDS - $(date -u +%s)))
if [[ $wait_for -gt 0 ]]; then
  echo "rebuild: waiting $(((wait_for + 59) / 60)) minutes, until 15 minutes after the pause, for running workers to finish"
  sleep "$wait_for" || die "the wait was cut short; run this again"
fi
busy=$(aws cloudwatch get-metric-statistics --region "$REGION" --namespace AWS/Lambda \
  --metric-name ConcurrentExecutions --dimensions "Name=FunctionName,Value=$WORKER" \
  --start-time "$(date -u -d "-$IDLE_SECONDS seconds" +%Y-%m-%dT%H:%M:%SZ)" --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 60 --statistics Maximum --query 'max(Datapoints[].Maximum) || `0`' --output text) ||
  die "cannot read the worker's concurrency metric"
[[ "${busy%.*}" == 0 ]] || die "a worker ran in the last $((IDLE_SECONDS / 60)) minutes; the pipeline is not quiet"
# The re-merge pass, the to-do sweep and the projection sweep write the live tables too, and each
# runs for up to 15 minutes. Paused, each has reserved concurrency zero, so no run can start; a run that started
# before has ended 15 minutes after that change. Its CloudFormation resource records when it last
# changed, no earlier than when its concurrency became zero, so the wait counts from there. The
# concurrency metric is only a second look: it arrives late, and a missing datapoint reads as zero.
# long_runner_state FUNCTION LABEL: dies unless its reserved concurrency is 0 and its CloudFormation
# resource is complete; then sets LONG_RUN_STATE to the resource's "STATUS TIMESTAMP".
LONG_RUN_STATE=""
long_runner_state() {
  local fn=$1 label=$2 reserved status
  reserved=$(aws lambda get-function-concurrency --region "$REGION" --function-name "$fn" \
    --query ReservedConcurrentExecutions --output text) || die "cannot read the $label's concurrency"
  [[ "$reserved" == 0 ]] || die "the $label's reserved concurrency is $reserved, not 0; deploy with processing.paused"
  LONG_RUN_STATE=$(aws cloudformation describe-stack-resources --region "$REGION" --stack-name "$(stack_id "$PROCESSING")" \
    --query "StackResources[?PhysicalResourceId=='$fn' && ResourceType=='AWS::Lambda::Function'].[ResourceStatus, Timestamp]" \
    --output text) || die "cannot read when the $label last changed"
  read -r status _ <<<"$LONG_RUN_STATE"
  [[ "$status" == *_COMPLETE ]] || die "the $label's resource is ${status:-not found}, not complete; wait for the deploy to finish"
}
long_runner_quiet() { # long_runner_quiet FUNCTION LABEL
  local fn=$1 label=$2 first since wait_for busy waited=0
  long_runner_state "$fn" "$label"
  first=$LONG_RUN_STATE
  read -r _ since <<<"$first"
  since=$(epoch "$since" "the $label last changed") || exit 2
  wait_for=$((since + LONG_RUN_SECONDS - $(date -u +%s)))
  if [[ $wait_for -gt 0 ]]; then
    echo "rebuild: waiting $(((wait_for + 59) / 60)) minutes, until 16 minutes after the $label was paused, for a run that started before to end"
    sleep "$wait_for" || die "the wait was cut short; run this again"
    # Still paused, and not changed by another deploy or a rollback meanwhile; the metric below
    # could not tell, since it reads a missing datapoint as zero.
    long_runner_state "$fn" "$label"
    [[ "$LONG_RUN_STATE" == "$first" ]] || die "the $label changed during the wait (another deploy?); run this again"
  fi
  busy=$(aws cloudwatch get-metric-statistics --region "$REGION" --namespace AWS/Lambda \
    --metric-name ConcurrentExecutions --dimensions "Name=FunctionName,Value=$fn" \
    --start-time "$(date -u -d "-$IDLE_SECONDS seconds" +%Y-%m-%dT%H:%M:%SZ)" --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --period 60 --statistics Maximum --query 'max(Datapoints[].Maximum) || `0`' --output text) ||
    die "cannot read the $label's concurrency metric"
  [[ "${busy%.*}" == 0 ]] || die "the $label ran in the last $((IDLE_SECONDS / 60)) minutes; the pipeline is not quiet"
}
long_runner_quiet "$REMERGE" "re-merge pass"
long_runner_quiet "$TODOSWEEP" "to-do sweep"
long_runner_quiet "$PROJECTIONSWEEP" "projection sweep"
echo "rebuild: the pipeline is quiesced"

# ---- 1b. Drained (ADR-0017 section 13, step 3), in a repair rebuild. No decision commits while
# the pipeline is paused, and the decision-archive sweep, which is not paused, copies to S3 any
# the stream did not. The runner stops on a decision with no copy, so it starts only once there
# are none. An evidence restore drains in scripts/restore.sh, which owns that choice.
if [[ "$MODE" == repair ]]; then
  decisions_uncopied() { # the decisions still in the D shards of byArchivePending
    local n
    n=$(aws dynamodb scan --region "$REGION" --table-name "$OBS_TABLE" --index-name byArchivePending \
      --select COUNT --filter-expression 'begins_with(archivePending, :s)' \
      --expression-attribute-values '{":s": {"S": "D"}}' --query Count --output text) || return 1
    # The CLI prints one count per page.
    awk '{ n += $1 } END { print n + 0 }' <<<"$n"
  }
  drain_deadline=$((SECONDS + DRAIN_SECONDS))
  while :; do
    uncopied=$(decisions_uncopied) || die "cannot count the decisions not yet copied to S3"
    if [[ "$uncopied" == 0 ]]; then echo "rebuild: every decision is in S3"; break; fi
    ((SECONDS < drain_deadline)) ||
      die "$uncopied decisions are still not copied to S3 after $((DRAIN_SECONDS / 60)) minutes; see the decision-archive sweep's log group $(log_group decisionarchive) and the processing-archive-mismatches alarm (a copy that differs never leaves its shard), then run this again"
    echo "rebuild: waiting for the decision-archive sweep: $uncopied decisions not yet copied to S3"
    sleep "$DRAIN_POLL_SECONDS"
  done
fi

# ---- 2. A fresh target, unless this run is being resumed.
STATE=${STATE:-${MUSTER_REBUILD_STATE:-$HOME/.muster-rebuild}/$PREFIX-$ENVIRONMENT-$RUN_ID}
RECEIPT="$STATE/claim.json"
target_id() { aws dynamodb describe-table --region "$REGION" --table-name "$TARGET" --query Table.TableId --output text; }
TARGET_ID=$(target_id) && [[ "$TARGET_ID" =~ ^[A-Za-z0-9-]{8,64}$ ]] || die "cannot read $TARGET's table id"
# What the receipt is for. It never fits another run, installation or table, nor a table made again
# under the same name, which has another id.
BOUND=$(jq -cn --arg account "$ACCOUNT" --arg region "$REGION" --arg storage "$(stack_id "$STORAGE")" \
  --arg processing "$(stack_id "$PROCESSING")" --arg mode "$MODE" --arg runId "$RUN_ID" --arg control "$CONTROL" \
  --arg target "$TARGET" --arg targetTableId "$TARGET_ID" '$ARGS.named') || die "cannot describe this run"
# receipt: read it into CLAIM, the part the runner is sent; refuse one that is not this run's.
CLAIM=""
receipt() {
  local held
  held=$(jq -ce 'select((.token | type) == "string" and (.token | test("\\A[a-f0-9]{64}\\z")))' "$RECEIPT" 2>/dev/null) ||
    die "cannot read run $RUN_ID's receipt in $RECEIPT"
  [[ $(jq -r .targetTableId <<<"$held") == "$TARGET_ID" ]] ||
    die "$TARGET is not the table run $RUN_ID claimed: it was deleted and made again since. Start a new run, with another --run-id"
  jq -e --argjson want "$BOUND" 'del(.token) == $want' <<<"$held" >/dev/null ||
    die "$RECEIPT is not for this run: it names another account, region, stack, mode or table"
  CLAIM=$(jq -c '{token, targetTableId}' <<<"$held")
}
# When the runner's function last changed, as CloudFormation has it: "STATUS TIMESTAMP".
runner_changed() {
  aws cloudformation describe-stack-resources --region "$REGION" --stack-name "$(stack_id "$PROCESSING")" \
    --query "StackResources[?PhysicalResourceId=='$FUNCTION' && ResourceType=='AWS::Lambda::Function'].[ResourceStatus, Timestamp]" \
    --output text
}
run_key=$(jq -cn --arg p "REBUILD#$RUN_ID" '{pk: {S: $p}, sk: {S: "RUN"}}')
# The run's record, as one object; {} when there is none, for which the CLI prints nothing at all.
checkpoint() {
  local raw
  raw=$(aws dynamodb get-item --region "$REGION" --table-name "$CONTROL" --consistent-read \
    --key "$run_key" --output json) || return 1
  [[ -n "$raw" ]] || raw='{}'
  one '.Item == null or (.Item | type) == "object"' <<<"$raw"
}
existing=$(checkpoint) || die "cannot read the run checkpoint"
if one '.Item != null' <<<"$existing" >/dev/null; then
  ACTION=continue
  [[ $RUN_ID_GIVEN -eq 1 ]] || die "another start took the run id $RUN_ID; run this again"
  [[ $(jq -r '.Item.version.N // empty' <<<"$existing") == 2 ]] ||
    die "run $RUN_ID was started by another version of Muster, which this one cannot go on with. Finish it, or give it up, from the checkout that started it (docs/operations/deployment.md, \"Rebuilding the inventory\")"
  [[ -f "$RECEIPT" ]] ||
    die "run $RUN_ID exists, but its receipt is not in $STATE. Only the caller that started a run can go on with it: use the same machine and user (or --state), or start a new run into a fresh table"
  receipt
  [[ $(jq -r '.Item.token.S // empty' <<<"$existing") == "$(jq -r .token <<<"$CLAIM")" ]] ||
    die "run $RUN_ID was started by another caller; use another --run-id"
  started=$(jq -r '.Item.shards.N // empty' <<<"$existing")
  [[ "$started" == "$SHARDS" ]] ||
    die "run $RUN_ID was started with ${started:-an unknown number of} shards, not $SHARDS; deploy with rebuild.shards $started to resume it"
  echo "rebuild: resuming run $RUN_ID at phase $(jq -r '.Item.phase.S' <<<"$existing")"
elif [[ "$MODE" == restore ]]; then
  # scripts/restore.sh made the estimate, and the control copy, before this.
  ACTION=start
  count=$(aws dynamodb scan --region "$REGION" --table-name "$TARGET" --select COUNT --limit 1 \
    --query Count --output text) || die "cannot read $TARGET"
  [[ "$count" == 0 ]] || die "$TARGET is not empty; a new restore needs a fresh inventory generation"
else
  ACTION=start
  # An invocation of the runner as it was before its last deploy does not look for an owner, if it
  # was of an earlier version, and could still write here. It ends within 15 minutes of the deploy.
  changed=$(runner_changed) && read -r status since <<<"$changed" && [[ "$status" == *_COMPLETE ]] ||
    die "cannot read when the rebuild runner last changed, or a deploy is under way"
  since=$(epoch "$since" "the rebuild runner last changed") || exit 2
  wait_for=$((since + LONG_RUN_SECONDS - $(date -u +%s)))
  if [[ $wait_for -gt 0 ]]; then
    echo "rebuild: waiting $(((wait_for + 59) / 60)) minutes, until 16 minutes after the runner was deployed, for anything an earlier one still ran to end"
    sleep "$wait_for" || die "the wait was cut short; run this again"
    [[ $(runner_changed) == "$changed" ]] || die "the rebuild runner changed during the wait (another deploy?); run this again"
    [[ $(target_id) == "$TARGET_ID" ]] || die "$TARGET was deleted and made again during the wait; run this again"
  fi
  count=$(aws dynamodb scan --region "$REGION" --table-name "$TARGET" --select COUNT --limit 1 \
    --query Count --output text) || die "cannot read $TARGET"
  [[ "$count" == 0 ]] ||
    die "$TARGET is not empty; a new run needs a fresh table (deploy another rebuild.targetGeneration)"

  # ---- 3. The estimate. Decisions live in S3 for ever and expire from DynamoDB, so count them
  # from the bucket: CloudWatch's daily object count for the whole bucket is an upper bound
  # (raw and occurrence archives are counted too). A new bucket has no metric yet; it is small,
  # so the decision archives are listed and counted instead.
  objects=$(aws cloudwatch get-metric-statistics --region "$REGION" --namespace AWS/S3 \
    --metric-name NumberOfObjects --dimensions "Name=BucketName,Value=$BUCKET" "Name=StorageType,Value=AllStorageTypes" \
    --start-time "$(date -u -d '-3 days' +%Y-%m-%dT%H:%M:%SZ)" --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --period 86400 --statistics Maximum --query 'max(Datapoints[].Maximum) || `-1`' --output text) ||
    die "cannot read the evidence bucket's object count"
  objects=${objects%.*}
  if [[ "$objects" == -1 ]]; then
    objects=$(aws s3api list-objects-v2 --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --prefix decisions/auto/ \
      --query 'length(Contents || `[]`)' --output text) || die "cannot count the decision archives"
    # The CLI applies the query to each page of 1,000 keys and prints one count per page.
    objects=$(awk '{ n += $1 } END { print n + 0 }' <<<"$objects")
  fi
  items=$(aws dynamodb describe-table --region "$REGION" --table-name "$OBS_TABLE" \
    --query Table.ItemCount --output text) || die "cannot read $OBS_TABLE"
  [[ "$objects" =~ ^[0-9]+$ && "$items" =~ ^[0-9]+$ ]] || die "cannot read the counts ($objects, $items)"
  [[ $items -gt $objects ]] && objects=$items
  items=$objects
  estimate=$(awk -v n="$items" -v p="$DOLLARS_PER_MILLION" 'BEGIN { printf "%.2f", n * p / 1000000 }')
  echo "rebuild: estimated cost \$$estimate (at most $items decisions, \$$DOLLARS_PER_MILLION per million)"
  if awk -v e="$estimate" -v l="$LIMIT" 'BEGIN { exit !(e > l) }' && [[ $CONFIRM -ne 1 ]]; then
    die "the estimate is above rebuild.confirmAboveUsd (\$$LIMIT); re-run with --confirm to proceed"
  fi
fi

# ---- 4. The receipt, whole and on disk before the run exists: whatever then becomes of the first
# answer, this caller can prove the run is its own. An earlier attempt's is used again.
if [[ "$ACTION" == start ]]; then
  mkdir -p "$STATE" || die "cannot make $STATE"
fi
STATE=$(cd "$STATE" 2>/dev/null && pwd -P) || die "cannot use the folder $STATE"
[[ -O "$STATE" && -z $(find "$STATE" -maxdepth 0 -perm /022) ]] ||
  die "$STATE must be yours, and writable by no one else"
RECEIPT="$STATE/claim.json"
if [[ "$ACTION" == start ]]; then
  if [[ -e "$RECEIPT" ]]; then
    [[ $RUN_ID_GIVEN -eq 1 ]] || die "another start took the run id $RUN_ID; run this again"
  else
    token=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
    [[ "$token" =~ ^[a-f0-9]{64}$ ]] || die "cannot make a token"
    jq -c --arg t "$token" '{token: $t} + .' <<<"$BOUND" > "$STATE/claim.$$.json" &&
      sync "$STATE/claim.$$.json" || die "cannot write in $STATE"
    # A link never replaces a receipt that another start saved meanwhile. That start has the run:
    # with its receipt, this one would drive the same run beside it.
    ln "$STATE/claim.$$.json" "$RECEIPT" 2>/dev/null && rc=0 || rc=$?
    rm -f "$STATE/claim.$$.json"
    [[ $rc -eq 0 ]] || die "another start of run $RUN_ID saved its receipt first; leave the run to it, or run this again once it has ended"
    sync "$STATE" || die "cannot write in $STATE"
  fi
  receipt
fi

# ---- 5. Start the run, then invoke every shard, round after round, until it is done or stopped.
# runner_reserved: the runner's reserved concurrency, as AWS has it now.
runner_reserved() {
  aws lambda get-function-concurrency --region "$REGION" --function-name "$FUNCTION" \
    --query ReservedConcurrentExecutions --output text
}
set_runner() { # set_runner NUMBER: set it, and read it back
  aws lambda put-function-concurrency --region "$REGION" --function-name "$FUNCTION" \
    --reserved-concurrent-executions "$1" >/dev/null && [[ $(runner_reserved) == "$1" ]]
}
# invoke SHARD ACTION: one synchronous invocation; its answer lands in $TMP/out.SHARD.json.
invoke() {
  local payload meta
  payload=$(jq -cn --arg a "$2" --arg r "$RUN_ID" --argjson s "$1" --argjson c "$CLAIM" \
    '{action: $a, runId: $r, shard: $s, claim: $c}')
  meta=$(aws lambda invoke --region "$REGION" --function-name "$FUNCTION" --cli-read-timeout 960 \
    --cli-binary-format raw-in-base64-out --payload "$payload" "$TMP/out.$1.json" --output json 2>"$TMP/err.$1") || return 1
  one '.FunctionError == null' <<<"$meta" >/dev/null && one true < "$TMP/out.$1.json" >/dev/null
}
failure() { (jq -r '.errorMessage // empty' "$TMP/out.$1.json" 2>/dev/null; head -c 300 "$TMP/err.$1" 2>/dev/null) | head -3; }
# ---- 6. The proof. Anything the runner still did after it was asked would make it worthless, so the
# runner is stopped first: at reserved concurrency zero no invocation starts, and one that started
# before ends within its 15 minutes. It stays stopped; the switch's deploy removes it, and a new
# run's start sets it going again.
same_runner() { # the stack and runner are still the ones this script read at the start
  local now
  now=$(installation_stack processing) && [[ $(stack_id "$now") == "$(stack_id "$PROCESSING")" &&
    $(stack_output "$now" RebuildFunctionName) == "$FUNCTION" && $(stack_output "$now" RebuildTargetTable) == "$TARGET" ]]
}
cannot_prove() {
  echo "rebuild: $*" >&2
  echo "rebuild: the run is done, but its table is NOT PROVEN: do not switch to it. Re-run with --run-id $RUN_ID to try the proof again" >&2
  exit 1
}
prove() {
  local runner new held rc said tables=()
  same_runner || cannot_prove "the rebuild runner changed, or cannot be read"
  runner=$(runner_changed) && [[ "$runner" == *_COMPLETE[[:space:]]* ]] ||
    cannot_prove "cannot read when the rebuild runner last changed, or a deploy is under way"
  # The whole wait, every time: that the runner is stopped now does not say that nobody set it going
  # since an earlier attempt stopped it.
  set_runner 0 || cannot_prove "cannot stop the runner (its reserved concurrency must be 0)"
  echo "rebuild: the runner is stopped; waiting $((LONG_RUN_SECONDS / 60)) minutes for anything still running to end, before the proof"
  sleep "$LONG_RUN_SECONDS" || cannot_prove "the wait was cut short"
  same_runner && [[ $(runner_changed) == "$runner" && $(runner_reserved) == 0 ]] ||
    cannot_prove "the rebuild runner changed during the wait"
  if [[ "$MODE" == restore ]]; then tables=(--rebuilt-only "$TARGET" --restore); else tables=("$LIVE" "$TARGET"); fi
  rm -f "$STATE/compare.json"
  WORK=$(mktemp -d "$STATE/work.XXXXXX") && new="$WORK/compare.json" || cannot_prove "cannot write in $STATE"
  compare_cli "$REGION" "${tables[@]}" --control "$CONTROL" --run-id "$RUN_ID" --claim "$RECEIPT" --work "$WORK" \
    > "$new" 2> "$STATE/compare.err" && rc=0 || rc=$?
  # One whole answer, about this run and table, that says the same as the exit code; only then is
  # it put where a person looks for it.
  held=$(one '(.equal | type) == "boolean" and .run.runId == $run and .run.rebuilt == $target and .run.targetTableId == $id' \
    --arg run "$RUN_ID" --arg target "$TARGET" --arg id "$TARGET_ID" < "$new") || held=""
  if [[ $rc -le 1 && -n "$held" && $(jq -r .equal <<<"$held") == "$([[ $rc -eq 0 ]] && echo true || echo false)" ]]; then
    mv "$new" "$STATE/compare.json" || cannot_prove "cannot write in $STATE"
    [[ -s "$STATE/compare.err" ]] || rm -f "$STATE/compare.err"
  else
    said=$(head -c 300 "$new" | grep -m1 '^compare: ')
    # Whatever it did say is kept, privately, before its folder goes.
    if ! cat "$new" >> "$STATE/compare.err"; then
      said+=" (all it said: $WORK and $STATE/compare.err)"
      WORK="" # not copied whole, so its folder stays
    elif [[ -s "$STATE/compare.err" ]]; then said+=" (all it said: $STATE/compare.err)"; else rm -f "$STATE/compare.err"; fi
    cannot_prove "the comparison did not finish${said:+: $said}"
  fi
  if [[ $rc -eq 1 ]]; then
    jq -r '((.problems // []) + (.differences // []))[:10][] | "rebuild:   \(.)"' "$STATE/compare.json" >&2
    cannot_prove "$TARGET is not what this run should have left (all of it: $STATE/compare.json)"
  fi
  if [[ "$MODE" == restore ]]; then
    echo "rebuild: proven: $TARGET is run $RUN_ID's own, with every asset it made and every search entry their records give"
  else
    echo "rebuild: proven: $TARGET is run $RUN_ID's own, with every asset it made and every search entry their records give, and equals $LIVE"
  fi
  exit 0
}
# finish FILE: report a stopped or finished run and exit; return if it goes on.
finish() {
  if jq -e '.stopped' "$1" >/dev/null; then
    echo "rebuild: STOPPED in phase $(jq -r .stopped.phase "$1"): $(jq -r .stopped.reason "$1")" >&2
    jq -r '.reports[] | "rebuild: report \(.kind): \(.detail)"' "$1"
    exit 1
  fi
  if jq -e '.awaiting' "$1" >/dev/null; then
    jq -r '.reports[] | "rebuild: report \(.kind): \(.detail)"' "$1"
    echo "rebuild: this stage is finished at phase $(jq -r .phase "$1"); deploy the restore's $(jq -r .awaiting "$1") stage to go on"
    exit 3
  fi
  if jq -e '.done' "$1" >/dev/null; then
    jq -r '.reports[] | "rebuild: report \(.kind): \(.detail)"' "$1"
    n=$(jq -r .reportCount "$1")
    [[ "$n" -gt 0 ]] && echo "rebuild: $n report(s) need a look; they did not stop the run"
    echo "rebuild: done. $TARGET holds the rebuilt inventory, not proven yet."
    prove
    exit 1 # never back to the loop: prove ends the script itself
  fi
}

# A finished run is proven from its record: its runner may be stopped already, and cannot answer.
if [[ "$ACTION" == continue ]] && jq -e '.Item | .phase.S == "done" and (has("stopped") | not)' <<<"$existing" >/dev/null; then
  jq -r '.Item.reports.L // [] | .[].M | "rebuild: report \(.kind.S): \(.detail.S)"' <<<"$existing"
  echo "rebuild: done before. $TARGET holds the rebuilt inventory."
  prove
fi
reserved=$(runner_reserved) || die "cannot read the runner's concurrency"
if [[ "$reserved" == 0 ]]; then
  # An earlier run's proof leaves the runner stopped, and a deploy of a new target does not change
  # its concurrency back. A run under way was stopped by a person, for a reason of theirs.
  [[ "$ACTION" == start ]] ||
    die "the runner is stopped (reserved concurrency 0) with run $RUN_ID under way; find out who stopped it, and set it to $SHARDS to go on"
  echo "rebuild: the runner was stopped after an earlier run; setting its reserved concurrency to $SHARDS"
  set_runner "$SHARDS" || die "cannot set the runner's reserved concurrency to $SHARDS"
fi

failures=0
while [[ "$ACTION" == start ]]; do
  if invoke 0 start; then
    ACTION=continue
    finish "$TMP/out.0.json"
    break
  fi
  failures=$((failures + 1))
  echo "rebuild: starting failed ($failures in a row): $(failure 0)" >&2
  [[ $failures -lt $MAX_FAILURES ]] || { echo "rebuild: giving up; re-run with --run-id $RUN_ID to resume" >&2; exit 1; }
  sleep $((failures * 15))
  # A failed start may still have written the checkpoint. It is this run's only with its token.
  holder=$(checkpoint 2>/dev/null) || continue
  holder=$(jq -r '.Item | objects | .token.S // "none"' <<<"$holder")
  [[ -n "$holder" ]] || continue
  [[ "$holder" == "$(jq -r .token <<<"$CLAIM")" ]] ||
    { echo "rebuild: another caller started run $RUN_ID; use another --run-id" >&2; exit 1; }
  ACTION=continue
done

declare -a fails
for ((i = 0; i < SHARDS; i++)); do fails[i]=0; done
echo "rebuild: $SHARDS shard(s)"
while :; do
  running=0
  for ((i = 0; i < SHARDS; i++)); do
    rm -f "$TMP/out.$i.json" "$TMP/err.$i" "$TMP/rc.$i"
    (invoke "$i" continue; echo $? > "$TMP/rc.$i") &
    running=$((running + 1))
    if [[ $running -ge $PARALLEL ]]; then
      wait -n
      running=$((running - 1))
    fi
  done
  wait
  answer=""
  worst=0
  for ((i = 0; i < SHARDS; i++)); do
    if [[ "$(cat "$TMP/rc.$i" 2>/dev/null)" == 0 ]]; then
      fails[i]=0
      answer="$TMP/out.$i.json"
      finish "$answer"
    else
      fails[i]=$((fails[i] + 1))
      [[ ${fails[i]} -gt $worst ]] && worst=${fails[i]}
      echo "rebuild: shard $i failed ($((fails[i])) in a row): $(failure "$i")" >&2
    fi
  done
  [[ $worst -lt $MAX_FAILURES ]] || { echo "rebuild: giving up; re-run with --run-id $RUN_ID to resume" >&2; exit 1; }
  if [[ -n "$answer" ]]; then
    waiting=$(cat "$TMP"/out.*.json 2>/dev/null | jq -s '[.[] | select(.shardFinished == true)] | length')
    echo "rebuild: phase $(jq -r .phase "$answer"), $waiting of $SHARDS shards finished their part, counts $(jq -c .counts "$answer")"
  fi
  [[ $worst -gt 0 ]] && sleep $((worst * 15))
done
