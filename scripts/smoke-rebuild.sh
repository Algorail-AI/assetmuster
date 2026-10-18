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
#
# Safety:
#   - dev or test only, unless SMOKE_CONFIRM names the environment.
#   - Refuses unless the configuration has processing.enabled, is not already paused, and has no
#     rebuild enabled. It never edits your configuration file: the paused deployment uses a
#     temporary copy.
#   - The original configuration is deployed again on success, failure and Ctrl-C, so the
#     pipeline is never left paused. If that deploy fails, it says so and how to finish by hand.
#   - The live inventory table is never written. The rebuild fills a fresh table, which the final
#     deploy deletes (removalPolicy destroy) or leaves for you to delete (retain).
#
# Exit codes: 0 every check passed and the original configuration is back, 1 a check or the
# restore failed, 2 usage, setup, or a safety refusal (nothing was changed).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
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

CONFIG=$(realpath "${1:-${MUSTER_CONFIG:-$ROOT/infrastructure/config/dev.json}}" 2>/dev/null) || die "no deployment configuration"
for tool in aws jq pnpm; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG has no account"
case "$ENVIRONMENT" in
  dev | test) ;;
  *) [[ "${SMOKE_CONFIRM:-}" == "$ENVIRONMENT" ]] ||
    die "refusing environment '$ENVIRONMENT'; it deploys and pauses processing. Set SMOKE_CONFIRM=$ENVIRONMENT to proceed." ;;
esac
[[ $(jq -r '.processing.enabled // false' "$CONFIG") == true ]] || die "$CONFIG does not have processing.enabled; there is nothing to rebuild"
[[ $(jq -r '.processing.paused // false' "$CONFIG") != true ]] || die "$CONFIG already pauses processing; deploy it unpaused first"
[[ $(jq -r '.rebuild.enabled // false' "$CONFIG") != true ]] || die "$CONFIG already enables a rebuild; finish or remove it first"
CALLER=$(aws sts get-caller-identity --region "$REGION" --query Account --output text) || die "no AWS credentials"
[[ "$CALLER" == "$ACCOUNT" ]] || die "your credentials are for account $CALLER, but $CONFIG is for $ACCOUNT"

LIVE_GEN=$(jq -r '.inventory.tableGeneration // 1' "$CONFIG")
TARGET_GEN=$(jq -r '[.inventory.tableGeneration // 1, (.inventory.retainedGenerations // [])[]] | max + 1' "$CONFIG")
LIVE="$PREFIX-$ENVIRONMENT-inventory-g$LIVE_GEN"
TARGET="$PREFIX-$ENVIRONMENT-inventory-g$TARGET_GEN"
STACKS=("$PREFIX-$ENVIRONMENT-storage" "$PREFIX-$ENVIRONMENT-processing")
RUN_ID="smoke-$(date -u +%Y%m%d%H%M%S)"
TMP=$(mktemp -d)
jq --argjson g "$TARGET_GEN" '.processing.paused = true | .rebuild = ((.rebuild // {}) + {enabled: true, targetGeneration: $g})' \
  "$CONFIG" > "$TMP/paused.json" || die "cannot write the paused configuration"

deploy() { # deploy CONFIG: storage and processing only; the other stacks do not change
  (cd "$ROOT/infrastructure" && MUSTER_CONFIG="$1" pnpm -s cdk deploy "${STACKS[@]}" --exclusively \
    --require-approval never --progress events) > "$TMP/deploy.log" 2>&1
}

restore() {
  echo "--- restore: deploy $CONFIG again"
  if deploy "$CONFIG"; then
    check "the original configuration is deployed again" ok
  else
    check "the original configuration is deployed again" failed "see the cdk output below"
    tail -40 "$TMP/deploy.log"
    echo "smoke-rebuild: PROCESSING MAY STILL BE PAUSED. Finish by hand:" >&2
    echo "  (cd infrastructure && MUSTER_CONFIG=$CONFIG pnpm -s cdk deploy ${STACKS[*]} --exclusively)" >&2
    return 1
  fi
  aws lambda get-function --region "$REGION" --function-name "$PREFIX-$ENVIRONMENT-rebuild" >/dev/null 2>&1 &&
    check "the rebuild function is gone" failed "it still exists" || check "the rebuild function is gone" ok
  if [[ -n "$REBUILD_ROLE" ]]; then
    aws iam get-role --role-name "$REBUILD_ROLE" >/dev/null 2>&1 &&
      check "the rebuild role is gone" failed "$REBUILD_ROLE still exists" || check "the rebuild role is gone" ok
  fi
  status=$(aws dynamodb describe-table --region "$REGION" --table-name "$TARGET" --query Table.TableStatus --output text 2>/dev/null) || status=gone
  if [[ $(jq -r .removalPolicy "$CONFIG") == destroy ]]; then
    [[ "$status" == gone || "$status" == DELETING ]] && check "the target table $TARGET is deleted" ok ||
      check "the target table $TARGET is deleted" failed "it is $status"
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
}

on_exit() {
  local status=$?
  trap - EXIT INT TERM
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
grep -q 'rebuild: its role trusts only Lambda' "$TMP/iam.log" && check "the rebuild probes ran" ok ||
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
  check "the rebuilt inventory equals the live one ($(jq -r '.items.new' "$TMP/compare.json") items, $(jq -r '.olderRules' "$TMP/compare.json") merged under older rules)" ok
else
  check "the rebuilt inventory equals the live one" failed "$(jq -c '{differenceCount, differences: .differences[:5]}' "$TMP/compare.json" 2>/dev/null || head -c 300 "$TMP/compare.json")"
fi
# The trap deploys the original configuration again and checks it.
