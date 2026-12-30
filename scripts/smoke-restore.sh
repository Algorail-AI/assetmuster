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
#   make smoke-restore                                                # infrastructure/config/dev.json
#   scripts/deploy.sh path/to/config.json run smoke-restore.sh        # another configuration
#   scripts/deploy.sh path/to/config.json run smoke-restore.sh --clean-up FOLDER
#                                      # finish a clean-up that could not, from the folder it kept
#
# Safety:
#   - dev or test only, unless SMOKE_CONFIRM names the environment; removalPolicy destroy only, so
#     the fresh tables are deleted afterwards.
#   - Refuses unless the configuration has processing.enabled, is not paused, and has no rebuild
#     enabled. It never edits your configuration file.
#   - The live tables are never written: the restore fills fresh generations. The original
#     configuration is deployed again on success, failure and Ctrl-C, after any interrupted deploy
#     finishes; further Ctrl-C is ignored while that runs.
#   - It cleans up only its own work. When restore.sh refused before its first deploy, nothing is
#     deployed or deleted. Otherwise the original configuration goes back only over what this run's
#     own last deploy left, or part of it, and never over fresh tables that a report or an
#     administrative change has come into since the freeze: no other table has those. The scratch
#     table is deleted only on proof that this run made it (scripts/scratch-table.sh). When clean-up
#     is refused or fails, the run's state and logs are kept, and it says where, and how to finish:
#     --clean-up makes the same checks.
#   - Afterwards the worker and the archiver read the live observations stream again from its
#     oldest record (up to 24 hours), which they handle as repeats.
#
# Exit codes: 0 every check passed and the original configuration is back, 1 a check or the
# clean-up failed, 2 usage, setup, or a safety refusal (nothing was changed).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/installation.sh
source "$ROOT/scripts/installation.sh" || exit 2
# shellcheck source=scripts/scratch-table.sh
source "$ROOT/scripts/scratch-table.sh" || exit 2
PASS=0
FAIL=0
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

CONFIG=""
CLEAN_UP=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --clean-up) [[ $# -ge 2 && -n "$2" ]] || die "--clean-up needs the folder the drill kept"; CLEAN_UP=$2; shift 2 ;;
    -*) die "unknown option $1 (see --help)" ;;
    *) [[ -z "$CONFIG" ]] || die "one configuration file only"; CONFIG=$1; shift ;;
  esac
done
CONFIG=$(realpath "${CONFIG:-${MUSTER_CONFIG:-$ROOT/infrastructure/config/dev.json}}" 2>/dev/null) || die "no deployment configuration"
for tool in aws jq pnpm; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG"
# The file to name in messages: deploy.sh passes a checked copy, and your own file's name.
CONFIG_FILE=$(installation_own_file "$CONFIG")
# One private copy, checked first and then used for the rest of the run: editing the file meanwhile
# changes nothing here, the final deploy of it included. TMP is the folder with the run's state and
# logs: this one, or with --clean-up the one an earlier drill kept.
WORK=$(mktemp -d) && [[ -n $WORK && -d $WORK && $WORK != / ]] || { echo "smoke-restore: cannot create a temporary directory" >&2; exit 1; }
TMP=$WORK
trap 'rm -rf "$WORK"' EXIT
cp "$CONFIG" "$WORK/original.json" || die "cannot read $CONFIG_FILE"
CONFIG="$WORK/original.json"
# These come before this checkout's code runs, the configuration's own reader included.
ENVIRONMENT=$(jq -er .environment "$CONFIG" 2>/dev/null) || die "$CONFIG_FILE is not valid: it has no environment"
if [[ "$ENVIRONMENT" != dev && "$ENVIRONMENT" != test && "${SMOKE_CONFIRM:-}" != "$ENVIRONMENT" ]]; then
  die "refusing to restore-test '$ENVIRONMENT'; set SMOKE_CONFIRM=$ENVIRONMENT if you mean it"
