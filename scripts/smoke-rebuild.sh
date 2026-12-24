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
#   make smoke                                                  # quick smoke, then this
#   scripts/deploy.sh path/to/config.json run smoke-rebuild.sh  # another deployment configuration
#   scripts/deploy.sh path/to/config.json run smoke-rebuild.sh --preflight
#                                                # only the read-only checks; changes nothing
#
# Safety:
#   - dev or test only, unless SMOKE_CONFIRM names the environment.
#   - Refuses unless the configuration has processing.enabled, is not already paused, has no
#     rebuild enabled, and is what is deployed: this installation's stacks, by their tags, with the
#     same table generations, running and without a runner. It never edits your configuration
#     file: the paused deployment uses a temporary copy.
#   - The original configuration is deployed again on success, failure and Ctrl-C, so the
#     pipeline is never left paused. It first waits for any interrupted deploy to finish, ignores
#     further Ctrl-C while restoring, and retries; if it still fails, it says how to finish by hand.
#     It goes back only over this cycle's own work: if another deploy changed the stacks meanwhile,
#     it stops and says so.
#   - The live inventory table is never written. The rebuild fills a fresh table, which the final
#     deploy deletes (removalPolicy destroy) or leaves for you to delete (retain).
#
# Exit codes: 0 every check passed and the original configuration is back, 1 a check or the
# restore failed, 2 usage, setup, or a safety refusal (nothing was changed).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/log-names.sh
source "$ROOT/scripts/log-names.sh" || exit 2
# shellcheck source=scripts/installation.sh
source "$ROOT/scripts/installation.sh" || exit 2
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
# The file to name in messages: deploy.sh passes a checked copy, and your own file's name.
CONFIG_FILE=$(installation_own_file "$CONFIG")
# One private copy, checked first and then used for the rest of the run: editing the file meanwhile
# changes nothing here, the final deploy of it included.
TMP=$(mktemp -d) && [[ -n $TMP && -d $TMP && $TMP != / ]] || { echo "smoke-rebuild: cannot create a temporary directory" >&2; exit 1; }
trap 'rm -rf "$TMP"' EXIT
cp "$CONFIG" "$TMP/original.json" || die "cannot read $CONFIG_FILE"
CONFIG="$TMP/original.json"
# Both of these come before this checkout's code runs, the configuration's own reader included.
ENVIRONMENT=$(jq -er .environment "$CONFIG" 2>/dev/null) || die "$CONFIG_FILE is not valid: it has no environment"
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
  die "$CONFIG_FILE is a checked configuration (INV-DEP1): run this as scripts/deploy.sh $CONFIG_FILE run $(basename "${BASH_SOURCE[0]}") ..."
fi
installation_config "$CONFIG" "$TMP/config.json" || die "$CONFIG_FILE is not valid: $INSTALLATION_WHY"
CONFIG="$TMP/config.json"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG_FILE has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG_FILE has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG_FILE has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG_FILE has no account"
[[ $(jq -r '.processing.enabled // false' "$CONFIG") == true ]] || die "$CONFIG_FILE does not have processing.enabled; there is nothing to rebuild"
[[ $(jq -r '.processing.paused // false' "$CONFIG") != true ]] || die "$CONFIG_FILE already pauses processing; deploy it unpaused first"
[[ $(jq -r '.rebuild.enabled // false' "$CONFIG") != true ]] || die "$CONFIG_FILE already enables a rebuild; finish or remove it first"
# Every AWS call here follows the deployment's endpoint policy.
[[ $(jq -r '.fipsEndpoints // false' "$CONFIG") == true ]] && export AWS_USE_FIPS_ENDPOINT=true
CALLER=$(aws sts get-caller-identity --region "$REGION" --query Account --output text) || die "no AWS credentials"
[[ "$CALLER" == "$ACCOUNT" ]] || die "your credentials are for account $CALLER, but $CONFIG_FILE is for $ACCOUNT"
LIVE_GEN=$(jq -r '.inventory.tableGeneration // 1' "$CONFIG")
TARGET_GEN=$(jq -r '[.inventory.tableGeneration // 1, (.inventory.retainedGenerations // [])[]] | max + 1' "$CONFIG")
LIVE=$(installation_table inventory "$LIVE_GEN")
TARGET=$(installation_table inventory "$TARGET_GEN")
# The stacks must be this installation's, and the configuration what is deployed, for all three
# table families, because the paused deploy below redeploys the whole storage stack from this file.
# A stale file (one from before a switch to a new generation, say) would otherwise drop a live table
# under removalPolicy destroy, or choose the live inventory table as "the next one" and call it a
# leftover.
STORAGE="$PREFIX-$ENVIRONMENT-storage"
installation_at "$TMP" config && at=0 || at=$?
[[ $at -ne 2 ]] || die "every stack must be readable and this installation's, with no deploy under way (above); nothing was changed"
if [[ $at -ne 0 ]]; then
  echo "smoke-rebuild: $CONFIG_FILE is not what is deployed:" >&2
  sed 's/^/smoke-rebuild:   /' <<<"$INSTALLATION_WHY" >&2
  die "bring the configuration up to date (or finish the rebuild or restore under way) before a rebuild; nothing was changed"
