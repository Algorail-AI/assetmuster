#!/usr/bin/env bash
# Smoke test the repair rebuild's whole cycle in a deployed environment (ADR-0017 section 13):
#
#   1. deploy with the pipeline paused and the rebuild runner enabled, into a fresh generation;
#   2. prove the rebuild role's permissions live (scripts/verify-archiver-iam.sh);
#   3. run the rebuild (scripts/rebuild.sh), which waits out the 15-minute quiesce;
#   4. compare the rebuilt table with the live one;
#   5. deploy the original configuration again, and check the runner, its role and the target
#      table are gone and the pipeline is running.
#
# NETWORK: yes, and it DEPLOYS: CloudFormation, Lambda, IAM, DynamoDB, S3, CloudWatch, STS, with
# the AWS credentials in your environment (the same ones `cdk deploy` uses). Takes about 25 to 35
# minutes, mostly the quiesce wait and two deploys.
#
#   make smoke                                     # quick smoke, then this
#   scripts/smoke-rebuild.sh path/to/config.json   # another deployment configuration
#   scripts/smoke-rebuild.sh --preflight [config]  # only the read-only checks; changes nothing
#
# Safety:
#   - dev or test only, unless SMOKE_CONFIRM names the environment.
#   - Refuses unless the configuration has processing.enabled, is not already paused, and has no
#     rebuild enabled. It never edits your configuration file: the paused deployment uses a
#     temporary copy.
#   - The original configuration is deployed again on success, failure and Ctrl-C, so the
#     pipeline is never left paused. It first waits for any interrupted deploy to finish, ignores
#     further Ctrl-C while restoring, and retries; if it still fails, it says how to finish by hand.
#   - The live inventory table is never written. The rebuild fills a fresh table, which the final
#     deploy deletes (removalPolicy destroy) or leaves for you to delete (retain).
#
# Exit codes: 0 every check passed and the original configuration is back, 1 a check or the
# restore failed, 2 usage, setup, or a safety refusal (nothing was changed).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/log-names.sh
source "$ROOT/scripts/log-names.sh" || exit 2
PASS=0
FAIL=0
PAUSED=0 # 1 once the paused deployment may have started
REBUILD_ROLE="" # the runner's role, once deployed; the restore checks it is gone
TMP=""

die() {
  echo "smoke-rebuild: $*" >&2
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

PREFLIGHT=0
[[ "${1:-}" == --preflight ]] && { PREFLIGHT=1; shift; }
CONFIG=$(realpath "${1:-${MUSTER_CONFIG:-$ROOT/infrastructure/config/dev.json}}" 2>/dev/null) || die "no deployment configuration"
for tool in aws jq pnpm; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG"
CONFIG_SUM=$(cksum < "$CONFIG")
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG has no account"
case "$ENVIRONMENT" in
  dev | test) ;;
  *) [[ "${SMOKE_CONFIRM:-}" == "$ENVIRONMENT" ]] ||
    die "refusing environment '$ENVIRONMENT'; it deploys and pauses processing. Set SMOKE_CONFIRM=$ENVIRONMENT to proceed."
    # Asked here, before anything is paused, rather than by the verifier halfway through.
    [[ "${VERIFY_CONFIRM:-}" == "$ENVIRONMENT" ]] ||
      die "refusing environment '$ENVIRONMENT'; the cycle runs the live permission checks (scripts/verify-archiver-iam.sh), which also need VERIFY_CONFIRM=$ENVIRONMENT" ;;
esac
# INV-DEP1: a checked configuration (anything but environment dev or test with removalPolicy
# destroy) runs only from the fresh copy of a commit on main that scripts/deploy.sh prepares, for
# the repository this configuration names (one derived from it, as smoke-restore.sh makes,
# included).
if ! jq -e '(.environment == "dev" or .environment == "test") and .removalPolicy == "destroy"' "$CONFIG" >/dev/null &&
  [[ "${MUSTER_DEPLOY_ROOT:-}" != "$(cd "$ROOT" && pwd -P)" || -z "${MUSTER_DEPLOY_REPOSITORY:-}" ||
    "$(jq -r 'if (.deployRepository | type) == "string" then .deployRepository else "" end' "$CONFIG")" != "$MUSTER_DEPLOY_REPOSITORY" ]]; then
  die "$CONFIG is a checked configuration (INV-DEP1): run this as scripts/deploy.sh $CONFIG run $(basename "${BASH_SOURCE[0]}") ..."