fi
[[ $(jq -r .removalPolicy "$CONFIG") == destroy ]] || die "$CONFIG_FILE keeps tables (removalPolicy retain); the fresh tables would stay behind"
# INV-DEP1: a checked configuration (anything but environment dev or test with removalPolicy
# destroy) runs only from the fresh copy of a commit on main that scripts/deploy.sh prepares, for
# the repository this configuration names (one derived from it, as smoke-restore.sh makes,
# included).
if ! jq -e '(.environment == "dev" or .environment == "test") and .removalPolicy == "destroy"' "$CONFIG" >/dev/null &&
  [[ "${MUSTER_DEPLOY_ROOT:-}" != "$(cd "$ROOT" && pwd -P)" || -z "${MUSTER_DEPLOY_REPOSITORY:-}" ||
    "$(jq -r 'if (.deployRepository | type) == "string" then .deployRepository else "" end' "$CONFIG")" != "$MUSTER_DEPLOY_REPOSITORY" ]]; then
  die "$CONFIG_FILE is a checked configuration (INV-DEP1): run this as scripts/deploy.sh $CONFIG_FILE run $(basename "${BASH_SOURCE[0]}") ..."
fi
installation_config "$CONFIG" "$WORK/config.json" || die "$CONFIG_FILE is not valid: $INSTALLATION_WHY"
CONFIG="$WORK/config.json"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG_FILE has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG_FILE has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG_FILE has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG_FILE has no account"
[[ $(jq -r '.processing.enabled // false' "$CONFIG") == true ]] || die "$CONFIG_FILE does not have processing.enabled; there is nothing to restore"
[[ $(jq -r '.processing.paused // false' "$CONFIG") != true ]] || die "$CONFIG_FILE already pauses processing; deploy it unpaused first"
[[ $(jq -r '.rebuild.enabled // false' "$CONFIG") != true ]] || die "$CONFIG_FILE already enables a rebuild; finish or remove it first"
# Every AWS call here, the comparisons' included, follows the deployment's endpoint policy.
[[ $(jq -r '.fipsEndpoints // false' "$CONFIG") == true ]] && export AWS_USE_FIPS_ENDPOINT=true
CALLER=$(aws sts get-caller-identity --region "$REGION" --query Account --output text) || die "no AWS credentials"
[[ "$CALLER" == "$ACCOUNT" ]] || die "your credentials are for account $CALLER, but $CONFIG_FILE is for $ACCOUNT"

gen() { jq -r --arg t "$1" '.[$t].tableGeneration // 1' "$CONFIG"; }
LIVE_OBS=$(installation_table observations "$(gen observations)")
LIVE_INV=$(installation_table inventory "$(gen inventory)")
LIVE_CTL=$(installation_table control "$(gen control)")
if [[ -n "$CLEAN_UP" ]]; then
  # The folder must be one this drill kept, for this very configuration. It is not deleted: it was
  # named, not made, here.
  KEPT=$(realpath -e "$CLEAN_UP" 2>/dev/null) && [[ -d "$KEPT" && -O "$KEPT" ]] || die "no folder of yours at $CLEAN_UP"
  RUN_ID=$(cat "$KEPT/run-id" 2>/dev/null) && [[ "$RUN_ID" =~ ^smoke-restore-[0-9]{14}$ ]] || die "$KEPT is not a folder this drill kept"
  # The configuration checked above is what goes back, from its private copy. The kept one, and the
  # one the stages were built from, must be that same one.
  cmp -s <(jq -S . "$KEPT/config.json" 2>/dev/null) <(jq -S . "$CONFIG") &&
    cmp -s <(jq -S 'del(.rebuild.shards)' "$KEPT/state/$PREFIX-$ENVIRONMENT-$RUN_ID/base.json" 2>/dev/null) <(jq -S '.rebuild = (.rebuild // {}) | del(.rebuild.shards)' "$CONFIG") ||
    die "the drill in $KEPT ran on another configuration than $CONFIG_FILE is now"
  # A drill keeps its folder only after it deployed something. Without the record of what, nothing
  # says what may be put back: that is no finished clean-up.
  [[ -e "$KEPT/state/$PREFIX-$ENVIRONMENT-$RUN_ID/deployed" ]] ||
    die "$KEPT has no record of what the drill deployed (state/$PREFIX-$ENVIRONMENT-$RUN_ID/deployed), so nothing can be cleaned up from it. INGESTION AND PROCESSING MAY STILL BE PAUSED"
  TMP=$KEPT
