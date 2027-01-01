#!/usr/bin/env bash
# Run an evidence restore (ADR-0018 section 5): rebuild the observations, control and inventory
# tables into fresh generations from the S3 evidence, then switch to them.
#
# NETWORK: yes. Deploys with the CDK, and uses CloudFormation, DynamoDB, Lambda, S3, CloudWatch
# and STS with the AWS credentials in your environment.
#
#   scripts/deploy.sh path/to/config.json run restore.sh [--run-id ID] [--control-source TABLE]
#                      [--confirm] [--prewarm] [--yes] [--hold-ingestion] [--until inventory]
#
# or, for a disposable dev or test configuration, bash scripts/restore.sh path/to/config.json ...
#
# The configuration is the deployment's own, as it is before the restore: processing on, no
# rebuild, no maintenance pause. Every stage's configuration is validated before the first deploy,
# and point-in-time recovery of the control table checked, so nothing is frozen for a restore
# that cannot finish. The configuration must also be what is deployed: every stack of it, by their
# installation tags, holding and using exactly the table generations it names, with processing
# running and no rebuild runner. A file from before an earlier restore's switch, say, would put the
# old tables back and drop the live ones. The same comparison, against what this run's own last
# deploy left (scripts/installation.sh says what is compared), comes again right before each deploy
# and each step that writes. This script builds every stage's configuration from it, shows
# each deploy's change preview, and asks before each deploy. The steps (each is skipped once done,
# so re-running with the same --run-id resumes):
#   1. Freeze: pause ingestion, administration and processing, and wait out their timeouts: 16
#      minutes for the re-merge pass, the to-do sweep and the projection sweep, counted from when
#      the freeze changed each one's CloudFormation resource, then until their concurrency
#      metrics are quiet. If the observations table survived, wait (up to 30 minutes) for the
#      archiver to confirm the observations and for the decision-archive sweep, which the freeze
#      does not pause, to copy to S3 the decisions the stream did not. Decisions still uncopied
#      after that are counted: the restore decides those occurrences again (ADR-0018 section 4).
#   2. Fresh tables: estimate the cost and time, deploy fresh generations of all three tables
#      and the runner in its observations stage, and, with --prewarm, pre-warm the fresh
#      observations table when the estimate says a cold table would add more than an hour.
#      Without --prewarm, the estimate says what pre-warming would cost and save. That deploy
#      also stops the decision-archive sweep until the switch, so no decision copy lands while
#      the runner reads the evidence; it waits 6 minutes (the sweep's timeout and a minute), then
#      until the sweep's concurrency metric is quiet, before the control copy.
#   3. Control copy: a point-in-time recovery of the control table into a scratch table (or
#      --control-source, a table you recovered yourself), copied into the fresh control table. The
#      scratch table has a random name, and is used and deleted only while its id is the one AWS
#      gave for this run's own request (scripts/scratch-table.sh).
#   4. Observations stage: scripts/rebuild.sh puts the evidence back.
#   5. Inventory stage: deployed only once the run shows the observations stage finished, with
#      the fresh observations and control tables live and ingestion resumed.
#   6. scripts/rebuild.sh rebuilds the inventory and verifies the result.
#   7. Switch: the fresh inventory live, everything resumed. The original tables stay, as
#      retained generations, until you remove them from the configuration.
#
# Options:
#   --run-id ID           Name the run (default restore-<UTC time>); use it again to resume.
#   --control-source T    Copy the control table from T instead of a point-in-time recovery.
#   --confirm             Proceed although the estimate is above rebuild.confirmAboveUsd.
#   --prewarm             Pre-warm the fresh observations table when a cold one would add more
#                         than an hour: a one-time charge, shown in the estimate, that shortens
#                         the evidence pass. Step 2 decides once; a resumed run keeps it.
#   --yes                Do not ask before each deploy (the previews are still printed). The
#                         configuration file is then never overwritten.
#   --hold-ingestion      Keep ingestion paused through the inventory stage (make smoke-restore).
#                         Chosen when the run starts; a resumed run keeps it.
#   --until inventory     Stop once the inventory stage is done, before the switch.
#
# State is kept in ${MUSTER_RESTORE_STATE:-~/.muster-restore}/<prefix>-<env>-<run id>/:
#   original.json      your configuration, as it was; base.json is the same, plainly written
#   <stage>.json       each stage's configuration
#   run.json           the fresh generations' numbers, --hold-ingestion, and the stacks' ids
#   deployed           the stage the run's last deploy left and, from just before the next deploy
#                      until what it left is confirmed, the stage it goes to. Without this file the
#                      run has changed nothing
#   steps              the finished steps
#
# scripts/deploy.sh hands this script the configuration it checked, and the file to offer to update
# at the end in MUSTER_CONFIG_ORIGINAL.
#
# Exit codes: 0 done (or stopped where --until asked), 1 a step was interrupted or failed, the last
# ones after the switch included (fix the cause and re-run with the same --run-id), or the run
# itself stopped (it stays stopped: see
# "Restoring from the evidence" in docs/operations/deployment.md), 2 usage, setup, or a safety
# refusal.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/installation.sh
source "$ROOT/scripts/installation.sh" || exit 2
# shellcheck source=scripts/scratch-table.sh
source "$ROOT/scripts/scratch-table.sh" || exit 2
# ADR-0018 section 8, at the example scale: about $3,300 for 290 million occurrences (the evidence
# pass, the inventory phases and Lambda).
DOLLARS_PER_MILLION=11.40
# Pre-warming is billed once per write unit per second of increase, per table and index, at the
# regional rate of one write capacity unit (AWS DynamoDB on-demand pricing). This is the
# us-east-1 rate; check the pricing page for other regions.
DOLLARS_PER_WARM_WRITE_UNIT=${MUSTER_WARM_WRITE_UNIT_PRICE:-0.00065}
COLD_WRITE_UNITS=4000
MAX_WARM_WRITE_UNITS=40000
# ADR-0018 section 8, as measured by make smoke-restore: about 160 occurrences a second per shard
# while working (150 counted, for margin), and about 10 write units per restored occurrence (its item and its bySourceTime entry). No more
# than 32 shards work at once, the most rebuild.sh invokes together (its PARALLEL).
OCCURRENCES_PER_SHARD_SECOND=150
AT_ONCE=32
WRITE_UNITS_PER_OCCURRENCE=10
DRAIN_SECONDS=${MUSTER_RESTORE_DRAIN_SECONDS:-1800}
# The worker's timeout (2 minutes) and a margin: after this, no request or worker that started
# before the freeze can still be writing.
QUIET_SECONDS=150
# The re-merge pass and the to-do sweep run for up to 15 minutes. After the freeze each is waited
# for until 16 minutes after its CloudFormation resource last changed (its timeout and a minute's
# margin), then by its own concurrency metric, for at most REMERGE_WAIT_SECONDS more.
LONG_RUN_SECONDS=960
# The decision-archive sweep's 5-minute timeout, and a minute's margin.
ARCHIVE_RUN_SECONDS=360
REMERGE_WAIT_SECONDS=1200

