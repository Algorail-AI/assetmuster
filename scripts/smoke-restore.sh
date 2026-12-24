#!/usr/bin/env bash
# Smoke test the evidence restore's whole cycle in a deployed environment (ADR-0018), and measure
# its rate per shard:
#
#   1. scripts/restore.sh up to the end of its inventory stage: freeze, fresh generations of all
#      three tables, the control copy from a point-in-time recovery, the evidence pass, and the
#      inventory phases. Ingestion stays paused throughout (--hold-ingestion), so nothing lands
#      in tables this test throws away;
#   2. compare the restored observations and inventory tables with the live ones;
#   3. deploy the original configuration again, and check the fresh tables, the scratch table and
#      the runner are gone and the pipeline is running. The switch is never made.
#
# NETWORK: yes, and it DEPLOYS: CloudFormation, Lambda, IAM, DynamoDB, S3, CloudWatch, STS, with
# the AWS credentials in your environment. Takes one to two hours: two 15-minute quiesce waits,
# the point-in-time recovery, and five deploys.
#
#   make smoke-restore                              # infrastructure/config/dev.json
#   scripts/smoke-restore.sh path/to/config.json    # another deployment configuration
#
# Safety:
#   - dev or test only, unless SMOKE_CONFIRM names the environment; removalPolicy destroy only, so
#     the fresh tables are deleted afterwards.
#   - Refuses unless the configuration has processing.enabled, is not paused, and has no rebuild
#     enabled. It never edits your configuration file.
#   - The live tables are never written: the restore fills fresh generations. The original
#     configuration is deployed again on success, failure and Ctrl-C, after any interrupted deploy
#     finishes; further Ctrl-C is ignored while that runs.
#   - Afterwards the worker and the archiver read the live observations stream again from its
#     oldest record (up to 24 hours), which they handle as repeats.
#
# Exit codes: 0 every check passed and the original configuration is back, 1 a check or the
# clean-up failed, 2 usage, setup, or a safety refusal (nothing was changed).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS=0
FAIL=0
STARTED=0 # 1 once restore.sh may have deployed
TMP=""

die() {
  echo "smoke-restore: $*" >&2
  exit 2
}
case "${1:-}" in -h | --help)
  sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'
  exit 0
  ;;
esac
check() { # check NAME ok|failed [DETAIL]
  if [[ $2 == ok ]]; then
    PASS=$((PASS + 1))
    printf 'ok   %-62s\n' "$1"
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL %-62s %s\n' "$1" "${3:-}"
  fi
}

CONFIG=$(realpath "${1:-${MUSTER_CONFIG:-$ROOT/infrastructure/config/dev.json}}" 2>/dev/null) || die "no deployment configuration"
for tool in aws jq pnpm; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG"
CONFIG_SUM=$(cksum < "$CONFIG")
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG has no account"
if [[ "$ENVIRONMENT" != dev && "$ENVIRONMENT" != test && "${SMOKE_CONFIRM:-}" != "$ENVIRONMENT" ]]; then
  die "refusing to restore-test '$ENVIRONMENT'; set SMOKE_CONFIRM=$ENVIRONMENT if you mean it"
fi
[[ $(jq -r .removalPolicy "$CONFIG") == destroy ]] || die "$CONFIG keeps tables (removalPolicy retain); the fresh tables would stay behind"
# INV-DEP1: a checked configuration (anything but environment dev or test with removalPolicy
# destroy) runs only from the fresh copy of a commit on main that scripts/deploy.sh prepares, for
# the repository this configuration names (one derived from it, as smoke-restore.sh makes,
# included).
if ! jq -e '(.environment == "dev" or .environment == "test") and .removalPolicy == "destroy"' "$CONFIG" >/dev/null &&
  [[ "${MUSTER_DEPLOY_ROOT:-}" != "$(cd "$ROOT" && pwd -P)" || -z "${MUSTER_DEPLOY_REPOSITORY:-}" ||
    "$(jq -r 'if (.deployRepository | type) == "string" then .deployRepository else "" end' "$CONFIG")" != "$MUSTER_DEPLOY_REPOSITORY" ]]; then
  die "$CONFIG is a checked configuration (INV-DEP1): run this as scripts/deploy.sh $CONFIG run $(basename "${BASH_SOURCE[0]}") ..."
fi
[[ $(jq -r '.processing.enabled // false' "$CONFIG") == true ]] || die "$CONFIG does not have processing.enabled; there is nothing to restore"
[[ $(jq -r '.processing.paused // false' "$CONFIG") != true ]] || die "$CONFIG already pauses processing; deploy it unpaused first"
[[ $(jq -r '.rebuild.enabled // false' "$CONFIG") != true ]] || die "$CONFIG already enables a rebuild; finish or remove it first"
# Every AWS call here, the comparisons' included, follows the deployment's endpoint policy.
[[ $(jq -r '.fipsEndpoints // false' "$CONFIG") == true ]] && export AWS_USE_FIPS_ENDPOINT=true
CALLER=$(aws sts get-caller-identity --region "$REGION" --query Account --output text) || die "no AWS credentials"
[[ "$CALLER" == "$ACCOUNT" ]] || die "your credentials are for account $CALLER, but $CONFIG is for $ACCOUNT"

