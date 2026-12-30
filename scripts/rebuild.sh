#!/usr/bin/env bash
# Run a repair rebuild (ADR-0017 section 13): regenerate every inventory projection, into a fresh
# table, from the recorded decisions and the evidence they were decided from.
#
# NETWORK: yes. Uses Lambda, CloudFormation, CloudWatch, DynamoDB and STS with the AWS credentials
# in your environment. Only these credentials can run a rebuild: nothing in Muster may invoke the
# rebuild function.
#
#   bash scripts/rebuild.sh path/to/config.json [--run-id ID] [--confirm]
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
#   4. Starts the run, then invokes every shard (rebuild.shards, default 32) at once, round after
#      round, until the run is done or stopped (ADR-0018 section 8). Each invocation works for
#      about 12 minutes and checkpoints; the last shard to finish a phase moves the run to the
#      next. A failed invocation is retried in the next round, and the run resumes.
#
# Afterwards, compare the rebuilt table with the live one:
#   pnpm --filter @muster/backend exec tsx src/rebuild/compare-cli.ts <region> <live> <target>
# and switch by deploying with inventory.tableGeneration set to the target generation, the old
# one in inventory.retainedGenerations, rebuild.enabled false and processing.paused false.
# Re-running with the same --run-id resumes a run; a stopped run stays stopped (start a new one
# into a fresh table after fixing the cause).
#
# Both stacks must carry this installation's tags (scripts/installation.sh): two installations can
# give one stack name.
#
# An evidence restore (ADR-0018) runs through scripts/restore.sh, which deploys each stage and
# calls this script once per stage. In restore mode the run's checkpoint is in the fresh control
# copy, restore.sh makes the estimate, and a stage whose phases are finished exits with 3.
#
# Exit codes: 0 the run is done, 1 it stopped for an operator or failed, 2 usage, setup, or a
# safety refusal (nothing was changed), 3 a restore finished this stage's phases and waits for
# the other stage's deploy.
set -uo pipefail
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

die() {
  echo "rebuild: $*" >&2
  exit 2
}
usage() { sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'; }

CONFIG=""
RUN_ID="rebuild-$(date -u +%Y%m%d%H%M%S)"
CONFIRM=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    --run-id) [[ $# -ge 2 ]] || die "--run-id needs a value"; RUN_ID=$2; shift 2 ;;
    --confirm) CONFIRM=1; shift ;;
    -*) die "unknown option $1 (see --help)" ;;
    *) [[ -z "$CONFIG" ]] || die "one configuration file only"; CONFIG=$1; shift ;;
  esac