die() {
  echo "restore: $*" >&2
  exit 2
}
fail() {
  echo "restore: $*" >&2
  echo "restore: fix the cause, then re-run with --run-id $RUN_ID to resume" >&2
  exit 1
}
# stop_or_fail MESSAGE: after the runner failed. A run it stopped on purpose (evidence that does not
# match, say) stays stopped, so re-running the same id only returns the same stop.
stop_or_fail() {
  local summary reason stage=observations
  ! done_step inventory-deployed || stage=inventory
  if summary=$(run_status) && reason=$(jq -er --arg s "$stage" '.stopped | objects | "in its \($s) stage (phase \(.phase)): \(.reason)"' <<<"$summary" 2>/dev/null); then
    echo "restore: run $RUN_ID STOPPED $reason" >&2
    echo "restore: a stopped run stays stopped: running it again with the same --run-id gives this same answer." >&2
    echo "restore: change and delete nothing yet. \"Restoring from the evidence\" in docs/operations/deployment.md" >&2
    echo "restore: says which tables hold your data now, and what is safe to do next in the $stage stage." >&2
    exit 1
  fi
  fail "$1"
}
scratch_note() { # a scratch table holds a full copy of the control data: never forget it
  local line
  [[ -n "${STATE:-}" ]] || return 0
  while IFS= read -r line; do [[ -z "$line" ]] || echo "restore: $line" >&2; done < <(scratch_left)
}
# However the script ends, a refusal and an interrupt included, that note comes last.
SNAP='' SYNTH_OUT=''
on_exit() {
  [[ -z $SNAP ]] || rm -rf "$SNAP"
  [[ -z $SYNTH_OUT ]] || rm -rf "$SYNTH_OUT"
  scratch_note
}
trap on_exit EXIT
usage() { sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'; }

CONFIG=""
RUN_ID="restore-$(date -u +%Y%m%d%H%M%S)"
CONTROL_SOURCE=""
CONFIRM=0
PREWARM=0
YES=0
HOLD=0
UNTIL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    --run-id) [[ $# -ge 2 ]] || die "--run-id needs a value"; RUN_ID=$2; shift 2 ;;
    --control-source) [[ $# -ge 2 ]] || die "--control-source needs a table"; CONTROL_SOURCE=$2; shift 2 ;;
    --confirm) CONFIRM=1; shift ;;
    --prewarm) PREWARM=1; shift ;;
    --yes) YES=1; shift ;;
    --hold-ingestion) HOLD=1; shift ;;
    --until) [[ $# -ge 2 && "$2" == inventory ]] || die "--until takes 'inventory'"; UNTIL=$2; shift 2 ;;
    -*) die "unknown option $1 (see --help)" ;;
    *) [[ -z "$CONFIG" ]] || die "one configuration file only"; CONFIG=$1; shift ;;
  esac