named() { [[ $2 == 1 ]] && echo "$PREFIX-$ENVIRONMENT-$1" || echo "$PREFIX-$ENVIRONMENT-$1-g$2"; }
gen() { jq -r --arg t "$1" '.[$t].tableGeneration // 1' "$CONFIG"; }
fresh() { jq -r --arg t "$1" '[.[$t].tableGeneration // 1, (.[$t].retainedGenerations // [])[]] | max + 1' "$CONFIG"; }
LIVE_OBS=$(named observations "$(gen observations)"); NEW_OBS=$(named observations "$(fresh observations)")
LIVE_CTL=$(named control "$(gen control)"); NEW_CTL=$(named control "$(fresh control)")
LIVE_INV="$PREFIX-$ENVIRONMENT-inventory-g$(gen inventory)"; NEW_INV="$PREFIX-$ENVIRONMENT-inventory-g$(fresh inventory)"
RUN_ID="smoke-restore-$(date -u +%Y%m%d%H%M%S)"
SCRATCH="$PREFIX-$ENVIRONMENT-control-pitr-$RUN_ID"
TMP=$(mktemp -d) || { echo "smoke-restore: cannot create a temporary directory" >&2; exit 1; }
# The configuration as checked above, kept for the rest of the run: editing the file meanwhile
# changes nothing here, the final deploy of it included.
CONFIG_FILE=$CONFIG
if ! cp "$CONFIG" "$TMP/config.json" || [[ $(cksum < "$TMP/config.json") != "$CONFIG_SUM" ]]; then
  rm -rf "$TMP"; die "$CONFIG_FILE changed while it was being checked; run again"
fi
CONFIG="$TMP/config.json"
export MUSTER_RESTORE_STATE="$TMP/state"
# Four shards: enough to prove the parallel runner, light on a small deployment.
jq '.rebuild = ((.rebuild // {}) + {shards: (.rebuild.shards // 4)})' "$CONFIG" > "$TMP/base.json" ||
  die "cannot write the test configuration"
SHARDS=$(jq -r .rebuild.shards "$TMP/base.json")

# settle: wait until no stack of the deployment has an operation in progress (an interrupted
# deploy leaves CloudFormation finishing on its own). Up to 30 minutes.
settle() {
  local st s own=''
  # By exact name: another installation's stacks can begin the same way.
  for s in storage ingestion archive processing web evidence-copy; do own+="${own:+ || }StackName=='$PREFIX-$ENVIRONMENT-$s'"; done
  for _ in $(seq 1 180); do
    st=$(aws cloudformation describe-stacks --region "$REGION" \
      --query "Stacks[?$own].StackStatus" --output text 2>/dev/null) || st=UNKNOWN
    [[ "$st" != *_IN_PROGRESS* && "$st" != UNKNOWN ]] && return 0
    sleep 10
  done
  return 1
}
# gone NAME COMMAND...: pass when the read fails with the service's own not-found error, or the
# table is already being deleted; any other failure (denied, throttled) proves nothing.
gone() {
  local name=$1 out
  shift
  if out=$("$@" 2>&1); then
    [[ "$out" == DELETING ]] && check "$name" ok || check "$name" failed "it still exists"
  elif grep -qE 'ResourceNotFoundException|NoSuchEntity' <<<"$out"; then
    check "$name" ok
  else
    check "$name" failed "could not tell: ${out:0:160}"
  fi
}
table() { aws dynamodb describe-table --region "$REGION" --table-name "$1" --query Table.TableStatus --output text; }