done
[[ -n "$CONFIG" ]] || die "name the deployment configuration (see --help)"
[[ "$RUN_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "--run-id must be 1-64 letters, digits, . _ or -"
for tool in aws jq; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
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
WORKER=$(output processing WorkerFunctionName) || die "cannot read WorkerFunctionName"
# Not every version of the stack has these: without one there is nothing to wait for.
REMERGE=$(output processing RemergeFunctionName) || REMERGE=""
TODOSWEEP=$(output processing TodoSweepFunctionName) || TODOSWEEP=""
PROJECTIONSWEEP=$(output processing ProjectionSweepFunctionName) || PROJECTIONSWEEP=""
TARGET=$(output processing RebuildTargetTable) || die "cannot read RebuildTargetTable"
# The runner checks every invocation against its deployed shard count; invoking another number
# would leave shards waiting for ever, so the two must agree before anything starts.
DEPLOYED=$(output processing RebuildShards) || die "cannot read RebuildShards"
[[ "$DEPLOYED" == "$SHARDS" ]] ||
  die "the deployed runner has $DEPLOYED shards but $CONFIG says $SHARDS; deploy $CONFIG first"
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
fi
[[ $(output processing Paused) == true ]] || die "the deployed pipeline is not paused (processing.paused)"
TMP=$(mktemp -d) || { echo "rebuild: cannot create a temporary directory" >&2; exit 1; }
trap 'rm -rf "$TMP"' EXIT

echo "rebuild: $PREFIX-$ENVIRONMENT, $MODE run $RUN_ID, into $TARGET"

# ---- 1. Quiesced: no worker can start, and none started before the pause is still running.
mapping=$(aws lambda list-event-source-mappings --region "$REGION" --function-name "$WORKER" \
  --query 'EventSourceMappings[0].[State, LastModified]' --output text) || die "cannot read the worker's stream mapping"
read -r state modified <<<"$mapping"
[[ "$state" == Disabled ]] || die "the worker's stream mapping is $state, not Disabled; deploy with processing.paused"
reserved=$(aws lambda get-function-concurrency --region "$REGION" --function-name "$WORKER" \
  --query ReservedConcurrentExecutions --output text) || die "cannot read the worker's concurrency"
[[ "$reserved" == 0 ]] || die "the worker's reserved concurrency is $reserved, not 0; deploy with processing.paused"
# The CLI prints the time as ISO 8601, or as epoch seconds with cli_timestamp_format=none.
[[ "$modified" =~ ^[0-9.]+$ ]] && modified="@${modified%%.*}"
since=$(date -u -d "$modified" +%s 2>/dev/null) || die "cannot read when the mapping was disabled ($modified)"
wait_for=$((since + QUIESCE_SECONDS - $(date -u +%s)))
if [[ $wait_for -gt 0 ]]; then
  echo "rebuild: waiting $(((wait_for + 59) / 60)) minutes, until 15 minutes after the pause, for running workers to finish"
  sleep "$wait_for"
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
  [[ "$since" =~ ^[0-9.]+$ ]] && since="@${since%%.*}"
  since=$(date -u -d "$since" +%s 2>/dev/null) || die "cannot read when the $label last changed ($first)"
  wait_for=$((since + LONG_RUN_SECONDS - $(date -u +%s)))
  if [[ $wait_for -gt 0 ]]; then
    echo "rebuild: waiting $(((wait_for + 59) / 60)) minutes, until 16 minutes after the $label was paused, for a run that started before to end"
    sleep "$wait_for"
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
if [[ -n "$REMERGE" ]]; then long_runner_quiet "$REMERGE" "re-merge pass"; fi
if [[ -n "$TODOSWEEP" ]]; then long_runner_quiet "$TODOSWEEP" "to-do sweep"; fi
if [[ -n "$PROJECTIONSWEEP" ]]; then long_runner_quiet "$PROJECTIONSWEEP" "projection sweep"; fi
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
run_key=$(jq -cn --arg p "REBUILD#$RUN_ID" '{pk: {S: $p}, sk: {S: "RUN"}}')
existing=$(aws dynamodb get-item --region "$REGION" --table-name "$CONTROL" --consistent-read \
  --key "$run_key" --output json) || die "cannot read the run checkpoint"
if jq -e .Item <<<"$existing" >/dev/null 2>&1; then
  ACTION=continue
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

# ---- 4. Start the run, then invoke every shard, round after round, until it is done or stopped.
# invoke SHARD ACTION: one synchronous invocation; its answer lands in $TMP/out.SHARD.json.
invoke() {
  local payload meta
  payload=$(jq -cn --arg a "$2" --arg r "$RUN_ID" --argjson s "$1" '{action: $a, runId: $r, shard: $s}')
  meta=$(aws lambda invoke --region "$REGION" --function-name "$FUNCTION" --cli-read-timeout 960 \
    --cli-binary-format raw-in-base64-out --payload "$payload" "$TMP/out.$1.json" --output json 2>"$TMP/err.$1") || return 1
  ! jq -e '.FunctionError' <<<"$meta" >/dev/null 2>&1
}
failure() { (jq -r '.errorMessage // empty' "$TMP/out.$1.json" 2>/dev/null; head -c 300 "$TMP/err.$1" 2>/dev/null) | head -3; }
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
    echo "rebuild: done. $TARGET holds the rebuilt inventory; compare it with the live table before switching."
    exit 0
  fi
}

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
  # A failed start may still have written the checkpoint; resuming is always safe.
  aws dynamodb get-item --region "$REGION" --table-name "$CONTROL" --consistent-read --key "$run_key" \
    --output json 2>/dev/null | jq -e .Item >/dev/null 2>&1 && ACTION=continue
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