done
[[ -n "$CONFIG" ]] || die "name the deployment configuration (see --help)"
[[ "$RUN_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "--run-id must be 1-64 letters, digits, . _ or -"
[[ -z "$CONTROL_SOURCE" || "$CONTROL_SOURCE" =~ ^[A-Za-z0-9_.-]{3,255}$ ]] || die "--control-source is not a table name"
for tool in aws jq pnpm; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG"
CONFIG=$(cd "$(dirname "$CONFIG")" && pwd)/$(basename "$CONFIG")
# The operator's own file: the one named here, unless deploy.sh passed its checked copy.
OWN=$(installation_own_file "$CONFIG")
# Every check reads one private copy of the file, the copy the stages are then built from, so
# an edit made during the run can never split what was checked from what is deployed.
SNAP=$(mktemp -d) && [[ -n $SNAP && -d $SNAP && $SNAP != / ]] || die "cannot create a temporary directory"
cp "$CONFIG" "$SNAP/original.json" || die "cannot read $CONFIG"
# INV-DEP1: a checked configuration (anything but environment dev or test with removalPolicy
# destroy) runs only from the fresh copy of a commit on main that scripts/deploy.sh prepares, for
# the repository this configuration names (one derived from it, as smoke-restore.sh makes,
# included).
if ! jq -e '(.environment == "dev" or .environment == "test") and .removalPolicy == "destroy"' "$SNAP/original.json" >/dev/null &&
  [[ "${MUSTER_DEPLOY_ROOT:-}" != "$(cd "$ROOT" && pwd -P)" || -z "${MUSTER_DEPLOY_REPOSITORY:-}" ||
    "$(jq -r 'if (.deployRepository | type) == "string" then .deployRepository else "" end' "$SNAP/original.json")" != "$MUSTER_DEPLOY_REPOSITORY" ]]; then
  die "$OWN is a checked configuration (INV-DEP1): run this as scripts/deploy.sh $OWN run $(basename "${BASH_SOURCE[0]}") ..."
fi
# Checked before anything is read from it: the names below go into paths and AWS calls.
SNAPPED="$SNAP/config.json"
installation_config "$SNAP/original.json" "$SNAPPED" || die "$OWN is not valid: $INSTALLATION_WHY"
PREFIX=$(jq -er .namePrefix "$SNAPPED") || die "$OWN has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$SNAPPED") || die "$OWN has no environment"
REGION=$(jq -er .region "$SNAPPED") || die "$OWN has no region"
ACCOUNT=$(jq -er .account "$SNAPPED") || die "$OWN has no account"
[[ $(jq -r '.processing.enabled // false' "$SNAPPED") == true ]] || die "$OWN does not have processing.enabled"
[[ $(jq -r '.rebuild.enabled // false' "$SNAPPED") != true ]] ||
  die "$OWN enables a rebuild; name the deployment's configuration as it is before the restore"
[[ $(jq -r '.processing.paused // false' "$SNAPPED") != true ]] ||
  die "$OWN pauses processing; name the deployment's configuration as it is before the restore"
# The switch reopens ingestion and administration, so a deliberate pause must be lifted by hand.
[[ $(jq -r '(.maintenance.ingestion // false) or (.maintenance.configuration // false)' "$SNAPPED") != true ]] ||
  die "$OWN has a maintenance pause on; lift it (or finish that work) before a restore, which reopens both at the switch"
[[ $(jq -r '.fipsEndpoints // false' "$SNAPPED") == true ]] && export AWS_USE_FIPS_ENDPOINT=true
CALLER=$(aws sts get-caller-identity --region "$REGION" --query Account --output text) || die "no AWS credentials"
[[ "$CALLER" == "$ACCOUNT" ]] || die "your credentials are for account $CALLER, but $OWN is for $ACCOUNT"

STATE="${MUSTER_RESTORE_STATE:-$HOME/.muster-restore}/$PREFIX-$ENVIRONMENT-$RUN_ID"
(umask 077; mkdir -p "$STATE") || die "cannot create $STATE"
done_step() { grep -qx "$1" "$STATE/steps" 2>/dev/null; }
mark() { echo "$1" >> "$STATE/steps" || fail "$1 is done, but cannot be recorded in $STATE/steps"; }
# A run without its record cannot be judged: its tables, its stacks and how far it went are unknown.
if [[ ! -e "$STATE/run.json" ]] && [[ -e "$STATE/steps" || -e "$STATE/freeze.json" || -e "$STATE/deployed" ]]; then
  [[ ! -s "$STATE/scratch-created" ]] || echo "restore: it asked for the scratch table $(tr '\n' ' ' < "$STATE/scratch-created")and nothing proves which table that is now" >&2
  die "run $RUN_ID has no run.json in $STATE: an older version of this script started it, or the file was lost. It cannot be resumed; nothing was changed. Leave that folder as it is: \"If a restore does not finish\" in docs/operations/deployment.md says how to go back"
fi
# Nor can one whose finished steps say that it deployed, while the record of that is gone: it would
# pass for a new run, and get the ids of whatever stacks are there now.
[[ ! -s "$STATE/steps" || -e "$STATE/deployed" ]] ||
  die "run $RUN_ID has finished steps in $STATE/steps, but its record of what it deployed ($STATE/deployed) is gone: it cannot be resumed; nothing was changed"
if [[ ! -f "$STATE/original.json" ]]; then
  # Published with a hard link, which never replaces a file: of two runs started at once with one
  # run ID, the second finds the first one's copy and is compared with it like a resumed run.
  cp "$SNAP/original.json" "$STATE/original.$$.json" && ln "$STATE/original.$$.json" "$STATE/original.json" 2>/dev/null
  rm -f "$STATE/original.$$.json"
  [[ -f "$STATE/original.json" ]] || die "cannot save a copy of $CONFIG in $STATE"
fi
BASE="$STATE/base.json"
installation_plain "$STATE/original.json" > "$STATE/base.$$.json" && mv "$STATE/base.$$.json" "$BASE" || die "cannot write in $STATE"
# A resumed run keeps the configuration it started from, so its generations do not move. After the
# switch, your file may already be the switched one.
same() { cmp -s <(jq -S . "$1") <(jq -S . "$2"); }
UPDATED=0
if ! same "$BASE" "$SNAPPED"; then
  done_step switched && same "$STATE/switch.json" "$SNAPPED" ||
    die "$OWN changed since run $RUN_ID started (its copy is $STATE/original.json)"
  UPDATED=1
fi
rm -rf "$SNAP"; SNAP=''

# Where this run has brought the deployment (`deployed`, above), in STAGES.
STAGES=()
changing() { [[ -e "$STATE/deployed" ]]; } # this run may have begun to change the deployment
read_stages() {
  local line=base
  ! changing || line=$(cat "$STATE/deployed") || die "cannot read $STATE/deployed; nothing more was changed"
  [[ "$line" =~ ^(base|freeze|observations|inventory|switch)(\ (freeze|observations|inventory|switch))?$ ]] ||
    die "$STATE/deployed does not say where this run left the deployment; nothing more was changed"
  read -r -a STAGES <<<"$line"
}
record_stages() { echo "$*" > "$STATE/deployed.new" && mv "$STATE/deployed.new" "$STATE/deployed" && read_stages; }
read_stages

# ---- A new run: the configuration must be exactly what is deployed, before anything is frozen.
if ! changing; then
  installation_at "$STATE" base && at=0 || at=$?
  [[ $at -ne 2 ]] || die "cannot restore: every stack must be readable and this installation's, with no deploy under way (above); nothing was changed"
  if [[ $at -ne 0 ]]; then
    echo "restore: $OWN is not what is deployed:" >&2
    sed 's/^/restore:   /' <<<"$INSTALLATION_WHY" >&2
    die "a restore from it could put old tables back in service, drop live ones, or lift a pause. Bring the file up to date (after a restore, that is its switch.json), or finish the work under way; nothing was changed"
  fi
fi

# ---- Generations: the live ones, and a fresh one of each. The numbers are chosen once: after the
# configuration's own, the first that no table has, so a table an earlier run left is never filled.
gen() { jq -r --arg t "$1" '.[$t].tableGeneration // 1' "$BASE"; }
table_status() { # prints the table's status, "missing", or fails
  local rc
  scratch_describe "$1" && rc=0 || rc=$?
  case $rc in
    0) jq -er '.TableStatus | strings' <<<"$SCRATCH_TABLE" ;;
    1) echo missing ;;
    *) echo "restore: $SCRATCH_WHY" >&2; return 1 ;;
  esac
}
fresh() { # fresh FAMILY: prints the generation, or fails
  local g last status
  g=$(jq -r --arg t "$1" '[.[$t].tableGeneration // 1, (.[$t].retainedGenerations // [])[]] | max + 1' "$BASE") || return 1
  for ((last = g + 20; g < last; g++)); do
    status=$(table_status "$(installation_table "$1" "$g")") || return 1
    [[ "$status" != missing ]] || { echo "$g"; return 0; }
    echo "restore: $(installation_table "$1" "$g") exists already, outside this configuration: it is left alone, and a later generation used" >&2
  done
  return 1
}
# Chosen again until the run changes something, and kept from then on.
if ! changing; then
  o=$(fresh observations) && c=$(fresh control) && i=$(fresh inventory) || die "cannot choose fresh table generations; nothing was changed"
  jq -n --argjson o "$o" --argjson c "$c" --argjson i "$i" --argjson h "$HOLD" --argjson n "$INSTALLATION_NOW" \
    '{observations: $o, control: $c, inventory: $i, hold: ($h == 1), stacks: $n.ids}' > "$STATE/run.$$.json" &&
    mv "$STATE/run.$$.json" "$STATE/run.json" || die "cannot write in $STATE; nothing was changed"
fi
run=$(jq -ces 'select(length == 1) | .[0] | select(all(.observations, .control, .inventory; type == "number" and . == floor and . >= 1 and . <= 999999)
  and (.hold | type) == "boolean" and all(.stacks | .storage, .ingestion, .archive, .processing; type == "string" and . != ""))' "$STATE/run.json" 2>/dev/null) ||
  die "cannot read this run's fresh generations, stacks and --hold-ingestion choice in $STATE/run.json"
read -r OBS_NEW CTL_NEW INV_NEW SAVED_HOLD < <(jq -r '"\(.observations) \(.control) \(.inventory) \(if .hold then 1 else 0 end)"' <<<"$run")
INSTALLATION_IDS=$(jq -c .stacks <<<"$run")
if [[ $HOLD -ne $SAVED_HOLD ]]; then
  [[ $HOLD -eq 0 ]] || die "run $RUN_ID started without --hold-ingestion, and a resumed run keeps that choice"
  echo "restore: run $RUN_ID started with --hold-ingestion, and keeps it"
  HOLD=1