cleanup() {
  local attempt state reserved worker
  echo "--- clean up: deploy $CONFIG_FILE again"
  for attempt in 1 2 3; do
    settle || echo "smoke-restore: the stacks are still busy after 30 minutes" >&2
    if (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$CONFIG" pnpm -s cdk deploy --all --require-approval never) > "$TMP/deploy.log" 2>&1; then
      check "the original configuration is deployed again" ok
      break
    fi
    if [[ $attempt -eq 3 ]]; then
      check "the original configuration is deployed again" failed "see the cdk output below"
      tail -40 "$TMP/deploy.log"
      echo "smoke-restore: INGESTION AND PROCESSING MAY STILL BE PAUSED. Finish by hand:" >&2
      echo "  scripts/deploy.sh $CONFIG_FILE deploy --all" >&2
      return 1
    fi
    echo "smoke-restore: the clean-up deploy failed (attempt $attempt); retrying once the stacks settle" >&2
  done
  if [[ $(table "$SCRATCH" 2>/dev/null) == ACTIVE ]]; then
    aws dynamodb delete-table --region "$REGION" --table-name "$SCRATCH" >/dev/null 2>&1
  fi
  for t in "$NEW_OBS" "$NEW_CTL" "$NEW_INV" "$SCRATCH"; do gone "the table $t is deleted" table "$t"; done
  gone "the rebuild function is gone" aws lambda get-function --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-rebuild"
  worker="$PREFIX-$ENVIRONMENT-processworker"
  state=$(aws lambda list-event-source-mappings --region "$REGION" --function-name "$worker" \
    --query 'EventSourceMappings[0].State' --output text 2>/dev/null)
  [[ "$state" == Enabled || "$state" == Enabling || "$state" == Creating ]] && check "the worker's stream mapping is enabled again" ok ||
    check "the worker's stream mapping is enabled again" failed "it is ${state:-unknown}"
  reserved=$(aws lambda get-function-concurrency --region "$REGION" --function-name "$worker" \
    --query ReservedConcurrentExecutions --output text 2>/dev/null)
  [[ -n "$reserved" && "$reserved" != 0 && "$reserved" != None ]] && check "the worker may run again (reserved concurrency $reserved)" ok ||
    check "the worker may run again" failed "reserved concurrency ${reserved:-unknown}"
  local env
  env=$(aws lambda get-function-configuration --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-ingest" \
    --query 'Environment.Variables' --output json 2>/dev/null)
  [[ -n "$env" ]] && ! jq -e 'has("MUSTER_MAINTENANCE_INGESTION")' <<<"$env" >/dev/null &&
    check "ingestion is open again" ok || check "ingestion is open again" failed "the ingest function is still paused, or unreadable"
  sweep_state "decisionarchive" "decision-archive" 1 ENABLED "the decision-archive sweep runs again"
  sweep_state "projectionsweep" "projection-sweep" 1 ENABLED "the projection sweep runs again"
  return 0
}

# sweep_state FUNCTION-SUFFIX RULE-SUFFIX RESERVED RULE-STATE CHECK
sweep_state() {
  local reserved rule
  reserved=$(aws lambda get-function-concurrency --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-$1" \
    --query ReservedConcurrentExecutions --output text 2>/dev/null)
  rule=$(aws events describe-rule --region "$REGION" --name "$PREFIX-$ENVIRONMENT-$2" --query State --output text 2>/dev/null)
  [[ "$reserved" == "$3" && "$rule" == "$4" ]] && check "$5 (reserved concurrency $3, schedule $4)" ok ||
    check "$5" failed "reserved concurrency ${reserved:-unknown}, schedule ${rule:-unknown}"
}

on_exit() {
  local status=$?
  trap '' INT TERM
  trap - EXIT
  if [[ $STARTED -eq 1 ]]; then cleanup || status=1; fi
  echo
  echo "smoke-restore: $PASS passed, $FAIL failed"
  [[ $FAIL -eq 0 && $status -eq 0 ]] || status=1
  rm -rf "$TMP"
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

echo "smoke-restore: $PREFIX-$ENVIRONMENT, account $ACCOUNT, $REGION; run $RUN_ID, $SHARDS shards"
echo "--- restore into $NEW_OBS, $NEW_CTL and $NEW_INV (up to the switch)"
STARTED=1
# Each line gets the epoch second it was printed, for the rate.
bash "$ROOT/scripts/restore.sh" "$TMP/base.json" --run-id "$RUN_ID" --yes --hold-ingestion --until inventory --confirm 2>&1 |
  while IFS= read -r line; do printf '%s %s\n' "$(date +%s)" "$line"; done | tee "$TMP/restore.log" | cut -d' ' -f2-
rc=${PIPESTATUS[0]}
if [[ $rc -eq 0 ]]; then
  check "the restore ran to the end of its inventory stage" ok
  # Stopped from the observations-stage deploy until the switch, so no decision copy lands while
  # the runner reads the evidence; restore.sh waited for it before the control copy.
  sweep_state "decisionarchive" "decision-archive" 0 DISABLED "the decision-archive sweep is stopped during the restore"
  grep -q "decision-archive sweep" "$TMP/restore.log" && grep -q "every decision is in S3" "$TMP/restore.log" &&
    check "the restore drained the decision shards, then waited for the stopped decision-archive sweep" ok ||
    check "the restore drained the decision shards, then waited for the stopped decision-archive sweep" failed "see the restore output above"
else
  check "the restore ran to the end of its inventory stage" failed "exit $rc: $(grep -E 'restore:|STOPPED' "$TMP/restore.log" | tail -2 | cut -d' ' -f2- | tr '\n' ' ')"
  exit 1
fi

run=$(aws dynamodb get-item --region "$REGION" --table-name "$NEW_CTL" --consistent-read \
  --key "$(jq -cn --arg p "REBUILD#$RUN_ID" '{pk: {S: $p}, sk: {S: "RUN"}}')" --output json 2>/dev/null)
CUTOFF=$(jq -r '.Item.cutoff.S // empty' <<<"$run")
occurrences=$(jq -r '.Item.counts.M.occurrences.N // 0' <<<"$run")

echo "--- compare the restored tables with the live ones"
pnpm --dir "$ROOT" --filter @muster/backend -s exec tsx src/rebuild/restore-compare-cli.ts "$REGION" "$LIVE_OBS" "$NEW_OBS" "$CUTOFF" > "$TMP/obs.json" 2>&1
if [[ $? -eq 0 ]]; then
  check "the restored observations equal the live ones ($(jq -r '.items.restored' "$TMP/obs.json") items, $(jq -r .expired "$TMP/obs.json") expired)" ok
else
  check "the restored observations equal the live ones" failed "$(jq -c '{differenceCount, differences: .differences[:5]}' "$TMP/obs.json" 2>/dev/null || head -c 300 "$TMP/obs.json")"
fi
# A restore does not carry the change log over (ADR-0018 section 10): --restore counts the live
# history instead of comparing it, and wants one restore entry per asset.
pnpm --dir "$ROOT" --filter @muster/backend -s exec tsx src/rebuild/compare-cli.ts "$REGION" "$LIVE_INV" "$NEW_INV" --restore > "$TMP/inv.json" 2>&1
if [[ $? -eq 0 ]]; then
  check "the restored inventory equals the live one ($(jq -r '.items.new' "$TMP/inv.json") items, $(jq -r '.olderRules' "$TMP/inv.json") merged under older rules, $(jq -r '.history.notCarried' "$TMP/inv.json") history items not carried)" ok
else
  check "the restored inventory equals the live one" failed "$(jq -c '{differenceCount, differences: .differences[:5]}' "$TMP/inv.json" 2>/dev/null || head -c 300 "$TMP/inv.json")"
fi

echo "--- rate"
# Each stage's work runs from the runner's first round ("N shard(s)") to the stage's end.
span() { # span END-PATTERN: seconds from the last "shard(s)" line before END to END
  awk -v e="$1" '/rebuild: [0-9]+ shard\(s\)/ { s = $1 } index($0, e) && s { print $1 - s; exit }' "$TMP/restore.log"
}
evidence=$(span "this stage is finished")
inventory=$(span "rebuild: done.")
if [[ -n "$evidence" && "$evidence" -gt 0 && "$occurrences" -gt 0 ]]; then
  echo "rate: evidence pass $occurrences occurrences in ${evidence}s with $SHARDS shards:" \
    "$(awk -v n="$occurrences" -v t="$evidence" -v s="$SHARDS" 'BEGIN { printf "%.1f", n / t / s }') occurrences a second per shard"
  echo "rate: inventory stage ${inventory:-?}s"
  # The runner's own record of the shards' working time, apart from waits between invocations.
  jq -r --arg n "$occurrences" '.Item.activeMs.M // {} | to_entries[]
    | (.value.M.total.N | tonumber / 1000) as $t | (.value.M.slowest.N | tonumber / 1000) as $s
    | "rate: phase \(.key): shards worked \($t | floor)s in all, the slowest \($s | floor)s"
      + (if .key == "evidence" and $t > 0 then ", \(($n | tonumber) / $t * 10 | floor / 10) occurrences a second per shard while working" else "" end)' <<<"$run"
  # Where the working time went: each phase's requests by kind, slowest in all first, and how many
  # many requests a shard had in flight on average (their summed time over the working time).
  jq -r '(.Item.activeMs.M // {}) as $active | .Item.calls.M // {} | to_entries[]
    | .key as $phase | [.value.M | to_entries[] | {m: .key, n: (.value.M.n.N | tonumber), ms: (.value.M.ms.N | tonumber)}] as $c
    | ($c | map(.ms) | add // 0) as $sum | (($active[$phase].M.total.N // "0") | tonumber) as $t
    | "rate: phase \($phase) requests"
      + (if $t > 0 then ", \($sum / $t * 10 | floor / 10) requests in flight on average" else "" end) + ":",
      ($c | sort_by(-.ms)[] | "rate:   \(.m) \(.n) calls, \(.ms / .n * 10 | floor / 10) ms each, \(.ms / 1000 | floor)s in all")' <<<"$run"
  check "the rate was measured" ok
else
  check "the rate was measured" failed "occurrences ${occurrences:-?}, evidence pass ${evidence:-?}s"
fi
# The trap deploys the original configuration again and checks it.