else
  RUN_ID="smoke-restore-$(date -u +%Y%m%d%H%M%S)"
  echo "$RUN_ID" > "$TMP/run-id" || die "cannot write in $TMP"
fi
export MUSTER_RESTORE_STATE="$TMP/state"
STATE="$MUSTER_RESTORE_STATE/$PREFIX-$ENVIRONMENT-$RUN_ID" # restore.sh's state for this run
# How to finish a clean-up that could not: through the same checks, from a checkout that is still
# there (deploy.sh removes its own when it ends). Quoted for the shell, whatever is in the paths.
own=$(printf %q "$CONFIG_FILE") folder=$(printf %q "$TMP")
if [[ -n "${MUSTER_DEPLOY_ROOT:-}" ]]; then FINISH="scripts/deploy.sh $own run smoke-restore.sh --clean-up $folder"
else FINISH="bash scripts/smoke-restore.sh $own --clean-up $folder"; fi
[[ "$ENVIRONMENT" == dev || "$ENVIRONMENT" == test ]] || FINISH="SMOKE_CONFIRM=$ENVIRONMENT $FINISH"
# fresh_table FAMILY: the fresh table restore.sh chose; nothing before it has.
fresh_table() {
  local g
  g=$(jq -er --arg f "$1" '.[$f] | numbers' "$STATE/run.json" 2>/dev/null) && installation_table "$1" "$g"
}
# Four shards: enough to prove the parallel runner, light on a small deployment.
[[ -n "$CLEAN_UP" ]] || jq '.rebuild = ((.rebuild // {}) + {shards: (.rebuild.shards // 4)})' "$CONFIG" > "$TMP/base.json" ||
  die "cannot write the test configuration"
SHARDS=$(jq -r .rebuild.shards "$TMP/base.json")

# gone CHECK OPERATION NAME COMMAND...: pass when the read fails with that operation's own answer that
# NAME does not exist, or the table is being deleted; any other failure (denied, throttled, another
# call's) proves nothing.
gone() {
  local name=$1 operation=$2 of=$3 out
  shift 3
  if out=$("$@" 2>&1); then
    [[ "$out" == DELETING ]] && check "$name" ok || check "$name" failed "it still exists"
  elif aws_missing "$operation" "$of" "$out"; then
    check "$name" ok
  else
    check "$name" failed "could not tell: ${out:0:160}"
  fi
}
table() { aws dynamodb describe-table --region "$REGION" --table-name "$1" --query Table.TableStatus --output text; }