fi
OBS_LIVE=$(gen observations)
CTL_LIVE=$(gen control)
INV_LIVE=$(gen inventory)
LIVE_OBS_TABLE=$(installation_table observations "$OBS_LIVE")
LIVE_CTL_TABLE=$(installation_table control "$CTL_LIVE")
NEW_OBS_TABLE=$(installation_table observations "$OBS_NEW")
NEW_CTL_TABLE=$(installation_table control "$CTL_NEW")
NEW_INV_TABLE=$(installation_table inventory "$INV_NEW")
SHARDS=$(jq -r '.rebuild.shards // 32' "$BASE")
# The deployment's own bound, before any use: shell arithmetic would run a crafted value.
[[ $SHARDS =~ ^[1-9][0-9]{0,2}$ ]] && ((SHARDS <= 256)) || die "rebuild.shards must be a whole number from 1 to 256"

# ---- The stage configurations (ADR-0018 section 5, procedure steps 1, 2, 4 and 6).
restore_block() { # restore_block STAGE
  jq -n --arg s "$1" --argjson o "$OBS_NEW" --argjson c "$CTL_NEW" --argjson ol "$OBS_LIVE" --argjson cl "$CTL_LIVE" \
    '{stage: $s, observationsGeneration: $o, controlGeneration: $c, originalObservationsGeneration: $ol, originalControlGeneration: $cl}'
}
jq '.processing.paused = true | .maintenance = {ingestion: true, configuration: true}' "$BASE" > "$STATE/freeze.json"
jq --argjson r "$(restore_block observations)" --argjson t "$INV_NEW" --argjson n "$SHARDS" \
  '.rebuild = ((.rebuild // {}) + {enabled: true, targetGeneration: $t, shards: $n, mode: "restore", restore: $r})' \
  "$STATE/freeze.json" > "$STATE/observations.json"