fi
[[ $(jq -r '.processing.enabled // false' "$CONFIG") == true ]] || die "$CONFIG does not have processing.enabled; there is nothing to rebuild"
[[ $(jq -r '.processing.paused // false' "$CONFIG") != true ]] || die "$CONFIG already pauses processing; deploy it unpaused first"
[[ $(jq -r '.rebuild.enabled // false' "$CONFIG") != true ]] || die "$CONFIG already enables a rebuild; finish or remove it first"
CALLER=$(aws sts get-caller-identity --region "$REGION" --query Account --output text) || die "no AWS credentials"
[[ "$CALLER" == "$ACCOUNT" ]] || die "your credentials are for account $CALLER, but $CONFIG is for $ACCOUNT"
LIVE_GEN=$(jq -r '.inventory.tableGeneration // 1' "$CONFIG")
TARGET_GEN=$(jq -r '[.inventory.tableGeneration // 1, (.inventory.retainedGenerations // [])[]] | max + 1' "$CONFIG")
LIVE="$PREFIX-$ENVIRONMENT-inventory-g$LIVE_GEN"
TARGET="$PREFIX-$ENVIRONMENT-inventory-g$TARGET_GEN"
# The configuration's generations must be the deployed ones, for all three table families, because
# the paused deploy below redeploys the whole storage stack from this file. A stale file (one from
# before a switch to a new generation, say) would otherwise drop a live table under removalPolicy
# destroy, or choose the live inventory table as "the next one" and call it a leftover.
STORAGE="$PREFIX-$ENVIRONMENT-storage"
STACK_TABLES=$(aws cloudformation list-stack-resources --region "$REGION" --stack-name "$STORAGE" \
  --query "StackResourceSummaries[?ResourceType=='AWS::DynamoDB::Table'].PhysicalResourceId" --output text) ||
  die "cannot list the tables of stack $STORAGE"
STORAGE_OUTPUTS=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STORAGE" \
  --query "Stacks[0].[StackId, Outputs[?OutputKey=='ObservationsTableName'].OutputValue | [0], Outputs[?OutputKey=='ControlTableName'].OutputValue | [0], Outputs[?OutputKey=='InventoryTableName'].OutputValue | [0]]" \
  --output text) || die "cannot read stack $STORAGE"
read -r STORAGE_ID LIVE_OBSERVATIONS LIVE_CONTROL LIVE_INVENTORY <<<"$STORAGE_OUTPUTS"
[[ "$STORAGE_ID" == arn:* ]] || die "cannot read the id of stack $STORAGE"
# gens FAMILY: the generations of FAMILY's tables in the stack. Generation 1 of observations and
# control keeps the bare name; every inventory table, and later generations, end in -gN.
gens() {
  tr '\t' '\n' <<<"$STACK_TABLES" | awk -v b="$PREFIX-$ENVIRONMENT-$1" -v family="$1" '
    $0 == b && family != "inventory" { print 1; next }
    index($0, b "-g") == 1 { s = substr($0, length(b) + 3); if (s ~ /^[0-9]+$/) print s }' | sort -n | paste -sd' '
}
# name FAMILY GENERATION: that table's name, as infrastructure/lib/config.ts makes it.
name() { [[ "$1" != inventory && "$2" == 1 ]] && echo "$PREFIX-$ENVIRONMENT-$1" || echo "$PREFIX-$ENVIRONMENT-$1-g$2"; }
for family in observations control inventory; do
  deployed=$(gens "$family")
  configured=$(jq -r --arg f "$family" '[.[$f].tableGeneration // 1, (.[$f].retainedGenerations // [])[]] | sort | map(tostring) | join(" ")' "$CONFIG")
  [[ "$deployed" == "$configured" ]] ||
    die "$CONFIG names $family generations [$configured], but stack $STORAGE has [$deployed]; bring the configuration up to date before a rebuild"
  live=$(name "$family" "$(jq -r --arg f "$family" '.[$f].tableGeneration // 1' "$CONFIG")")
  case "$family" in observations) actual=$LIVE_OBSERVATIONS ;; control) actual=$LIVE_CONTROL ;; *) actual=$LIVE_INVENTORY ;; esac
  [[ "$actual" == "$live" ]] ||
    die "$CONFIG says the live $family table is $live, but the deployed one is $actual; bring the configuration up to date before a rebuild"