# came_in STAGE...: what has come into the fresh tables since the freeze, in CAME_IN; nothing when they
# hold only what the drill put there. From the inventory stage on, ingestion and administration use
# them, and only the pauses keep anything out. Neither the pauses nor the stage deployed now say how
# it was in the meantime, so this looks at the tables themselves: at when each report was received,
# and at the two records of which every administrative change rewrites one
# (backend/src/store/dynamo.ts), against those of the original table, frozen all the while. A table
# already deleted holds nothing, and a record not there yet is one the control copy has still to
# bring. The tables are the ones that going back from these stages deletes; run.json, which the
# checks afterwards take their names from, must name the same. Fails when it cannot tell.
CAME_IN=''
came_in() {
  local since table n rc key fresh live none='{}' stage goes
  CAME_IN=''
  goes=$(for stage in base "$@"; do installation_wanted "$STATE/$stage.json" || exit 1; done | jq -ces '
      [.[].storage.tables | to_entries[] | {f: .key, g: .value[]}] - [.[0].storage.tables | to_entries[] | {f: .key, g: .value[]}] | unique') ||
    { echo "smoke-restore: cannot read which tables the stages in $STATE made" >&2; return 1; }
  [[ "$goes" != '[]' ]] || return 0
  jq -e --argjson goes "$goes" '. as $run | $goes | all(.[]; $run[.f] == .g)' "$STATE/run.json" >/dev/null 2>&1 ||
    { echo "smoke-restore: $STATE/run.json names other fresh tables than the stages made" >&2; return 1; }
  since=$(cat "$STATE/frozen-at" 2>/dev/null) && scratch_epoch "$since" >/dev/null && [[ "$since" == *Z ]] ||
    { echo "smoke-restore: cannot read when the freeze ended ($STATE/frozen-at)" >&2; return 1; }
  table=$(fresh_table observations) || return 1
  present "$table" && rc=0 || rc=$?
  [[ $rc -ne 2 ]] || return 1
  if [[ $rc -eq 0 ]]; then
    # Stored times have a fraction, so as text they sort after the bare second.
    n=$(aws dynamodb scan --region "$REGION" --table-name "$table" --consistent-read --select COUNT --filter-expression 'receivedAt > :t' \
      --expression-attribute-values "$(jq -cn --arg t "${since%Z}" '{":t": {S: $t}}')" --query Count --output text) && n=$(counted <<<"$n") ||
      { echo "smoke-restore: cannot count the reports in $table" >&2; return 1; }
    [[ "$n" == 0 ]] || CAME_IN="$table holds $n item(s) of reports received since the freeze"
  fi
  table=$(fresh_table control) || return 1
  present "$table" && rc=0 || rc=$?
  [[ $rc -ne 2 ]] || return 1
  [[ $rc -eq 0 ]] || return 0
  for key in 'SOURCEREGISTRY CURRENT' 'SCHEMA ACTIVE'; do
    key=$(jq -cn --arg p "${key% *}" --arg s "${key#* }" '{pk: {S: $p}, sk: {S: $s}}')
    # The CLI prints nothing for an item that is not there.
    fresh=$(aws dynamodb get-item --region "$REGION" --table-name "$table" --consistent-read --key "$key" --output json) &&
      live=$(aws dynamodb get-item --region "$REGION" --table-name "$LIVE_CTL" --consistent-read --key "$key" --output json) &&
      fresh=$(jq -cS '.Item // {}' <<<"${fresh:-$none}") && live=$(jq -cS '.Item // {}' <<<"${live:-$none}") ||
      { echo "smoke-restore: cannot compare $table with $LIVE_CTL" >&2; return 1; }
    [[ "$fresh" == "$live" || "$fresh" == "$none" ]] || CAME_IN+="${CAME_IN:+; }$table holds an administrative change made since the freeze"
  done
}
# present TABLE: 0 it is there, 1 it is not, or is being deleted, 2 cannot tell (said on stderr).
present() {
  local rc
  scratch_describe "$1" && rc=0 || rc=$?
  [[ $rc -ne 2 ]] || echo "smoke-restore: $SCRATCH_WHY" >&2
  [[ $rc -eq 0 ]] || return "$rc"
  [[ $(jq -r .TableStatus <<<"$SCRATCH_TABLE") != DELETING ]]
}

# The original configuration goes back only over what this run's own last deploy left, whole or part
# way (restore.sh's record of it, $STATE/deployed), and then over what these attempts left; and never
# over fresh tables that something came into, at whatever stage.
cleanup() {
  local attempt at state reserved worker name left rc t made=0 line told
  local -a stages
  echo "--- clean up: put $CONFIG_FILE back"
  if ! INSTALLATION_IDS=$(jq -ce '.stacks | objects' "$STATE/run.json" 2>/dev/null) || ! line=$(cat "$STATE/deployed" 2>/dev/null) ||
    [[ ! "$line" =~ ^(base|freeze|observations|inventory)(\ (freeze|observations|inventory))?(\ base)?$ ]]; then
    check "this run's record of what it deployed can be read" failed "see $STATE: nothing was cleaned up"
    echo "smoke-restore: INGESTION AND PROCESSING MAY STILL BE PAUSED." >&2
    return 1
  fi
  read -r -a stages <<<"$line"
  for attempt in 1 2 3; do
    installation_wait storage ingestion archive processing web evidence-copy ||
      echo "smoke-restore: the stacks are still busy after 30 minutes" >&2
    # Synthesized first, so nothing slow comes between the check and the deploy.
    [[ $made -eq 1 ]] || { (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$CONFIG" pnpm -s cdk synth --quiet --output "$WORK/original.out") > "$TMP/deploy.log" 2>&1 && made=1; }
    came_in "${stages[@]}" && told=1 || told=0
    installation_at "$STATE" "${stages[@]}" && at=0 || at=$?
    if [[ $at -eq 1 ]]; then
      check "the deployment is still where this run left it" failed "${INSTALLATION_WHY//$'\n'/; }"
      echo "smoke-restore: another deploy, or another run, changed the deployment, so NOTHING WAS CLEANED UP." >&2
      echo "smoke-restore: INGESTION AND PROCESSING MAY STILL BE PAUSED. Find out what changed it first." >&2
      return 1
    fi
    # Before anything is taken for done: what follows deletes the scratch table too.
    if [[ -n "$CAME_IN" ]]; then
      check "nothing came into the fresh tables since the freeze" failed "$CAME_IN"
      echo "smoke-restore: no other table has that, so NOTHING WAS CLEANED UP: ingestion or administration was reopened during the drill." >&2
      echo "smoke-restore: INGESTION AND PROCESSING MAY STILL BE PAUSED. docs/operations/deployment.md, \"make smoke-restore\", says what to do." >&2
      return 1
    fi
    [[ $at -ne 0 || $told -eq 1 ]] || at=3
    if [[ $at -eq 0 ]] && installation_is "$STATE" base; then
      check "the original configuration is deployed" ok
      break
    fi
    if [[ $at -eq 0 && $made -eq 1 ]]; then
      # Recorded first: from here on the stacks may be part way back.
      [[ "${stages[-1]}" == base ]] || stages+=(base)
      if echo "${stages[*]}" > "$STATE/deployed.new" && mv "$STATE/deployed.new" "$STATE/deployed" &&
        (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$CONFIG" pnpm -s cdk deploy --all --app "$WORK/original.out" --require-approval never) > "$TMP/deploy.log" 2>&1; then
        check "the original configuration is deployed again" ok
        break
      fi
    fi
    if [[ $attempt -eq 3 ]]; then
      if [[ $at -eq 0 ]]; then
        check "the original configuration is deployed again" failed "see the cdk output below"
        tail -40 "$TMP/deploy.log"
      elif [[ $at -eq 3 ]]; then
        check "whether anything came into the fresh tables can be read" failed "see the messages above; nothing was cleaned up"
      else
        check "what is deployed can be read, and is this installation's" failed "see the messages above; nothing was cleaned up"
      fi
      echo "smoke-restore: INGESTION AND PROCESSING MAY STILL BE PAUSED." >&2
      return 1
    fi
    echo "smoke-restore: the clean-up did not go through (attempt $attempt); trying again once the stacks settle" >&2
  done
  installation_wait storage ingestion archive processing web evidence-copy || echo "smoke-restore: the stacks are still busy after 30 minutes" >&2
  if installation_at "$STATE" base; then
    check "what is deployed is the original configuration" ok
    echo base > "$STATE/deployed.new" && mv "$STATE/deployed.new" "$STATE/deployed" || check "the clean-up can be recorded" failed "cannot write in $STATE"
  else
    check "what is deployed is the original configuration" failed "${INSTALLATION_WHY//$'\n'/; }"
  fi
  for t in observations control inventory; do
    name=$(fresh_table "$t") && gone "the table $name is deleted, or on its way" DescribeTable "$name" table "$name" ||
      check "the fresh $t table is deleted" failed "cannot tell which one it was"
  done
  # A recovery still under way cannot be deleted: wait for it, up to an hour.
  name=$(scratch_name) || check "the record of the scratch table can be read" failed "$STATE/scratch.json"
  if [[ -n "$name" ]]; then
    scratch_wait 3600 && rc=0 || rc=$?
    # (Already gone, it has no tags to put on, and only its record is cleared.)
    if { [[ $rc -eq 1 ]] || { [[ $rc -eq 0 ]] && scratch_tag; }; } && scratch_delete; then
      gone "the scratch table $name is deleted, or on its way" DescribeTable "$name" table "$name"
    else
      check "the scratch table $name is deleted" failed "it was left as it is: $SCRATCH_WHY"
    fi
  fi
  left=$(scratch_left)
  [[ -z "$left" ]] && check "no copy of the control table is left" ok ||
    check "no copy of the control table is left" failed "${left//$'\n'/; }"
  gone "the rebuild function is gone" GetFunction "$PREFIX-$ENVIRONMENT-rebuild" aws lambda get-function --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-rebuild"
  worker="$PREFIX-$ENVIRONMENT-processworker"
  state=$(aws lambda list-event-source-mappings --region "$REGION" --function-name "$worker" \
    --query 'EventSourceMappings[0].State' --output text 2>/dev/null)
  [[ "$state" == Enabled || "$state" == Enabling || "$state" == Creating ]] && check "the worker's stream mapping is enabled again" ok ||
    check "the worker's stream mapping is enabled again" failed "it is ${state:-unknown}"
  reserved=$(aws lambda get-function-concurrency --region "$REGION" --function-name "$worker" \
    --query ReservedConcurrentExecutions --output text 2>/dev/null)
  [[ -n "$reserved" && "$reserved" != 0 && "$reserved" != None ]] && check "the worker may run again (reserved concurrency $reserved)" ok ||
    check "the worker may run again" failed "reserved concurrency ${reserved:-unknown}"
  state=$(installation_pause) && jq -e '.ingestion == false' <<<"$state" >/dev/null &&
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
  local status=$? before
  trap '' INT TERM
  trap - EXIT
  before=$FAIL
  if [[ -e "$STATE/deployed" ]]; then
    # When it gave up early, a scratch table may be left: a full copy of the control data.
    cleanup || { status=1; scratch_left | sed 's/^/smoke-restore: /' >&2; }
  else
    echo "smoke-restore: the restore deployed nothing, so there is nothing to clean up"
  fi
  echo
  echo "smoke-restore: $PASS passed, $FAIL failed"
  [[ $status -eq 2 || ($FAIL -eq 0 && $status -eq 0) ]] || status=1
  if [[ $FAIL -gt $before ]]; then
    # The state is the only proof of what this run made; the logs say what went wrong.
    echo "smoke-restore: clean-up is not complete. The run's state and logs are kept in $TMP." >&2
    echo "smoke-restore: Once the cause is fixed, finish it, through the same checks, with:" >&2
    echo "  $FINISH" >&2
    [[ "$TMP" == "$WORK" ]] || rm -rf "$WORK"
  else
    [[ -z "$CLEAN_UP" ]] || echo "smoke-restore: the clean-up is complete; you can delete $TMP"
    rm -rf "$WORK"
  fi
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

echo "smoke-restore: $PREFIX-$ENVIRONMENT, account $ACCOUNT, $REGION; run $RUN_ID, $SHARDS shards"
[[ -z "$CLEAN_UP" ]] || exit 0 # the trap cleans up, and says how that went
echo "--- restore into fresh tables (up to the switch)"
# Each line gets the epoch second it was printed, for the rate.
MUSTER_CONFIG="$TMP/base.json" MUSTER_CONFIG_ORIGINAL="$CONFIG_FILE" \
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
  [[ $rc -eq 2 && ! -e "$STATE/deployed" ]] && exit 2
  exit 1
fi
NEW_OBS=$(fresh_table observations) && NEW_CTL=$(fresh_table control) && NEW_INV=$(fresh_table inventory) || {
  check "the fresh tables are known" failed "cannot read $STATE/run.json"
  exit 1
}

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
pnpm --dir "$ROOT" --filter @muster/backend -s exec tsx src/rebuild/compare-cli.ts "$REGION" "$LIVE_INV" "$NEW_INV" --restore \
  --control "$NEW_CTL" --run-id "$RUN_ID" --claim "$STATE/claim.json" > "$TMP/inv.json" 2>&1
if [[ $? -eq 0 ]]; then
  check "the restored inventory equals the live one ($(jq -r '.items.new' "$TMP/inv.json") items, $(jq -r '.olderRules' "$TMP/inv.json") merged under older rules, $(jq -r '.history.notCarried' "$TMP/inv.json") history items not carried)" ok
else
  check "the restored inventory equals the live one" failed "$(jq -c '{differenceCount, differences: (.differences // [])[:5], problems: (.problems // [])[:5]}' "$TMP/inv.json" 2>/dev/null || head -c 300 "$TMP/inv.json")"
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