fi
# From here on, only these very stacks.
INSTALLATION_IDS=$(jq -c .ids <<<"$INSTALLATION_NOW")
STORAGE_ID=$(jq -r .ids.storage <<<"$INSTALLATION_NOW")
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
elif ! aws_missing DescribeTable ResourceNotFoundException "$TARGET" "$left"; then
  die "cannot tell whether $TARGET exists: ${left:0:160}"
fi
RUNNER_LOGS="$(log_group rebuild)"
# Counts use JSON output: with text output the CLI applies the query to each page, so a count
# would print once per page.
left=$(aws logs describe-log-groups --region "$REGION" --log-group-name-prefix "$RUNNER_LOGS" \
  --query "length(logGroups[?logGroupName=='$RUNNER_LOGS'])" --output json) || die "cannot list the log groups"
if [[ "$left" != 0 ]]; then
  if PROCESSING=$(installation_stack processing) && PROCESSING_ID=$(stack_id "$PROCESSING") &&
    tags=$(aws logs list-tags-log-group --region "$REGION" --log-group-name "$RUNNER_LOGS" \
      --query "[tags.\"aws:cloudformation:stack-id\", tags.\"aws:cloudformation:logical-id\"]" --output text); then
    read -r tag_stack tag_logical <<<"$tags"
    # Made by this stack's runner, and no longer in the stack: a half-finished deploy can leave the
    # runner deployed, and then its log group is not a leftover at all.
    if ! in_stack=$(aws cloudformation list-stack-resources --region "$REGION" --stack-name "$PROCESSING_ID" \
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
# Four shards: enough to prove the parallel runner, light on a small deployment.
jq --argjson g "$TARGET_GEN" '.processing.paused = true | .rebuild = ((.rebuild // {}) + {enabled: true, targetGeneration: $g, shards: (.rebuild.shards // 4)})' \
  "$CONFIG" > "$TMP/paused.json" || die "cannot write the paused configuration"

# made NAME: synthesize $TMP/NAME.json, once, into $TMP/NAME.out. Before the last check of what is
# deployed, so that nothing slow comes between that check and the deploy.
made() {
  [[ ! -e "$TMP/$1.made" ]] || return 0
  (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$TMP/$1.json" pnpm -s cdk synth --quiet --output "$TMP/$1.out") > "$TMP/deploy.log" 2>&1 &&
    : > "$TMP/$1.made"
}
deploy() { # deploy NAME: that result, storage and processing only; the other stacks do not change
  (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$TMP/$1.json" pnpm -s cdk deploy "${STACKS[@]}" --exclusively \
    --app "$TMP/$1.out" --require-approval never --progress events) > "$TMP/deploy.log" 2>&1
}

# gone CHECK OPERATION ERROR NAME COMMAND...: pass when the read fails with that operation's own answer
# that NAME does not exist; any other failure (denied, throttled, another call's) proves nothing.
gone() {
  local name=$1 operation=$2 error=$3 of=$4 out
  shift 4
  if out=$("$@" 2>&1); then
    check "$name" failed "it still exists"
  elif aws_missing "$operation" "$error" "$of" "$out"; then
    check "$name" ok
  else
    check "$name" failed "could not tell: ${out:0:160}"
  fi
}

restore() {
  local attempt at table_status state reserved worker
  local -a stages=(config paused) # what this cycle's own deploys may have left, in order
  echo "--- restore: deploy $CONFIG_FILE again"
  for attempt in 1 2 3; do
    installation_wait storage processing || echo "smoke-rebuild: the stacks are still busy after 30 minutes" >&2
    # Only over this cycle's own work: deploying the original over anything else could drop it.
    made config || echo "smoke-rebuild: the original configuration could not be synthesized" >&2
    installation_at "$TMP" "${stages[@]}" && at=0 || at=$?
    if [[ $at -eq 1 ]]; then
      check "the deployment is still where this cycle left it" failed "${INSTALLATION_WHY//$'\n'/; }"
      echo "smoke-rebuild: another deploy, or another run, changed the deployment, so NOTHING WAS PUT BACK." >&2
      echo "smoke-rebuild: PROCESSING MAY STILL BE PAUSED. Find out what changed it first." >&2
      return 1
    fi
    if [[ $at -eq 0 && -e "$TMP/config.made" ]]; then
      stages=(config paused config) # from here on the stacks may be part way back
      if deploy config; then
        check "the original configuration is deployed again" ok
        break
      fi
    fi
    if [[ $attempt -eq 3 ]]; then
      check "the original configuration is deployed again" failed "see the messages above and the cdk output below"
      tail -40 "$TMP/deploy.log"
      echo "smoke-rebuild: PROCESSING MAY STILL BE PAUSED. Finish by hand (it is refused first, with the --allow for $TARGET to add):" >&2
      echo "  scripts/deploy.sh $CONFIG_FILE deploy ${STACKS[*]} --exclusively" >&2
      return 1
    fi
    echo "smoke-rebuild: the restore deploy failed (attempt $attempt); retrying once the stacks settle" >&2
  done
  installation_wait storage processing || echo "smoke-rebuild: the stacks are still busy after 30 minutes" >&2
  installation_at "$TMP" config && check "what is deployed is the original configuration" ok ||
    check "what is deployed is the original configuration" failed "${INSTALLATION_WHY//$'\n'/; }"
  gone "the rebuild function is gone" GetFunction ResourceNotFoundException "$PREFIX-$ENVIRONMENT-rebuild" \
    aws lambda get-function --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-rebuild"
  [[ -n "$REBUILD_ROLE" ]] && gone "the rebuild role is gone" GetRole NoSuchEntity "$REBUILD_ROLE" aws iam get-role --role-name "$REBUILD_ROLE"
  if [[ $(jq -r .removalPolicy "$CONFIG") == destroy ]]; then
    if table_status=$(aws dynamodb describe-table --region "$REGION" --table-name "$TARGET" \
      --query Table.TableStatus --output text 2>&1); then
      [[ "$table_status" == DELETING ]] && check "the target table $TARGET is deleted, or on its way" ok ||
        check "the target table $TARGET is deleted" failed "it is $table_status"
    else
      aws_missing DescribeTable ResourceNotFoundException "$TARGET" "$table_status" && check "the target table $TARGET is deleted" ok ||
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
  local before=$FAIL
  if [[ $PAUSED -eq 1 ]]; then restore || status=1; fi
  echo
  echo "smoke-rebuild: $PASS passed, $FAIL failed"
  # A refusal before anything was paused stays a refusal.
  [[ $FAIL -eq 0 && $status -eq 0 ]] || [[ $FAIL -eq 0 && $status -eq 2 && $PAUSED -eq 0 ]] || status=1
  if [[ $FAIL -eq $before ]]; then
    rm -rf "$TMP"
  else
    echo "smoke-rebuild: putting the original back is not complete. This cycle's configurations and logs are kept in $TMP; delete that folder once it is." >&2
  fi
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
made paused || { tail -40 "$TMP/deploy.log"; die "the paused configuration could not be synthesized; nothing was changed"; }
# Read again: the checks, the web build and the synthesis above take minutes, and a switch that came
# in meanwhile would be undone by this deploy, its live tables with it.
installation_at "$TMP" config ||
  die "what is deployed changed since the first check, or cannot be read again: ${INSTALLATION_WHY:-(above)}; nothing was changed"
PAUSED=1
if deploy paused; then
  check "deployed paused, with the runner and $TARGET" ok
  # Paused, the decision-archive sweep keeps running: the rebuild waits for it to drain the
  # decision shards (ADR-0017 section 13, step 3).
  sweep_runs "decisionarchive" "decision-archive" "the decision-archive sweep keeps running while paused"
  PROCESSING=$(installation_stack processing) && REBUILD_ROLE=$(stack_output "$PROCESSING" RebuildRoleName)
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