done
DEPLOYED_GENS=$(gens inventory)
# Under removalPolicy retain, an earlier cycle leaves its target table and the runner's log group
# behind, and this cycle would collide with both. Refuse before pausing anything. Something is
# called a leftover only on positive proof that an earlier rebuild of this deployment made it:
# the table's muster:rebuild-target and muster:stack-id tags (lib/storage-stack.ts), the log
# group's CloudFormation tags. Anything else with the same name is not ours to delete.
LEFT_BEHIND="docs/operations/deployment.md, \"Rebuilding the inventory\", says how to confirm and delete it"
NOT_OURS="find out what it is: this script will not call it a leftover"
# Each resource is judged on its own proof, and both are reported before the run stops, so a
# proven table never stands in for an unproven log group, or the other way round.
LEFTOVERS=()
if left=$(aws dynamodb describe-table --region "$REGION" --table-name "$TARGET" --query Table.TableArn --output text 2>&1); then
  if tags=$(aws dynamodb list-tags-of-resource --region "$REGION" --resource-arn "$left" \
    --query "[Tags[?Key=='muster:rebuild-target'].Value | [0], Tags[?Key=='muster:stack-id'].Value | [0]]" --output text); then
    read -r tag_target tag_stack <<<"$tags"
    if [[ "$tag_target" == "g$TARGET_GEN" && "$tag_stack" == "$STORAGE_ID" ]]; then
      LEFTOVERS+=("table $TARGET: its tags show it was the target of an earlier, discarded rebuild of this deployment; delete it ($LEFT_BEHIND)")
    else
      LEFTOVERS+=("table $TARGET exists outside stack $STORAGE without the tags an earlier rebuild of this deployment leaves; $NOT_OURS")
    fi
  else
    LEFTOVERS+=("table $TARGET exists, and its tags cannot be read; $NOT_OURS")
  fi
elif ! grep -q ResourceNotFoundException <<<"$left"; then
  die "cannot tell whether $TARGET exists: ${left:0:160}"
fi
RUNNER_LOGS="$(log_group rebuild)"
# Counts use JSON output: with text output the CLI applies the query to each page, so a count
# would print once per page.
left=$(aws logs describe-log-groups --region "$REGION" --log-group-name-prefix "$RUNNER_LOGS" \
  --query "length(logGroups[?logGroupName=='$RUNNER_LOGS'])" --output json) || die "cannot list the log groups"