# The fresh generations go live, the originals are retained so no deploy can delete them.
live_fresh='
  .observations = {tableGeneration: $o, retainedGenerations: (((.observations.retainedGenerations // []) + [$ol]) | unique)}
  | .control = {tableGeneration: $c, retainedGenerations: (((.control.retainedGenerations // []) + [$cl]) | unique)}'
jq --argjson r "$(restore_block inventory)" --argjson o "$OBS_NEW" --argjson c "$CTL_NEW" \
  --argjson ol "$OBS_LIVE" --argjson cl "$CTL_LIVE" --argjson hold "$([[ $HOLD -eq 1 ]] && echo true || echo false)" \
  "$live_fresh | .maintenance = {ingestion: \$hold, configuration: true} | .rebuild.restore = \$r" \
  "$STATE/observations.json" > "$STATE/inventory.json"
jq --argjson o "$OBS_NEW" --argjson c "$CTL_NEW" --argjson ol "$OBS_LIVE" --argjson cl "$CTL_LIVE" \
  --argjson i "$INV_NEW" --argjson il "$INV_LIVE" "$live_fresh"'
  | .inventory = {tableGeneration: $i, retainedGenerations: (((.inventory.retainedGenerations // []) + [$il]) | unique)}
  | .processing.paused = false | del(.maintenance)
  | .rebuild = ((.rebuild // {}) | del(.targetGeneration, .mode, .restore) | .enabled = false)' \
  "$BASE" > "$STATE/switch.json"
for f in freeze observations inventory switch; do
  jq -e . "$STATE/$f.json" >/dev/null || die "cannot build the $f configuration"
done
# Every stage's configuration must deploy before the first one does: a stage refused half-way
# would leave the deployment frozen. (Too many retained generations is the usual cause.)
(cd "$ROOT/infrastructure" && pnpm -s exec tsx bin/check-config.ts "$STATE"/{freeze,observations,inventory,switch}.json) \
  > "$STATE/check.log" 2>&1 || die "a stage's configuration is not valid: $(grep -v ': valid$' "$STATE/check.log" | head -3)"

# output STACK KEY: the output, or nothing when the stack has none; fails when the stack cannot be
# read, does not exist or is not this installation's.
output() {
  local stack
  stack=$(installation_stack "$1") && stack_output "$stack" "$2"
}
# function_name KEY LABEL: that function's name, in FUNCTION_NAME, from the stack as this run's last
# deploy left it. That stack always has it, so without a name nothing says that the function is not
# writing: a failed or partial read must not pass for "not deployed" and skip the wait for it.
FUNCTION_NAME=''
function_name() {
  FUNCTION_NAME=$(output processing "$1") && [[ -n "$FUNCTION_NAME" ]] || fail "cannot read the $2's name from the processing stack"
}
idle() { # idle FUNCTION: 0 when it has not run for five minutes
  local busy
  busy=$(aws cloudwatch get-metric-statistics --region "$REGION" --namespace AWS/Lambda \
    --metric-name ConcurrentExecutions --dimensions "Name=FunctionName,Value=$1" \
    --start-time "$(date -u -d '-300 seconds' +%Y-%m-%dT%H:%M:%SZ)" --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --period 60 --statistics Maximum --query 'max(Datapoints[].Maximum) || `0`' --output text) || return 1
  [[ "${busy%.*}" == 0 ]]
}
# The re-merge pass, the to-do sweep and the projection sweep write the live tables, and a run
# started before the freeze may still be writing for up to 15 minutes. The freeze sets their reserved concurrency to zero, so
# no run starts after it; one that started before has ended 15 minutes after that change, and the
# function's CloudFormation resource records when it last changed, no earlier than that. The
# concurrency metric is only a second look: it arrives late, and a missing datapoint reads as zero.
# The decision-archive sweep is stopped the same way by the observations-stage deploy, with its own
# 5-minute timeout.
# long_runner_state FUNCTION LABEL [STEP]: dies unless its reserved concurrency is 0 and its
# CloudFormation resource is complete; then sets LONG_RUN_STATE to the resource's "STATUS TIMESTAMP".
LONG_RUN_STATE=""
long_runner_state() {
  local fn=$1 label=$2 step=${3:-the freeze} reserved status stack
  reserved=$(aws lambda get-function-concurrency --region "$REGION" --function-name "$fn" \
    --query ReservedConcurrentExecutions --output text) || die "cannot read the $label's concurrency"
  [[ "$reserved" == 0 ]] || die "the $label's reserved concurrency is $reserved after $step, not 0; run this again once that deploy has finished"
  stack=$(installation_stack processing) || die "cannot read when the $label last changed"
  LONG_RUN_STATE=$(aws cloudformation describe-stack-resources --region "$REGION" --stack-name "$(stack_id "$stack")" \
    --query "StackResources[?PhysicalResourceId=='$fn' && ResourceType=='AWS::Lambda::Function'].[ResourceStatus, Timestamp]" \
    --output text) || die "cannot read when the $label last changed"
  read -r status _ <<<"$LONG_RUN_STATE"
  [[ "$status" == *_COMPLETE ]] || die "the $label's resource is ${status:-not found}, not complete; run this again once that deploy has finished"
}
# long_runner_quiet FUNCTION LABEL [SECONDS STEP VERB]: wait until SECONDS (default 16 minutes)
# after STEP (default the freeze) VERB (paused) the function, then until its metric is quiet.
long_runner_quiet() {
  local fn=$1 label=$2 seconds=${3:-$LONG_RUN_SECONDS} step=${4:-the freeze} verb=${5:-paused}
  local first since wait_for busy waited=0
  long_runner_state "$fn" "$label" "$step"
  first=$LONG_RUN_STATE
  read -r _ since <<<"$first"
  since=$(scratch_epoch "$since") || die "cannot read when the $label last changed ($first)"
  wait_for=$((since + seconds - $(date -u +%s)))
  if [[ $wait_for -gt 0 ]]; then
    echo "restore: waiting $(((wait_for + 59) / 60)) minutes, until $((seconds / 60)) minutes after $step $verb the $label, for a run that started before it to end"
    sleep "$wait_for" || die "the wait was cut short; run this again"
    # Still paused, and not changed by another deploy or a rollback meanwhile; the metric below
    # could not tell, since it reads a missing datapoint as zero.
    long_runner_state "$fn" "$label" "$step"
    [[ "$LONG_RUN_STATE" == "$first" ]] || die "the $label changed during the wait (another deploy?); run this again"
  fi
  until idle "$fn"; do
    ((waited >= REMERGE_WAIT_SECONDS)) &&
      die "the $label is still running $((REMERGE_WAIT_SECONDS / 60)) minutes after $step; run this again to continue"
    echo "restore: waiting for a $label run that started before the freeze to finish"
    sleep 60
    waited=$((waited + 60))
  done
}
ask() { # ask QUESTION: 0 for yes
  [[ $YES -eq 1 ]] && return 0
  { : < /dev/tty; } 2>/dev/null || die "no terminal to ask on; pass --yes to proceed without asking"
  local answer
  read -r -p "restore: $1 [y/N] " answer < /dev/tty
  [[ "$answer" == y || "$answer" == yes ]]
}
# expect_stage STAGE...: stop unless the deployment is at that stage of this run, or part way
# from one to the next (base is the configuration the run started from). If it is not, someone else's
# deploy, or another run's, came between.
expect_stage() {
  local at
  installation_at "$STATE" "$@" && return 0 || at=$?
  [[ $at -eq 1 ]] || die "cannot tell what is deployed, or a stack is not this installation's or has a deploy under way (above); nothing more was changed"
  echo "restore: the deployment is not where run $RUN_ID left it (expected: $*):" >&2
  sed 's/^/restore:   /' <<<"$INSTALLATION_WHY" >&2
  ! done_step switched || die "it changed since run $RUN_ID switched, so $STATE/switch.json is out of date: do not deploy it or copy it over your configuration"
  die "another deploy, or another run, changed it; nothing more was changed. Find out what did before you go on"
}
# deploy STEP PREVIOUS: synthesize the step's configuration once, preview that, ask, check that the
# deployment is still where this run left it, and deploy that. The next stage is accepted, whole or
# in part, only when this run has tried to deploy it before: until then it would be another's.
deploy() {
  local file="$STATE/$1.json" previous=$2
  if [[ "${STAGES[*]}" == "$1" ]]; then
    expect_stage "$1"
    echo "restore: the $1 configuration is deployed already"
    return 0
  fi
  [[ "${STAGES[*]}" == "$previous" || "${STAGES[*]}" == "$previous $1" ]] ||
    die "this run's records in $STATE disagree: the $1 deploy is next, and its last was '${STAGES[*]}'; nothing more was changed"
  SYNTH_OUT=$(mktemp -d) && [[ -n $SYNTH_OUT && -d $SYNTH_OUT && $SYNTH_OUT != / ]] || { fail "cannot create a temporary directory"; exit 1; }
  echo "--- restore: change preview for the $1 deploy ($file)"
  (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$file" pnpm -s cdk synth --quiet --output "$SYNTH_OUT") ||
    fail "the $1 synthesis failed"
  # Templates only: the preview writes nothing in AWS, and the deploy below uses the same result.
  (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$file" pnpm -s cdk diff --all --app "$SYNTH_OUT" --method=template) ||
    fail "the $1 preview failed"
  ask "deploy the $1 configuration?" || { echo "restore: not deployed; re-run with --run-id $RUN_ID when ready" >&2; exit 1; }
  expect_stage "${STAGES[@]}" # after the answer, however long it took
  # From here on something may have changed: smoke-restore.sh cleans up only when this exists.
  record_stages "$previous" "$1" || die "cannot write in $STATE; nothing was changed by this step"
  (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$file" pnpm -s cdk deploy --all --app "$SYNTH_OUT" --require-approval never) ||
    fail "the $1 deploy failed"
  rm -rf "$SYNTH_OUT"; SYNTH_OUT=''
  installation_wait storage ingestion archive processing || fail "the stacks are still busy 30 minutes after the $1 deploy"
  installation_at "$STATE" "$1" ||
    fail "the $1 deploy finished, but what is deployed could not be confirmed as what it leaves: ${INSTALLATION_WHY:-(above)}"
  record_stages "$1" || fail "the $1 deploy is done, but cannot be recorded in $STATE"
}
wait_until() { # wait_until WHAT SECONDS COMMAND...: poll every 30 seconds until COMMAND succeeds
  local what=$1 limit=$2 deadline=$((SECONDS + $2))
  shift 2
  until "$@"; do
    ((SECONDS < deadline)) || fail "gave up waiting $((limit / 60)) minutes for $what"
    echo "restore: waiting for $what"
    sleep 30
  done
}
# run_status: the run as its record in the fresh control table has it, as JSON. The runner itself
# cannot always answer: it is stopped once its work is done, and the switch removes it. The next
# deploy opens ingestion, or goes live, on what this says, so the record must be whole and this
# run's own: its version, the receipt rebuild.sh saved (claim.json), and every table it was given.
# A phase it does not know is a failure, never "the next stage".
run_status() {
  local held raw
  held=$(jq -cs 'if length == 1 and (.[0].token | type) == "string" and (.[0].targetTableId | type) == "string" then .[0] else error("x") end' \
    "$STATE/claim.json" 2>/dev/null) || return 1
  raw=$(aws dynamodb get-item --region "$REGION" --table-name "$NEW_CTL_TABLE" --consistent-read \
    --key "$(jq -cn --arg p "REBUILD#$RUN_ID" '{pk: {S: $p}, sk: {S: "RUN"}}')" --output json) || return 1
  jq -cs --argjson held "$held" --arg run "$RUN_ID" --arg observations "$NEW_OBS_TABLE" --arg control "$NEW_CTL_TABLE" --arg target "$NEW_INV_TABLE" '
    if length != 1 then error("x") else .[0].Item end
    | if type == "object" and .pk.S == "REBUILD#\($run)" and .sk.S == "RUN" and .runId.S == $run
        and .version.N == "2" and .mode.S == "restore"
        and .token.S == $held.token and .targetTableId.S == $held.targetTableId
        and $held.runId == $run and $held.mode == "restore" and $held.control == $control and $held.target == $target
        and .observationsTable.S == $observations and .controlTable.S == $control and .targetTable.S == $target
      then . else error("x") end
    | .phase.S as $phase
    | {config: "observations", evidence: "observations", identity: "inventory", views: "inventory", publish: "inventory", verify: "inventory", done: "done"}[$phase] as $stage
    | if $stage == null then error("x") else . end
    | (if .stopped == null then null else {phase: .stopped.M.phase.S, reason: .stopped.M.reason.S} end) as $stopped
    | {phase: $phase, stopped: $stopped, claimed: .claimed.BOOL, done: ($stage == "done" and $stopped == null and .claimed.BOOL == true),
       awaiting: (if $stage == "done" then null else $stage end)}' <<<"$raw" 2>/dev/null
}

echo "restore: $PREFIX-$ENVIRONMENT, run $RUN_ID"
# The CDK app synthesizes every stack, the web stack included, which needs the built interface.
if [[ $(jq -r '.web.hosting // false' "$BASE") == true && ! -f "$ROOT/frontend/dist/index.html" ]]; then
  pnpm --dir "$ROOT" --filter @muster/frontend -s build > "$STATE/web.log" 2>&1 || die "cannot build the web interface (see make web)"
fi
echo "restore: observations g$OBS_LIVE -> g$OBS_NEW, control g$CTL_LIVE -> g$CTL_NEW, inventory g$INV_LIVE -> g$INV_NEW"
# A resumed run goes on only from where it left the deployment. One that switched must still be
# there, whole, before its switch.json is called what the deployment runs on.
if done_step switched; then expect_stage switch; elif changing; then expect_stage "${STAGES[@]}"; fi

# The control copy needs point-in-time recovery of the control table, unless the operator brings
# a recovered table: check before anything is frozen.
if [[ -z "$CONTROL_SOURCE" ]] && ! done_step copied; then
  pitr=$(aws dynamodb describe-continuous-backups --region "$REGION" --table-name "$LIVE_CTL_TABLE" \
    --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.PointInTimeRecoveryStatus' --output text) ||
    die "cannot read $LIVE_CTL_TABLE's point-in-time recovery; if the table is lost, recover it yourself and pass --control-source"
  [[ "$pitr" == ENABLED ]] ||
    die "$LIVE_CTL_TABLE has no point-in-time recovery ($pitr); recover the control table yourself and pass --control-source"
fi

# ---- 1. Freeze.
if ! done_step freeze; then
  deploy freeze base
  # Requests and workers that started before the freeze finish within their timeouts. Only then
  # is the recovery boundary set: every change made before it is in the copy.
  sleep "$QUIET_SECONDS" || fail "the wait was cut short"
  function_name RemergeFunctionName "re-merge pass"; long_runner_quiet "$FUNCTION_NAME" "re-merge pass"
  function_name TodoSweepFunctionName "to-do sweep"; long_runner_quiet "$FUNCTION_NAME" "to-do sweep"
  function_name ProjectionSweepFunctionName "projection sweep"; long_runner_quiet "$FUNCTION_NAME" "projection sweep"
  date -u +%Y-%m-%dT%H:%M:%SZ > "$STATE/frozen-at.new" && mv "$STATE/frozen-at.new" "$STATE/frozen-at" ||
    fail "cannot record when the freeze ended in $STATE"
  mark freeze
fi
if ! done_step drained; then
  status=$(table_status "$LIVE_OBS_TABLE") || fail "cannot read the live observations table"
  if [[ "$status" == missing ]]; then
    echo "restore: $LIVE_OBS_TABLE is gone; restoring from the evidence alone"
  else
    pending() { # pending SHARD-LETTER: entries still pending archival in those shards
      local n
      n=$(aws dynamodb scan --region "$REGION" --table-name "$LIVE_OBS_TABLE" --index-name byArchivePending \
        --select COUNT --filter-expression 'begins_with(archivePending, :s)' \
        --expression-attribute-values "$(jq -cn --arg s "$1" '{":s": {S: $s}}')" --query Count --output text) || return 1
      counted <<<"$n"
    }
    # Every acknowledged observation is already in S3; the archiver only confirms it. Waiting for
    # it keeps the restored table in step with the live one, and shows an archiver in trouble.
    # The stream copies each decision to S3 right after it commits; the decision-archive sweep,
    # which the freeze does not pause, copies any it did not. Waiting for it puts every decision
    # it can copy into the evidence.
    deadline=$((SECONDS + DRAIN_SECONDS))
    while :; do
      p=$(pending P) || fail "cannot count the observations pending archival"
      d=$(pending D) || fail "cannot count the decisions pending archival"
      [[ "$p" == 0 && "$d" == 0 ]] && { echo "restore: the archiver has confirmed every observation, and every decision is in S3"; break; }
      if ((SECONDS >= deadline)); then
        [[ "$p" == 0 ]] || echo "restore: WARNING: $p observations are still unconfirmed after $((DRAIN_SECONDS / 60)) minutes; their copies are in S3, so the restore still has them, but check the archiver" >&2
        break
      fi
      echo "restore: waiting for the archiver and the decision-archive sweep: $p observations and $d decisions pending"
      sleep 60
    done
    # A decision committed but still not copied is not in the evidence: the restore decides that
    # occurrence again, and the result may differ (ADR-0018 section 4). The decision-archive
    # sweep's log (its group, `decisionarchive`, is named in scripts/log-names.sh) and the
    # archive-mismatches alarm say why.
    d=$(pending D) || fail "cannot count the decisions pending archival"
    [[ "$d" == 0 ]] && echo "restore: every decision is in S3" ||
      echo "restore: WARNING: $d decisions committed but not copied to S3; the restore decides those occurrences again (ADR-0018 section 4)" >&2
    echo "$d" > "$STATE/uncopied-decisions" || fail "cannot write in $STATE"
  fi
  mark drained
fi

# ---- 2. Estimate, fresh tables, the runner in its observations stage, and pre-warming.
if ! done_step fresh; then
  BUCKET=$(output storage EvidenceBucketName) && [[ -n "$BUCKET" ]] || fail "cannot read EvidenceBucketName"
  objects=$(aws s3api list-objects-v2 --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --prefix observations/ \
    --query 'length(Contents || `[]`)' --output text) || fail "cannot count the occurrence archives"
  occurrences=$(counted <<<"$objects") || fail "cannot count the occurrence archives (${objects:0:80})"
  ((SHARDS > AT_ONCE)) &&
    echo "restore: rebuild.shards is $SHARDS, but no more than $AT_ONCE work at once; more than $AT_ONCE adds no speed"
  read -r cost cold warm units < <(awk -v n="$occurrences" -v s="$SHARDS" -v a="$AT_ONCE" -v r="$OCCURRENCES_PER_SHARD_SECOND" \
    -v w="$WRITE_UNITS_PER_OCCURRENCE" -v c="$COLD_WRITE_UNITS" -v m="$MAX_WARM_WRITE_UNITS" -v p="$DOLLARS_PER_MILLION" 'BEGIN {
      if (s > a) s = a
      rate = s * r                              # occurrences a second the shards manage
      need = rate * w; if (need > m) need = m   # write units a second that keep up with them
      need = int((need + 999) / 1000) * 1000
      reads = n / rate
      cold = n * w / c; if (cold < reads) cold = reads
      warm = n * w / need; if (warm < reads) warm = reads
      printf "%.2f %d %d %d\n", n * p / 1000000, cold, warm, need }')
  echo "restore: $occurrences occurrences; estimated cost \$$cost; evidence pass about $(((cold + 59) / 60)) minutes with cold tables" \
    "(ingestion stays paused for it)"
  warm_cost=0
  warm_units=""
  rm -f "$STATE/warm"
  if ((cold - warm > 3600)); then
    offer=$(awk -v u="$units" -v c="$COLD_WRITE_UNITS" -v p="$DOLLARS_PER_WARM_WRITE_UNIT" 'BEGIN { printf "%.2f", 4 * (u - c) * p }')
    saves="pre-warming the fresh observations table and its 3 indexes to $units write units a second saves about $(((cold - warm) / 3600)) hours, for a one-time \$$offer"
    if [[ $PREWARM -eq 1 ]]; then
      warm_cost=$offer
      warm_units=$units
      echo "restore: $saves"
    else
      echo "restore: not pre-warming; with --prewarm, $saves"
    fi
  else
    echo "restore: no pre-warming: a cold table adds less than an hour"
  fi
  total=$(awk -v a="$cost" -v b="$warm_cost" 'BEGIN { printf "%.2f", a + b }')
  limit=$(jq -r '.rebuild.confirmAboveUsd // 100' "$BASE")
  if awk -v e="$total" -v l="$limit" 'BEGIN { exit !(e > l) }' && [[ $CONFIRM -ne 1 ]]; then
    die "the estimate (\$$total${warm_units:+ with pre-warming}) is above rebuild.confirmAboveUsd (\$$limit); re-run with --confirm to proceed"
  fi
  deploy observations freeze
  # Saved only once the deploy went through, so a refusal leaves no choice behind.
  [[ -z "$warm_units" ]] || echo "$warm_units" > "$STATE/warm" || fail "cannot save the pre-warming choice"
  mark fresh
elif [[ $PREWARM -eq 1 && ! -f "$STATE/warm" ]]; then
  echo "restore: --prewarm has no effect on this resumed run: step 2 already decided not to pre-warm"
fi
if [[ -f "$STATE/warm" ]] && ! done_step warmed; then
  units=$(cat "$STATE/warm")
  [[ $units =~ ^[1-9][0-9]{0,4}$ ]] && ((units <= MAX_WARM_WRITE_UNITS)) ||
    die "the saved pre-warming choice in $STATE/warm is not a write-unit count up to $MAX_WARM_WRITE_UNITS"
  settled() { # the table and every index active, and every warm-throughput change applied
    local states
    # A read that fails is not "still updating": it ends the wait instead of polling for hours.
    states=$(aws dynamodb describe-table --region "$REGION" --table-name "$NEW_OBS_TABLE" --query \
      '[Table.TableStatus, Table.WarmThroughput.Status, Table.GlobalSecondaryIndexes[].IndexStatus, Table.GlobalSecondaryIndexes[].WarmThroughput.Status][]' \
      --output text) || fail "cannot read $NEW_OBS_TABLE while pre-warming it"
    [[ $(tr '\t' '\n' <<<"$states" | sort -u) == ACTIVE ]]
  }
  expect_stage observations
  # One change at a time: a table being updated refuses the next update.
  for index in "" bySourceTime byAsset byArchivePending; do
    wait_until "pre-warming to settle" 10800 settled
    if [[ -z "$index" ]]; then
      aws dynamodb update-table --region "$REGION" --table-name "$NEW_OBS_TABLE" \
        --warm-throughput "WriteUnitsPerSecond=$units" >/dev/null || fail "cannot pre-warm $NEW_OBS_TABLE"
    else
      aws dynamodb update-table --region "$REGION" --table-name "$NEW_OBS_TABLE" --global-secondary-index-updates \
        "$(jq -cn --arg i "$index" --argjson u "$units" '[{Update: {IndexName: $i, WarmThroughput: {WriteUnitsPerSecond: $u}}}]')" \
        >/dev/null || fail "cannot pre-warm $NEW_OBS_TABLE's index $index"
    fi
    sleep 5
  done
  wait_until "pre-warming to settle" 10800 settled
  mark warmed
fi

# ---- 2b. The decision-archive sweep, stopped by the observations-stage deploy, has finished any
# run it started before: from here on no decision copy lands while the runner reads the evidence.
if ! done_step archive-stopped; then
  function_name DecisionArchiveFunctionName "decision-archive sweep"
  long_runner_quiet "$FUNCTION_NAME" "decision-archive sweep" "$ARCHIVE_RUN_SECONDS" "the observations-stage deploy" stopped
  mark archive-stopped
fi

# ---- 3. The control copy, from a point-in-time recovery after the freeze.
if ! done_step copied; then
  source=$CONTROL_SOURCE
  if [[ -z "$source" ]]; then
    # An earlier attempt's table is used again only on proof that this run made it.
    source=$(scratch_name) || { scratch_record; fail "$SCRATCH_WHY"; }
    if [[ -n "$source" ]]; then
      scratch_mine && rc=0 || rc=$?
      [[ $rc -ne 2 ]] || fail "$SCRATCH_WHY"
      if [[ $rc -eq 1 || $rc -eq 3 ]]; then
        echo "restore: $SCRATCH_WHY; it is left alone, and another recovery made"
        scratch_disown || fail "$SCRATCH_WHY"
        source=''
      fi
    fi
    if [[ -z "$source" ]]; then
      frozen=$(scratch_epoch "$(cat "$STATE/frozen-at" 2>/dev/null)") || fail "cannot read when the freeze was deployed ($STATE/frozen-at)"
      # Recover from a moment after the freeze, so the copy holds every configuration change.
      RECOVER_TO=''
      past_freeze() {
        local latest
        latest=$(aws dynamodb describe-continuous-backups --region "$REGION" --table-name "$LIVE_CTL_TABLE" \
          --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.LatestRestorableDateTime' --output text) ||
          fail "cannot read $LIVE_CTL_TABLE's point-in-time recovery"
        RECOVER_TO=$(scratch_epoch "$latest") || fail "$LIVE_CTL_TABLE reports no restorable time ($latest)"
        ((RECOVER_TO > frozen))
      }
      wait_until "point-in-time recovery to pass the freeze" 1800 past_freeze
      expect_stage observations # after that wait, however long it was
      sse=()
      key=$(aws dynamodb describe-table --region "$REGION" --table-name "$LIVE_CTL_TABLE" \
        --query 'Table.SSEDescription.KMSMasterKeyArn' --output text) || fail "cannot read $LIVE_CTL_TABLE's encryption"
      [[ -n "$key" && "$key" != None ]] && sse=(--sse-specification-override "Enabled=true,SSEType=KMS,KMSMasterKeyId=$key")
      scratch_request "$LIVE_CTL_TABLE" "$RECOVER_TO" "${sse[@]}" || fail "$SCRATCH_WHY"
      source=$(scratch_name)
      echo "restore: recovering $LIVE_CTL_TABLE into $source"
    fi
    scratch_ready() {
      local rc
      scratch_mine active && return 0 || rc=$?
      [[ $rc -eq 4 ]] || fail "$SCRATCH_WHY"
      return 1
    }
    # A recovery takes longer the larger the table; the control table is small.
    wait_until "the recovery of $source" 21600 scratch_ready
    expect_stage observations # the recovery can take hours
    # Tagged, since no stack owns it: it is a full copy of the control data until deleted.
    scratch_tag || fail "$SCRATCH_WHY"
  fi
  [[ "$source" != "$NEW_CTL_TABLE" ]] || die "--control-source is the fresh control table"
  BUCKET=$(output storage EvidenceBucketName) && [[ -n "$BUCKET" ]] || fail "cannot read EvidenceBucketName"
  expect_stage observations
  # The copy names the table, so it is proven once more, last of all.
  [[ -n "$CONTROL_SOURCE" ]] || scratch_mine active || fail "$SCRATCH_WHY"
  (cd "$ROOT" && pnpm -s --filter @muster/backend exec tsx src/rebuild/control-copy-cli.ts \
    "$REGION" "$STATE/observations.json" "$source" "$BUCKET" "$ACCOUNT" "$RUN_ID") > "$STATE/copy.json" ||
    fail "the control copy failed or was refused: $(head -c 600 "$STATE/copy.json")"
  echo "restore: control copied from $source"
  mark copied
fi

# ---- 4. The observations stage.
if ! done_step observations-stage; then
  expect_stage observations
  bash "$ROOT/scripts/rebuild.sh" "$STATE/observations.json" --run-id "$RUN_ID" --confirm --state "$STATE"
  rc=$?
  [[ $rc -eq 3 ]] || stop_or_fail "the observations stage did not finish (rebuild.sh exit $rc)"
  mark observations-stage
fi

# ---- 5. The inventory stage, only once the run is waiting for it.
if ! done_step inventory-deployed; then
  summary=$(run_status) || fail "cannot read run $RUN_ID's record in $NEW_CTL_TABLE, or it is not this run's own"
  [[ $(jq -r '.stopped == null' <<<"$summary") == true ]] || stop_or_fail "run $RUN_ID stopped: $(jq -c .stopped <<<"$summary")"
  # Exactly as the observations stage leaves it: at the next stage's first phase, the target still
  # unclaimed. Also when that deploy was begun before: nothing of the inventory stage runs until
  # this step is recorded.
  [[ $(jq -r '.phase == "identity" and .claimed == false' <<<"$summary") == true ]] ||
    fail "run $RUN_ID is not waiting for the inventory stage: $(jq -c '{phase, awaiting, claimed}' <<<"$summary")"
  deploy inventory observations
  mark inventory-deployed
fi

# ---- 6. The inventory phases and the verification.
if ! done_step inventory-stage; then
  expect_stage inventory
  bash "$ROOT/scripts/rebuild.sh" "$STATE/inventory.json" --run-id "$RUN_ID" --confirm --state "$STATE" ||
    stop_or_fail "the inventory stage did not finish"
  mark inventory-stage
fi
if [[ "$UNTIL" == inventory ]]; then
  echo "restore: the inventory stage is done; stopping before the switch, as --until asked"
  exit 0
fi

# ---- 7. The switch.
if ! done_step switched; then
  summary=$(run_status) || fail "cannot read run $RUN_ID's record in $NEW_CTL_TABLE, or it is not this run's own"
  [[ $(jq -r .done <<<"$summary") == true ]] || stop_or_fail "run $RUN_ID is not done: $(jq -c '{phase, stopped}' <<<"$summary")"
  deploy switch inventory
  mark switched
fi
echo "restore: switched. The deployment now runs on the configuration in $STATE/switch.json."
# What the operator asked for after the switch and did not get: the run then ends with exit 1.
UNFINISHED=()
# replace_own: put switch.json in the place of the operator's file, whole or not at all, with the
# file's own permissions.
replace_own() {
  local target new
  target=$(realpath -e "$OWN") && new=$(mktemp "$target.XXXXXX") || return 1
  cp -p "$target" "$new" && cat "$STATE/switch.json" > "$new" && cmp -s "$STATE/switch.json" "$new" && mv "$new" "$target" && return 0
  rm -f "$new"
  return 1
}
# Never under --yes: the operator's own file changes only on an answer. The file names the
# deployment's account, region and ARNs, so it is kept privately (INV-S2), never committed.
private="keep it with your private configuration, never in a public repository"
if [[ $UPDATED -eq 1 ]]; then
  echo "restore: $OWN is that configuration already; $private"
elif [[ $YES -eq 1 ]] || ! ask "write it over $OWN?"; then
  [[ $YES -eq 1 ]] || expect_stage switch # as below
  echo "restore: copy $STATE/switch.json over $OWN yourself before the next deploy; $private"
else
  # However long the answer took, another restore can have switched meanwhile, and this switch.json
  # would then name tables that are no longer live.
  expect_stage switch
  # Byte for byte, so no edit (one made while the question waited, or a change of layout only) is
  # overwritten. 1 is a difference; anything higher, a file that could not be read.
  cmp -s "$STATE/original.json" "$OWN" 2>/dev/null && rc=0 || rc=$?
  if [[ $rc -eq 1 ]]; then
    echo "restore: $OWN changed since this run started, so it is left as it is; merge $STATE/switch.json into it yourself before the next deploy; $private"
  elif [[ $rc -eq 0 ]] && replace_own; then
    echo "restore: $OWN updated; $private"
  else
    UNFINISHED+=("$OWN could not be updated: copy $STATE/switch.json over it yourself before the next deploy; $private")
  fi
fi
# Only on proof that this run made it, and never a table the operator brought.
if ! name=$(scratch_name); then
  scratch_record
  UNFINISHED+=("$SCRATCH_WHY")
elif [[ -n "$name" && "$name" != "$CONTROL_SOURCE" ]] && ask "delete the scratch table $name?"; then
  if scratch_delete; then echo "restore: $name deleted"; else UNFINISHED+=("$name was not deleted: $SCRATCH_WHY"); fi
fi
if [[ ${#UNFINISHED[@]} -gt 0 ]]; then
  echo "restore: THE SWITCH IS DONE, but not everything after it:" >&2
  printf 'restore:   %s\n' "${UNFINISHED[@]}" >&2
  echo "restore: re-run with --run-id $RUN_ID to try those again" >&2
  exit 1
fi
echo "restore: done. The original tables are kept as retained generations; once you have checked the"
echo "restore: result, remove them from retainedGenerations (with removalPolicy destroy that deletes them)."