if [[ "$left" != 0 ]]; then
  if PROCESSING_ID=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-processing" \
      --query 'Stacks[0].StackId' --output text) &&
    tags=$(aws logs list-tags-log-group --region "$REGION" --log-group-name "$RUNNER_LOGS" \
      --query "[tags.\"aws:cloudformation:stack-id\", tags.\"aws:cloudformation:logical-id\"]" --output text); then
    read -r tag_stack tag_logical <<<"$tags"
    # Made by this stack's runner, and no longer in the stack: a half-finished deploy can leave the
    # runner deployed, and then its log group is not a leftover at all.
    if ! in_stack=$(aws cloudformation list-stack-resources --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-processing" \
      --query "length(StackResourceSummaries[?ResourceType=='AWS::Logs::LogGroup' && PhysicalResourceId=='$RUNNER_LOGS'])" \
      --output json); then
      LEFTOVERS+=("log group $RUNNER_LOGS exists, and stack $PREFIX-$ENVIRONMENT-processing cannot be listed; $NOT_OURS")
    elif [[ "$in_stack" != 0 ]]; then
      LEFTOVERS+=("log group $RUNNER_LOGS still belongs to stack $PREFIX-$ENVIRONMENT-processing (a rebuild runner is deployed); finish or roll back that deploy first")
    elif [[ "$tag_stack" == "$PROCESSING_ID" && "$tag_logical" == RebuildLogs* ]]; then
      LEFTOVERS+=("log group $RUNNER_LOGS: its tags show an earlier rebuild of this deployment left it; delete it ($LEFT_BEHIND)")
    else
      LEFTOVERS+=("log group $RUNNER_LOGS exists without the tags an earlier rebuild of this deployment leaves; $NOT_OURS")
    fi
  else
    LEFTOVERS+=("log group $RUNNER_LOGS exists, and its owner cannot be read; $NOT_OURS")
  fi
fi
if [[ ${#LEFTOVERS[@]} -gt 0 ]]; then
  printf 'smoke-rebuild: %s\n' "${LEFTOVERS[@]}" >&2
  die "an earlier cycle's resources are in the way (above); nothing was changed"
fi
if [[ $PREFLIGHT -eq 1 ]]; then
  echo "smoke-rebuild: preflight passed: the configuration matches every deployed table generation; a cycle would rebuild $LIVE into $TARGET"
  exit 0
fi
STACKS=("$PREFIX-$ENVIRONMENT-storage" "$PREFIX-$ENVIRONMENT-processing")
RUN_ID="smoke-$(date -u +%Y%m%d%H%M%S)"
TMP=$(mktemp -d) || { echo "smoke-rebuild: cannot create a temporary directory" >&2; exit 1; }
# The configuration as checked above, kept for the rest of the run: editing the file meanwhile
# changes nothing here, the final deploy of it included.
CONFIG_FILE=$CONFIG
if ! cp "$CONFIG" "$TMP/config.json" || [[ $(cksum < "$TMP/config.json") != "$CONFIG_SUM" ]]; then
  rm -rf "$TMP"; die "$CONFIG_FILE changed while it was being checked; run again"
fi
CONFIG="$TMP/config.json"
# Four shards: enough to prove the parallel runner, light on a small deployment.
jq --argjson g "$TARGET_GEN" '.processing.paused = true | .rebuild = ((.rebuild // {}) + {enabled: true, targetGeneration: $g, shards: (.rebuild.shards // 4)})' \
  "$CONFIG" > "$TMP/paused.json" || die "cannot write the paused configuration"

deploy() { # deploy CONFIG: storage and processing only; the other stacks do not change
  (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$1" pnpm -s cdk deploy "${STACKS[@]}" --exclusively \
    --require-approval never --progress events) > "$TMP/deploy.log" 2>&1
}

# settle: wait until neither stack has an operation in progress (an interrupted `cdk deploy`
# leaves CloudFormation finishing its update on its own). Up to 30 minutes.
settle() {
  local stack st
  for _ in $(seq 1 180); do
    local busy=0
    for stack in "${STACKS[@]}"; do
      st=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$stack" \
        --query 'Stacks[0].StackStatus' --output text 2>/dev/null) || st=UNKNOWN
      [[ "$st" == *_IN_PROGRESS ]] && busy=1
    done
    [[ $busy -eq 0 ]] && return 0
    sleep 10
  done
  return 1
}

# gone NAME COMMAND...: pass when the read fails with the service's own not-found error only;
# any other failure (denied, throttled) proves nothing.
gone() {
  local name=$1 out
  shift
  if out=$("$@" 2>&1); then
    check "$name" failed "it still exists"
  elif grep -qE 'ResourceNotFoundException|NoSuchEntity' <<<"$out"; then
    check "$name" ok
  else
    check "$name" failed "could not tell: ${out:0:160}"
  fi
}

restore() {
  local attempt table_status state reserved worker
  echo "--- restore: deploy $CONFIG_FILE again"
  for attempt in 1 2 3; do
    settle || echo "smoke-rebuild: the stacks are still busy after 30 minutes" >&2
    if deploy "$CONFIG"; then
      check "the original configuration is deployed again" ok
      break
    fi
    if [[ $attempt -eq 3 ]]; then
      check "the original configuration is deployed again" failed "see the cdk output below"
      tail -40 "$TMP/deploy.log"
      echo "smoke-rebuild: PROCESSING MAY STILL BE PAUSED. Finish by hand:" >&2
      echo "  scripts/deploy.sh $CONFIG_FILE deploy ${STACKS[*]} --exclusively" >&2
      return 1
    fi
    echo "smoke-rebuild: the restore deploy failed (attempt $attempt); retrying once the stacks settle" >&2
  done
  gone "the rebuild function is gone" \
    aws lambda get-function --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-rebuild"
  [[ -n "$REBUILD_ROLE" ]] && gone "the rebuild role is gone" aws iam get-role --role-name "$REBUILD_ROLE"
  if [[ $(jq -r .removalPolicy "$CONFIG") == destroy ]]; then
    if table_status=$(aws dynamodb describe-table --region "$REGION" --table-name "$TARGET" \
      --query Table.TableStatus --output text 2>&1); then
      [[ "$table_status" == DELETING ]] && check "the target table $TARGET is deleted" ok ||
        check "the target table $TARGET is deleted" failed "it is $table_status"
    else
      grep -q ResourceNotFoundException <<<"$table_status" && check "the target table $TARGET is deleted" ok ||
        check "the target table $TARGET is deleted" failed "could not tell: ${table_status:0:160}"
    fi
  else
    echo "note: removalPolicy is retain, so $TARGET stays; delete it when you no longer need it"
  fi
  worker="$PREFIX-$ENVIRONMENT-processworker"
  state=$(aws lambda list-event-source-mappings --region "$REGION" --function-name "$worker" \
    --query 'EventSourceMappings[0].State' --output text 2>/dev/null)
  [[ "$state" == Enabled || "$state" == Enabling ]] && check "the worker's stream mapping is enabled again" ok ||
    check "the worker's stream mapping is enabled again" failed "it is ${state:-unknown}"
  reserved=$(aws lambda get-function-concurrency --region "$REGION" --function-name "$worker" \
    --query ReservedConcurrentExecutions --output text 2>/dev/null)
  [[ -n "$reserved" && "$reserved" != 0 && "$reserved" != None ]] && check "the worker may run again (reserved concurrency $reserved)" ok ||
    check "the worker may run again" failed "reserved concurrency ${reserved:-unknown}"
  # The to-do and projection sweeps were paused with the worker: one run at a time again, on
  # their schedules. The decision-archive sweep was never paused.
  sweep_runs "todosweep" "todo-sweep" "the to-do sweep may run again"
  sweep_runs "projectionsweep" "projection-sweep" "the projection sweep may run again"
  sweep_runs "decisionarchive" "decision-archive" "the decision-archive sweep is still running"
  return 0
}

# sweep_runs FUNCTION-SUFFIX RULE-SUFFIX CHECK: one run at a time, on its schedule.
sweep_runs() {
  local reserved rule
  reserved=$(aws lambda get-function-concurrency --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-$1" \
    --query ReservedConcurrentExecutions --output text 2>/dev/null)
  rule=$(aws events describe-rule --region "$REGION" --name "$PREFIX-$ENVIRONMENT-$2" --query State --output text 2>/dev/null)
  [[ "$reserved" == 1 && "$rule" == ENABLED ]] && check "$3 (reserved concurrency 1, schedule enabled)" ok ||
    check "$3" failed "reserved concurrency ${reserved:-unknown}, schedule ${rule:-unknown}"
}

on_exit() {
  local status=$?
  # The restore must finish: further interrupts are ignored, by this shell and by cdk.
  trap '' INT TERM
  trap - EXIT
  if [[ $PAUSED -eq 1 ]]; then restore || status=1; fi
  echo
  echo "smoke-rebuild: $PASS passed, $FAIL failed"
  [[ $FAIL -eq 0 && $status -eq 0 ]] || status=1
  rm -rf "$TMP"
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

echo "smoke-rebuild: $PREFIX-$ENVIRONMENT, account $ACCOUNT, $REGION; live $LIVE, target $TARGET (run $RUN_ID)"
# The CDK app synthesizes every stack, the web stack included, which needs the built interface.
if [[ $(jq -r '.web.hosting // false' "$CONFIG") == true && ! -f "$ROOT/frontend/dist/index.html" ]]; then
  pnpm --dir "$ROOT" --filter @muster/frontend -s build > "$TMP/web.log" 2>&1 || die "cannot build the web interface (see make web)"
fi

echo "--- pause processing and enable the rebuild runner"
PAUSED=1
if deploy "$TMP/paused.json"; then
  check "deployed paused, with the runner and $TARGET" ok
  # Paused, the decision-archive sweep keeps running: the rebuild waits for it to drain the
  # decision shards (ADR-0017 section 13, step 3).
  sweep_runs "decisionarchive" "decision-archive" "the decision-archive sweep keeps running while paused"
  REBUILD_ROLE=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-processing" \
    --query "Stacks[0].Outputs[?OutputKey=='RebuildRoleName'].OutputValue" --output text 2>/dev/null)
  [[ "$REBUILD_ROLE" == None ]] && REBUILD_ROLE=""
else
  check "deployed paused, with the runner and $TARGET" failed "see the cdk output below"
  tail -40 "$TMP/deploy.log"
  exit 1
fi

echo "--- the rebuild role's permissions, live"
if bash "$ROOT/scripts/verify-archiver-iam.sh" "$CONFIG" > "$TMP/iam.log" 2>&1; then
  check "live IAM verification, rebuild probes included ($(grep -c '^ok' "$TMP/iam.log") probes)" ok
else
  check "live IAM verification, rebuild probes included" failed "$(grep '^FAIL' "$TMP/iam.log" | head -5 | tr '\n' ' ')"
fi
grep -qE '^(ok|FAIL) +rebuild: its role trusts only Lambda' "$TMP/iam.log" && check "the rebuild probes ran" ok ||
  check "the rebuild probes ran" failed "the verifier did not see the runner"

echo "--- rebuild into $TARGET (waits out the 15-minute quiesce)"
if bash "$ROOT/scripts/rebuild.sh" "$TMP/paused.json" --run-id "$RUN_ID" 2>&1 | tee "$TMP/rebuild.log"; then
  check "the rebuild ran to the end" ok
else
  check "the rebuild ran to the end" failed "$(grep -E 'STOPPED|failed|rebuild:' "$TMP/rebuild.log" | tail -2 | tr '\n' ' ')"
fi

echo "--- compare $LIVE with $TARGET"
pnpm --dir "$ROOT" --filter @muster/backend -s exec tsx src/rebuild/compare-cli.ts "$REGION" "$LIVE" "$TARGET" > "$TMP/compare.json" 2>&1
rc=$?
if [[ $rc -eq 0 ]]; then
  check "the rebuilt inventory equals the live one ($(jq -r '.items.new' "$TMP/compare.json") items, $(jq -r '.olderRules' "$TMP/compare.json") merged under older rules, $(jq -r '.history.copied' "$TMP/compare.json") history items copied)" ok
else
  check "the rebuilt inventory equals the live one" failed "$(jq -c '{differenceCount, differences: .differences[:5]}' "$TMP/compare.json" 2>/dev/null || head -c 300 "$TMP/compare.json")"
fi
# The trap deploys the original configuration again and checks it.
