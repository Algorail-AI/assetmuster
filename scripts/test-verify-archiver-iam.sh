#!/usr/bin/env bash
# Tests for scripts/verify-archiver-iam.sh. Offline: aws is a stub on PATH that logs every call.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/verify-archiver-iam.sh"
TMPD="$(mktemp -d)" || { echo "test-verify-archiver-iam: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMPD"' EXIT
[[ -n "$TMPD" && -d "$TMPD" && "$TMPD" != / ]] || exit 1 # never carry on with an empty or root path
# Real AWS settings never reach the stubs or their logs: every AWS_ variable is dropped here.
for v in $(compgen -e); do [[ $v == AWS_* ]] && unset "$v"; done
# Nor do the AWS config and credentials files or the instance role: a call a stub misses fails.
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

mkdir -p "$TMPD/bin"
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
# Every S3 call on a bucket must name the deployment's account as the bucket's owner. One that does
# not is kept here, in whichever scenario it happens, and fails the suite at the end.
if [[ "$*" == s3api*--bucket* && "$*" != *"--expected-bucket-owner 123456789012"* ]]; then
  echo "$*" >> "$OWNERLESS_LOG"
fi
# STUB_DENY: calls whose arguments contain it fail with STUB_DENY_CODE (AccessDeniedException, as a
# policy not yet in effect would), the first STUB_DENY_TIMES of them or all.
if [[ -n "${STUB_DENY:-}" && "$*" == *"$STUB_DENY"* ]]; then
  n=$(($(cat "$DENY_COUNT" 2>/dev/null || echo 0) + 1)); echo "$n" > "$DENY_COUNT"
  if [[ -z "${STUB_DENY_TIMES:-}" || $n -le $STUB_DENY_TIMES ]]; then
    echo "An error occurred (${STUB_DENY_CODE:-AccessDeniedException}) when calling the operation: ${STUB_DENY_MESSAGE:-refused}" >&2
    exit 254
  fi
  # STUB_DENY_THEN: after those refusals, fail with this error instead of succeeding.
  if [[ -n "${STUB_DENY_THEN:-}" ]]; then
    echo "An error occurred (${STUB_DENY_THEN}) when calling the operation: as wanted" >&2
    exit 254
  fi
fi
# STUB_RUNNER_POLICY: around a table's owner, what the rebuild runner's own policy refuses.
# In a restore's observations stage (=observations) it has no access to the target at all.
if [[ "${STUB_RUNNER_POLICY:-}" == observations && "$*" == *dynamodb* && "$*" == *muster-dev-inventory-g2* ]]; then
  echo "An error occurred (AccessDeniedException) when calling the operation: refused" >&2; exit 254
elif [[ -n "${STUB_RUNNER_POLICY:-}" ]]; then
  case "$* " in
    *put-item*'REBUILD#OWNER"'*|*update-item*'REBUILD#OWNER"'*|*transact-write-items*'REBUILD#OWNER2"'*|*transact-write-items*'"TableName":"muster-dev-inventory"'*|\
    *"get-item "*"--table-name muster-dev-inventory "*|*"describe-table "*"--table-name muster-dev-inventory "*)
      echo "An error occurred (AccessDeniedException) when calling the operation: refused" >&2; exit 254 ;;
  esac
fi
case "$*" in
  *get-caller-identity*) echo "{\"Account\":\"${STUB_ACCOUNT:-123456789012}\",\"Arn\":\"${STUB_ARN:-arn:aws:sts::123456789012:assumed-role/r/s}\"}" ;;
  *ArchiverRoleName*) echo "${STUB_ROLE-muster-dev-archiverrole}" ;;
  *ObservationsTableName*) echo "muster-dev-observations" ;;
  *EvidenceBucketName*) echo "muster-dev-evidence" ;;
  *"iam get-role --role-name r "*) echo "arn:aws:iam::123456789012:role/r" ;;
  *"iam get-role-policy"*) echo '{"Version":"2012-10-17","Statement":[]}' ;;
  *"iam get-role"*) [[ -n "${STUB_ROLE_EXISTS:-}" ]] && echo '{}' || exit 254 ;;
  *ControlTableName*) echo "muster-dev-control" ;;
  *InventoryTableName*) echo "${STUB_INVENTORY:-}" ;;
  *list-attached-role-policies*) echo "" ;;
  *"list-role-policies --role-name muster-dev-iam-check"*)
    [[ -n "${STUB_ROLE_GONE:-}" ]] && { echo "An error occurred (NoSuchEntity) when calling the ListRolePolicies operation" >&2; exit 254; } || true ;;
  *"list-role-policies"*) echo "${STUB_INLINE_JSON:-[]}" ;; # the real role's inline policy names
  *"create-role"*) [[ -n "${STUB_CREATE_FAILS:-}" ]] && { echo "An error occurred (EntityAlreadyExists)" >&2; exit 254; } || true ;;
  *"sts assume-role"*) echo '{"AccessKeyId":"AK","SecretAccessKey":"SK","SessionToken":"ST"}' ;;
  # The ingest probe's items are never written (#101): a read finds nothing, unless
  # STUB_INGEST_WRITTEN says one is there. A missing item is a successful read with no output.
  *"dynamodb get-item"*"#ingest"*) [[ -n "${STUB_INGEST_WRITTEN:-}" ]] && echo '{"Item":{"pk":{"S":"x"}}}' || true ;;
  *"dynamodb get-item"*) echo '{"Item":{"pk":{"S":"x"}}}' ;;
  # A write conditioned on an item that is not there is refused by its condition, as DynamoDB
  # would: STUB_TX_CONDITION gives a transaction's cancellation reasons; STUB_TX_COMMITS makes the
  # transaction succeed instead.
  *transact-write-items*attribute_exists*)
    [[ -n "${STUB_TX_COMMITS:-}" ]] && exit 0
    echo "An error occurred (TransactionCanceledException) when calling the TransactWriteItems operation: Transaction cancelled, please refer cancellation reasons for specific reasons [${STUB_TX_CONDITION:-ConditionalCheckFailed, ConditionalCheckFailed}]" >&2
    exit 254 ;;
  *"put-item"*"attribute_exists(pk)"*)
    echo "An error occurred (ConditionalCheckFailedException) when calling the PutItem operation: The conditional request failed" >&2
    exit 254 ;;
  *IngestRoleName*) echo "muster-dev-ingestrole" ;;
  *AdminRoleName*) echo "muster-dev-adminrole" ;;
  *ReadRoleName*) echo "None" ;;
  *ExportRoleName*) echo "${STUB_EXPORT_ROLE:-None}" ;;
  *WorkerRoleName*) echo "${STUB_WORKER_ROLE:-None}" ;;
  *TodoSweepRoleName*) echo "${STUB_TODOSWEEP_ROLE:-None}" ;;
  *DecisionArchiveRoleName*) echo "${STUB_DECARCHIVE_ROLE:-None}" ;;
  *ProjectionSweepRoleName*) echo "${STUB_PROJSWEEP_ROLE:-None}" ;;
  *LatestStreamArn*) echo "arn:aws:dynamodb:example-region-1:123456789012:table/muster-dev-observations/stream/2026-01-01T00:00:00.000" ;;
  *RemergeRoleName*) echo "${STUB_REMERGE_ROLE:-None}" ;;
  *RebuildRoleName*) echo "${STUB_REBUILD_ROLE:-None}" ;;
  *RebuildFunctionName*) echo "${STUB_REBUILD_ROLE:+muster-dev-rebuild}" ;;
  *RebuildTargetTable*) echo "${STUB_REBUILD_ROLE:+muster-dev-inventory-g2}" ;;
  *RestoreStage*) echo "${STUB_RESTORE_STAGE:-None}" ;;
  *EvidenceCopyCheckRoleName*) echo "${STUB_COPYCHECK_ROLE:-None}" ;;
  *RestoreObservationsTable*) echo "${STUB_RESTORE_OBS:-muster-dev-observations-g2}" ;;
  *RestoreControlTable*) echo "muster-dev-control-g2" ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$TMPD/bin/aws"
export PATH="$TMPD/bin:$PATH" AWS_LOG="$TMPD/aws.log" DENY_COUNT="$TMPD/deny.count"
export OWNERLESS_LOG="$TMPD/ownerless.log"; : > "$OWNERLESS_LOG"
cfg() { printf '{"namePrefix":"muster","environment":"%s","region":"example-region-1","account":"123456789012"}\n' "$1" > "$TMPD/cfg.json"; }

bash -n "$SCRIPT" && ok "parses" || bad "syntax error"
out=$(bash "$SCRIPT" --help); rc=$?
[[ $rc -eq 0 && "$out" == *"deployed archiver, ingest, admin, read, worker and"* ]] && ok "--help prints usage" || bad "--help (rc=$rc)"

bash "$SCRIPT" "$TMPD/missing.json" >/dev/null 2>&1; rc=$?
[[ $rc -eq 2 ]] && ok "missing config exits 2" || bad "missing config exited $rc"

: > "$AWS_LOG"; cfg prod
out=$(bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"VERIFY_CONFIRM=prod"* ]] && ! grep -q "create-role\|put-item" "$AWS_LOG" &&
  ok "a non-dev environment is refused before any change" || bad "non-dev environment (rc=$rc)"

# Outside dev and test (VERIFY_CONFIRM), no probe commits to the live inventory or review queue
# (#132): those allowed probes are skipped, and the denials still run (the stub allows every
# call, so here a denial only shows that it ran).
: > "$AWS_LOG"; cfg prod
out=$(VERIFY_CONFIRM=prod STUB_INVENTORY=muster-prod-inventory STUB_WORKER_ROLE=muster-prod-workerrole \
  STUB_PROJSWEEP_ROLE=muster-prod-projectionsweeprole bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^skip worker: transactional head put .*dev and test only (#132)" <<<"$out" &&
  grep -q "^skip worker: transactional CHANGE# put" <<<"$out" && grep -q "^skip worker: transactional review put" <<<"$out" &&
  grep -q "^skip projection sweep: transactional IDX# put" <<<"$out" &&
  grep -q "^[A-Z]* *worker: standalone head put " <<<"$out" &&
  ! grep -q "^ok   .*transactional \(head\|CHANGE#\|IDX#\|ID#\|TYPE#\|PENDING#\|review\) put" <<<"$out" &&
  ! grep "transact-write-items" "$AWS_LOG" | grep -c "IAMPROBE.*HEAD\"}}}]\|CHANGE#IAMPROBE[^S]*000000000001#0\"}}}]" >/dev/null &&
  ok "outside dev and test, no probe writes to the live inventory or review queue" ||
  bad "live-write probes outside dev: $(grep -E 'transactional (head|CHANGE#|review) put' <<<"$out" | head -3)"
cfg dev
: > "$AWS_LOG"
out=$(STUB_INVENTORY=muster-dev-inventory STUB_WORKER_ROLE=muster-dev-workerrole bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^ok   worker: transactional head put .*allowed" <<<"$out" && ! grep -q "(#132)" <<<"$out" &&
  ok "in dev the live-write probes run" || bad "live-write probes in dev"

: > "$AWS_LOG"; cfg dev
out=$(STUB_ACCOUNT=999999999999 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"not for account"* ]] && ! grep -q "create-role" "$AWS_LOG" &&
  ok "the wrong account is refused" || bad "wrong account (rc=$rc)"

: > "$AWS_LOG"
out=$(STUB_ROLE=None bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"no ArchiverRoleName"* ]] && ok "a missing archive stack output is refused" || bad "missing output (rc=$rc)"

# A leftover role from another run is refused, and is NOT deleted by this run's cleanup.
: > "$AWS_LOG"
out=$(STUB_ROLE_EXISTS=1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"already exists"* ]] && ok "an existing temporary role is refused" || bad "existing role (rc=$rc)"
grep -q "delete-role\|create-role\|put-item\|delete-item\|delete-object" "$AWS_LOG" && bad "touched a role or items it did not create" ||
  ok "cleanup leaves another run's role alone"

# A caller that is neither an IAM user nor an assumed role is refused before any change.
: > "$AWS_LOG"
out=$(STUB_ARN=arn:aws:sts::123456789012:federated-user/x bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"IAM user or an assumed role"* ]] && ! grep -q "create-role" "$AWS_LOG" &&
  ok "an unsupported caller identity is refused" || bad "federated caller (rc=$rc)"

# The ingest transaction is proven without writing (#101): it must be refused by its condition
# alone. A cancellation for any other reason (throttling, a conflict, none at all) proves nothing
# about IAM and must fail the check, as must a transaction that committed.
for reason in "ThrottlingError, None" "TransactionConflict, None" "None, None" "ConditionalCheckFailed, ThrottlingError"; do
  : > "$AWS_LOG"
  out=$(MUSTER_IAM_WAIT_SECONDS=3 STUB_TX_CONDITION="$reason" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
  grep -q "^FAIL ingest: observation and to-do pass IAM in one transaction" <<<"$out" &&
    ok "a transaction cancelled by '$reason' fails the ingest check" ||
    bad "a transaction cancelled by '$reason' was accepted"
done
: > "$AWS_LOG"
out=$(MUSTER_IAM_WAIT_SECONDS=3 STUB_TX_COMMITS=1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL ingest: observation and to-do pass IAM in one transaction" <<<"$out" &&
  ok "a conditioned transaction that committed fails the ingest check" || bad "a committed transaction was accepted"
for reason in "ConditionalCheckFailed, ConditionalCheckFailed" "ConditionalCheckFailed, None"; do
  : > "$AWS_LOG"
  out=$(STUB_TX_CONDITION="$reason" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
  grep -q "^ok   ingest: observation and to-do pass IAM in one transaction" <<<"$out" &&
    grep -q "^ok   ingest: that transaction wrote nothing (no to-do reaches the stream)" <<<"$out" &&
    ok "a transaction cancelled by '$reason' passes the ingest check" ||
    bad "a conditional cancellation '$reason' was not accepted"
done
# Only the observation is seeded, with your credentials; no command writes the ingest to-do
# except the conditioned transaction, and no write commits one.
grep -q "put-item .*SRC#iam-check-[^\"]*\"},\"sk\":{\"S\":\"OBS#ingest" "$AWS_LOG" &&
  ! grep -E "put-item|batch-write" "$AWS_LOG" | grep -c "TODO#iam-check-[^\"]*#ingest" >/dev/null &&
  [[ $(grep "transact-write-items" "$AWS_LOG" | grep -c "TODO#iam-check-[^\"]*#ingest") -ge 1 ]] &&
  ! grep "transact-write-items" "$AWS_LOG" | grep "TODO#iam-check-[^\"]*#ingest" | grep -cv 'attribute_exists(pk)' >/dev/null &&
  ok "the ingest observation is seeded, and its to-do is only ever written under a failing condition" ||
  bad "ingest fixture: $(grep -E 'OBS#ingest|#ingest' "$AWS_LOG" | head -3 | cut -c1-160)"
: > "$AWS_LOG"
out=$(STUB_INGEST_WRITTEN=1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL ingest: that transaction wrote nothing (no to-do reaches the stream)" <<<"$out" &&
  ok "an ingest item found after the transaction fails the nothing-written check" || bad "a written ingest item was not caught"
# A read of an ingest key that fails is never taken for "absent".
: > "$AWS_LOG"
out=$(STUB_DENY='get-item --region example-region-1 --table-name muster-dev-observations --consistent-read --key {"pk":{"S":"TODO#' \
  STUB_DENY_CODE=InternalServerError bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL ingest: that transaction wrote nothing (no to-do reaches the stream)" <<<"$out" &&
  ok "a failed read of an ingest key fails the nothing-written check" || bad "a failed read passed for absent"

# A restore's observations stage is probed against its fresh tables, never with fresh = live.
: > "$AWS_LOG"
out=$(STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_RESTORE_STAGE=observations bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "put-item --region example-region-1 --table-name muster-dev-observations-g2" "$AWS_LOG" &&
  grep -q "^ok   restore: to-do put in the fresh observations table (refused by its condition alone)" <<<"$out" &&
  grep -q "put-item --region example-region-1 --table-name muster-dev-observations-g2 .*TODO#.*attribute_exists(pk)" "$AWS_LOG" &&
  ! grep "put-item" "$AWS_LOG" | grep "TODO#iam-check-[^\"]*#restore" | grep -cv 'attribute_exists(pk)' >/dev/null &&
  ! grep -q "^ok   rebuild: standalone head put in the target" <<<"$out" &&
  ok "the restore observations stage is probed on the fresh tables" || bad "restore observations stage probes"
grep -q "delete-item --region example-region-1 --table-name muster-dev-control-g2" "$AWS_LOG" &&
  ok "cleanup removes restore probe items from the fresh tables" || bad "restore cleanup"
: > "$AWS_LOG"
out=$(STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_RESTORE_STAGE=observations STUB_RESTORE_OBS=muster-dev-observations \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"fresh tables are the live ones"* ]] && ok "fresh tables equal to live ones are refused" ||
  bad "fresh = live (rc=$rc)"

# A run's claim of its target (rebuild/claim.ts) is proven under conditions that never hold, so no
# probe can make a table look owned; and it is refused where a run must not claim.
: > "$AWS_LOG"
out=$(STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_INVENTORY=muster-dev-inventory bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
claims=$(grep "REBUILD#OWNER" "$AWS_LOG" | grep -v "get-item")
never='attribute_exists(pk) AND attribute_not_exists(pk)'
# Each write by itself: every put of a claim, and each standalone one.
unguarded=$(while read -r call; do
  if [[ "$call" == *transact-write-items* ]]; then
    sed 's/.*--transact-items //; s/\(.*\]\).*/\1/' <<<"$call" | jq -r --arg n "$never" '.[].Put | select(.ConditionExpression != $n) | .TableName'
  else [[ "$call" == *"--condition-expression $never"* ]] || echo "$call"; fi
done <<<"$claims")
[[ -n "$claims" && -z "$unguarded" ]] && ! grep "delete-item" "$AWS_LOG" | grep "REBUILD#OWNER" >/dev/null &&
  ok "every write a probe makes to an owner item has a condition that never holds, and none is deleted" || bad "owner probes: $(head -3 <<<"$claims" | cut -c1-200)"
grep -q "^ok   rebuild: the claim of the target, with the run's record" <<<"$out" && grep -q "^ok   rebuild: read of the target's owner" <<<"$out" &&
  grep -q "^ok   rebuild: the description of the target" <<<"$out" &&
  grep -q 'transact-write-items.*"TableName":"muster-dev-control".*"TableName":"muster-dev-inventory-g2".*REBUILD#OWNER' "$AWS_LOG" &&
  ok "the rebuild's claim is probed on its target, and on the live table" || bad "claim probes: $(grep -i "claim\|owner" <<<"$out" | head -5)"
# What the role must not do, refused as the real one refuses it: each is an ok, not only mentioned.
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_INVENTORY=muster-dev-inventory \
  STUB_RUNNER_POLICY=1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
for name in "a standalone put of the target's owner" "an update of the target's owner" "a claim under any other key" \
  "a claim of the live inventory table" "the description of the live inventory table" "a read of the live inventory table's owner"; do
  grep -q "^ok   rebuild: $name  *denied$" <<<"$out" && ok "$name is refused" || bad "$name: $(grep -F "$name" <<<"$out")"
done
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_DENY="REBUILD#OWNER" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL rebuild: the claim of the target, with the run's record" <<<"$out" &&
  ok "a claim the role may not make fails the check" || bad "denied claim: $(grep "claim of the target" <<<"$out")"
out=$(STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_RESTORE_STAGE=observations bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^ok   restore: a new run's record, created in a transaction" <<<"$out" &&
  ok "a restore's observations stage may create its run" || bad "restore claim probes: $(grep -i "claim\|record" <<<"$out" | head -5)"

out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_RESTORE_STAGE=observations STUB_RUNNER_POLICY=observations bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
for name in "a claim of the target in this stage" "the description of the target in this stage" "a read of the target's owner in this stage"; do
  grep -q "^ok   restore: $name  *denied$" <<<"$out" && ok "$name is refused" || bad "$name: $(grep -F "$name" <<<"$out")"
done

# A role whose copied policies never take effect within the wait is one timeout failure, with the
# error. Its allowed probes are skipped, an action allowed where it should be denied still fails,
# and the roles after it (here the rebuild runner, and its trust check) are probed as usual.
fresh() { : > "$AWS_LOG"; rm -f "$DENY_COUNT"; }
ADMIN_PUT="--table-name muster-dev-control --item"
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_DENY="$ADMIN_PUT" STUB_REBUILD_ROLE=muster-dev-rebuildrole \
  STUB_WORKER_ROLE=muster-dev-workerrole bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -ne 0 ]] && grep -q "^FAIL admin: timed out waiting for its policies .*still AccessDeniedException after 0s" <<<"$out" &&
  grep -q "^skip admin: an ordinary control-table write" <<<"$out" && grep -q "^skip admin: write to MERGEENGINE" <<<"$out" &&
  ok "an unsettled role is one timeout failure, its allowed probes skipped" ||
  bad "admin timeout ($rc): $(grep -E '^(FAIL|skip) admin' <<<"$out" | head -3)"
grep -q "^FAIL admin: a transaction mixing an allowed key with SWEEP# .*got allowed, want denied" <<<"$out" &&
  ok "an allow where a denial is wanted still fails while the role is unsettled" || bad "unsettled allow not reported"
grep -qE "^(ok|FAIL) +rebuild: its role trusts only Lambda" <<<"$out" && grep -q "^ok   rebuild: standalone head put in the target" <<<"$out" &&
  ! grep -q "^skip rebuild" <<<"$out" && grep -q "^ok   worker: decision put and to-do delete" <<<"$out" &&
  ! grep -q "^skip worker" <<<"$out" && ok "the next roles and the trust check are probed after a timeout" ||
  bad "later role after a timeout: $(grep -E '^(skip|FAIL) rebuild' <<<"$out" | head -2)"
# The 2026-10-23 case: the rebuild's target put still refused when its probes began.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_DENY="--table-name muster-dev-inventory-g2" \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL rebuild: timed out waiting for its policies" <<<"$out" && ! grep -q "want allowed" <<<"$out" &&
  grep -q "^skip rebuild: standalone head put in the target" <<<"$out" &&
  ok "a rebuild role still propagating is reported as a timeout, not a refusal" || bad "rebuild timeout: $(grep -E '^FAIL rebuild' <<<"$out" | head -2)"
# A positive wait runs out too; checks that wait on their role (ingest's transaction) are skipped,
# and so is a probe wanting a particular error, which can depend on a step that was skipped.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=3 STUB_DENY="transact-write-items" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL ingest: timed out waiting for its policies .*after 3s" <<<"$out" &&
  grep -q "^skip ingest: observation and to-do pass IAM in one transaction" <<<"$out" &&
  grep -q "^skip ingest: that transaction wrote nothing (no to-do reaches the stream)" <<<"$out" &&
  ok "a positive wait times out, and the role's compound checks are skipped" || bad "ingest timeout: $(grep ingest <<<"$out" | head -3)"
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_DENY="SET #t = :e" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL archiver: timed out" <<<"$out" && ! grep -q "want PreconditionFailed" <<<"$out" &&
  grep -q "^skip .*PreconditionFailed\|^skip .*second write" <<<"$out" &&
  ok "a probe wanting a particular error is skipped while its role is unsettled" || bad "unsettled error probe: $(grep -iE 'precondition|second' <<<"$out" | head -2)"
# The trust check right after an unsettled role (the worker here) is still made.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_DENY="DECAUTO#" STUB_WORKER_ROLE=muster-dev-workerrole STUB_REBUILD_ROLE=muster-dev-rebuildrole \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL worker: timed out" <<<"$out" && grep -q "^skip worker: decision put and to-do delete in one transaction" <<<"$out" &&
  ! grep -q "^FAIL worker: decision put and to-do delete" <<<"$out" && grep -qE "^(ok|FAIL) +rebuild: its role trusts only Lambda" <<<"$out" &&
  ok "the trust check right after an unsettled role is made" || bad "trust after worker: $(grep -E 'trusts|worker: timed' <<<"$out" | head -2)"
# Policies that take effect within the wait are probed as usual, with no timeout.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=30 STUB_DENY="$ADMIN_PUT" STUB_DENY_TIMES=2 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
! grep -q "timed out" <<<"$out" && grep -q "^ok   admin: an ordinary control-table write" <<<"$out" && ! grep -q "^skip" <<<"$out" &&
  ok "a role that settles within the wait is probed as usual" || bad "delayed settle: $(grep -E 'admin' <<<"$out" | head -2)"
# An error that is not a refusal is not IAM settling: no skips, and the probes report it.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_DENY="$ADMIN_PUT" STUB_DENY_CODE=ValidationException bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^note admin: its first allowed action failed .*ValidationException" <<<"$out" && ! grep -q "^skip\|timed out" <<<"$out" &&
  grep -q "^FAIL admin: an ordinary control-table write .*got ValidationException, want allowed" <<<"$out" &&
  ok "an error other than a refusal is reported, not taken for a timeout" || bad "other error: $(grep admin <<<"$out" | head -2)"
# Each probed role gets a temporary role of its own, assumed by its own name, and cleanup deletes
# every one: no answer can come from the policies of a role probed before it.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_WORKER_ROLE=muster-dev-workerrole STUB_EXPORT_ROLE=muster-dev-exportrole \
  STUB_TODOSWEEP_ROLE=muster-dev-todosweeprole STUB_DECARCHIVE_ROLE=muster-dev-decisionarchiverole \
  STUB_REMERGE_ROLE=muster-dev-remergerole STUB_PROJSWEEP_ROLE=muster-dev-projectionsweeprole \
  STUB_INVENTORY=muster-dev-inventory-g1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
want=$(printf 'muster-dev-iam-check-%s\n' admin archiver decisionarchive export ingest projectionsweep remerge \
  todosweep worker | sort)
created=$(grep -oE "iam create-role --role-name [^ ]+" "$AWS_LOG" | awk '{print $4}' | sort)
assumed=$(grep -oE "sts assume-role --role-arn [^ ]+" "$AWS_LOG" | sed 's|.*:role/||' | sort)
deleted=$(grep -oE "iam delete-role --role-name [^ ]+" "$AWS_LOG" | awk '{print $4}' | sort)
[[ "$created" == "$want" && "$assumed" == "$want" && "$deleted" == "$want" ]] &&
  ok "each probed role gets its own temporary role, and cleanup deletes every one" ||
  bad "temporary roles: created [$created] assumed [$assumed] deleted [$deleted]"
# An export grant that should not be there is reported.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_EXPORT_ROLE=muster-dev-exportrole STUB_INVENTORY=muster-dev-inventory-g1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL export: a report .*got allowed, want denied" <<<"$out" &&
  ok "an export grant that should not be there is reported" || bad "export allow: $(grep 'export: a report' <<<"$out")"

# A refusal after the role settled (one IAM endpoint behind another) is retried, and passes once
# the action is allowed; the pass says it waited.
S3_WRITE="/probe.json --if-none-match"
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=30 STUB_DENY="$S3_WRITE" STUB_DENY_TIMES=1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -qE "^ok   S3 archive write with If-None-Match .*allowed \(after [0-9]+s of IAM settling\)" <<<"$out" &&
  ! grep -q "timed out" <<<"$out" &&
  ok "a refusal after the role settled is retried, and passes once allowed" ||
  bad "retried refusal: $(grep 'S3 archive write with' <<<"$out")"
# A refusal that stays is still a failure, after at most the wait.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=6 STUB_DENY="$S3_WRITE" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -qE "^FAIL S3 archive write with If-None-Match .*got denied \(still, after [6-9]s\), want allowed" <<<"$out" &&
  ok "a refusal that stays still fails" || bad "lasting refusal: $(grep 'S3 archive write with' <<<"$out")"
# An allow where a refusal is wanted (the stub allows the write without If-None-Match) is never
# retried: one call, one failure.
grep -q "^FAIL S3 archive write without If-None-Match .*got allowed, want denied" <<<"$out" &&
  [[ $(grep -cE -- "--key observations/[^ ]*/probe.json$" "$AWS_LOG") -eq 1 ]] &&
  ok "an allow where a refusal is wanted fails at once, without a retry" ||
  bad "allow not retried: $(grep -cE -- '--key observations/[^ ]*/probe.json$' "$AWS_LOG") calls"

# A probe wanting a particular error is retried through a refusal too.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=30 STUB_DENY="missing.json" STUB_DENY_TIMES=1 STUB_DENY_THEN=NoSuchKey \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -qE "^ok   S3 read of a missing archive is not-found, not denied .*NoSuchKey \(after [0-9]+s of IAM settling\)" <<<"$out" &&
  ok "a probe wanting an error is retried through a refusal" ||
  bad "error after refusal: $(grep 'missing archive' <<<"$out")"
# A refusal is asked twice: an allow on the second ask fails, as an older policy hiding a grant would.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=30 STUB_DENY="SET receivedAt" STUB_DENY_TIMES=1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL update of receivedAt .*got allowed on the second ask, want denied" <<<"$out" &&
  [[ $(grep -c -- "SET receivedAt" "$AWS_LOG") -eq 2 ]] &&
  ok "a refusal is asked twice, and an allow on the second ask fails" ||
  bad "second ask: $(grep 'update of receivedAt' <<<"$out"); $(grep -c -- 'SET receivedAt' "$AWS_LOG") calls"

# Every key a worker probe may write if wrongly allowed is removed by cleanup, the observation it
# must not write (SRC#) included: a second ask that is allowed would leave it behind.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_WORKER_ROLE=muster-dev-workerrole bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q '^FAIL worker: transactional write to an observation (SRC#) .*got allowed, want denied' <<<"$out" &&
  grep -q 'delete-item .*--table-name muster-dev-observations .*"OBS#worker"' "$AWS_LOG" &&
  ok "cleanup removes the observation a wrongly allowed worker probe wrote" ||
  bad "worker stray: $(grep -c 'OBS#worker' "$AWS_LOG") mentions"
grep -q 's3api list-object-versions' "$AWS_LOG" &&
  ! grep 's3api list-object-versions' "$AWS_LOG" | grep -qv -- '--expected-bucket-owner 123456789012' &&
  ok "cleanup lists the evidence bucket only as owned by the deployment's account" ||
  bad "evidence cleanup without its owner: $(grep -m1 's3api list-object-versions' "$AWS_LOG")"
# So does every probe: reads, writes, listings, deletes and the replication configuration.
s3calls=$(grep -c -- 's3api .*--bucket' "$AWS_LOG")
[[ $s3calls -ge 10 ]] &&
  ! grep -- 's3api .*--bucket' "$AWS_LOG" | grep -qv -- '--expected-bucket-owner 123456789012' &&
  ok "every one of the $s3calls S3 calls names the evidence bucket's owner" ||
  bad "S3 call without its owner ($s3calls calls): $(grep -- 's3api .*--bucket' "$AWS_LOG" | grep -v -m1 -- '--expected-bucket-owner 123456789012')"

# The re-merge pass is probed on a temporary role of its own: its index query names byHead, and
# cleanup removes the checkpoint item its probe writes beside the real one.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_REMERGE_ROLE=muster-dev-remergerole STUB_INVENTORY=muster-dev-inventory-g1 \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^ok   remerge: a head shard of the byHead index" <<<"$out" &&
  grep -q "query .*--table-name muster-dev-inventory-g1 --index-name byHead" "$AWS_LOG" &&
  grep -q "iam create-role --role-name muster-dev-iam-check-remerge" "$AWS_LOG" &&
  grep -q 'delete-item .*--table-name muster-dev-control .*"SWEEP#process-remerge"},"sk":{"S":"IAMPROBE-' "$AWS_LOG" &&
  ok "the re-merge role is probed, and its checkpoint probe is cleaned up" ||
  bad "remerge probes: $(grep -c 'remerge' <<<"$out") lines"
# It is probed for the projection sweep's index and checkpoint, the pending index and the stream,
# as refusals; never for its own checkpoint as another's.
grep -q "^FAIL remerge: a projection shard (Q00) of the byProjectPending index .*want denied" <<<"$out" &&
  grep -q "^FAIL remerge: read of another sweep's checkpoint (SWEEP#process-project) .*want denied" <<<"$out" &&
  grep -q "^FAIL remerge: a shard (D00) of the observations' pending index .*want denied" <<<"$out" &&
  grep -q "^FAIL remerge: reading the observations stream .*want denied" <<<"$out" &&
  ! grep -q "remerge: read of another sweep's checkpoint (SWEEP#process-remerge)" <<<"$out" &&
  grep -q "^ok   remerge: read of its own checkpoint" <<<"$out" &&
  ok "the re-merge role is probed for the projection sweep's index and checkpoint" ||
  bad "remerge new denials: $(grep -cE 'remerge: (a projection shard|read of another)' <<<"$out") lines"

# The projection sweep runs the re-merge's projection probes on a temporary role of its own, with
# its own index and checkpoint (cleaned up) and the re-merge's index and checkpoint refused.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_PROJSWEEP_ROLE=muster-dev-projectionsweeprole STUB_INVENTORY=muster-dev-inventory-g1 \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^ok   projection sweep: a projection shard (Q00) of the byProjectPending index" <<<"$out" &&
  grep -q "^ok   projection sweep: transactional head put" <<<"$out" &&
  grep -q "^ok   projection sweep: its own checkpoint (SWEEP#process-project)" <<<"$out" &&
  grep -q "^FAIL projection sweep: a head shard (H00) of the byHead index .*want denied" <<<"$out" &&
  grep -q "^FAIL projection sweep: read of another sweep's checkpoint (SWEEP#process-remerge) .*want denied" <<<"$out" &&
  grep -q "^FAIL projection sweep: reading the observations stream .*want denied" <<<"$out" &&
  ! grep -q "projection sweep: read of another sweep's checkpoint (SWEEP#process-project)" <<<"$out" &&
  ! grep -q "^\(ok  \|FAIL\) remerge:" <<<"$out" &&
  grep -q 'query .*--table-name muster-dev-inventory-g1 --index-name byProjectPending .*"Q00"' "$AWS_LOG" &&
  grep -q "iam create-role --role-name muster-dev-iam-check-projectionsweep" "$AWS_LOG" &&
  grep -q 'delete-item .*--table-name muster-dev-control .*"SWEEP#process-project"},"sk":{"S":"IAMPROBE-' "$AWS_LOG" &&
  grep -q 'delete-item .*--table-name muster-dev-control .*"REVIEW#IAMPROBE-[^"]*"},"sk":{"S":"projection"' "$AWS_LOG" &&
  grep -q 'delete-item .*--table-name muster-dev-observations .*"DECAUTO#[^"]*#projection"' "$AWS_LOG" &&
  ok "the projection sweep is probed on its own role, and its probe items are cleaned up" ||
  bad "projection sweep probes: $(grep -c 'projection sweep' <<<"$out") lines"

# The decision-archive sweep is probed on a temporary role of its own, against a decision item the
# run seeds and removes; its write-once S3 key is its own, and its checkpoint probe is cleaned up.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_DECARCHIVE_ROLE=muster-dev-decisionarchiverole STUB_INVENTORY=muster-dev-inventory-g1 \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
DA_KEY='"DECAUTO#[^"]*#archive"},"sk":{"S":"01J0'
grep -q "^ok   decision archive: a decision shard (D00) of the pending index" <<<"$out" &&
  grep -q "^ok   decision archive: the decision housekeeping update" <<<"$out" &&
  grep -q "^ok   decision archive: its own checkpoint (SWEEP#process-archive)" <<<"$out" &&
  grep -q "^ok   decision archive: S3 read of the decision archive" <<<"$out" &&
  grep -q "^FAIL decision archive: a to-do shard (T00) of the pending index .*want denied" <<<"$out" &&
  grep -q "^FAIL decision archive: read of an inventory item (ASSET#) .*want denied" <<<"$out" &&
  grep -q "^FAIL decision archive: a head shard (H00) of the byHead index .*want denied" <<<"$out" &&
  grep -q "^FAIL decision archive: read of another sweep's checkpoint (SWEEP#process-project) .*want denied" <<<"$out" &&
  grep -q "^FAIL decision archive: listing decisions/auto/ .*want denied" <<<"$out" &&
  grep -q "^FAIL decision archive: reading the observations stream .*want denied" <<<"$out" &&
  ! grep -q "decision archive: read of another sweep's checkpoint (SWEEP#process-archive)" <<<"$out" &&
  grep -q "iam create-role --role-name muster-dev-iam-check-decisionarchive" "$AWS_LOG" &&
  grep -q "put-item --region example-region-1 --table-name muster-dev-observations --item {\"pk\":{\"S\":$DA_KEY" "$AWS_LOG" &&
  grep -q "update-item .*--key {\"pk\":{\"S\":$DA_KEY.*REMOVE archivePending --condition-expression attribute_exists(pk)" "$AWS_LOG" &&
  grep -qE -- "--key decisions/auto/[^ ]+/decisionarchive.json --if-none-match" "$AWS_LOG" &&
  [[ $(grep -c "delete-item .*--table-name muster-dev-observations .*$DA_KEY" "$AWS_LOG") -eq 2 ]] &&
  grep -q 'delete-item .*--table-name muster-dev-observations .*"DECAUTO#[^"]*#archive"},"sk":{"S":"standalone"' "$AWS_LOG" &&
  grep -q 'delete-item .*--table-name muster-dev-control .*"SWEEP#process-archive"},"sk":{"S":"IAMPROBE-' "$AWS_LOG" &&
  ok "the decision-archive sweep is probed on its own role, and its seeded and probe items are cleaned up" ||
  bad "decision-archive probes: $(grep -c 'decision archive' <<<"$out") lines; $(grep -c "delete-item .*$DA_KEY" "$AWS_LOG") deletes"
# Its inventory probes need the inventory table's name; without it they are left out, not failed.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_DECARCHIVE_ROLE=muster-dev-decisionarchiverole bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^ok   decision archive: a decision shard (D00) of the pending index" <<<"$out" &&
  ! grep -qE "decision archive: (read of an inventory item|a head shard|a projection shard)" <<<"$out" &&
  ok "the decision-archive sweep's inventory probes wait for the inventory table" || bad "decision-archive without inventory"

# With no processing stack, or one without these outputs, the processing roles are skipped, said
# so, and no temporary role is made for them; the rest of the run goes on.
for absent in "outputs None" "stack missing"; do
  fresh
  if [[ "$absent" == "stack missing" ]]; then
    out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_DENY="--stack-name muster-dev-processing" STUB_DENY_CODE=ValidationError \
      STUB_DENY_MESSAGE="Stack with id muster-dev-processing does not exist" \
      STUB_INVENTORY=muster-dev-inventory-g1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
  else
    out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_INVENTORY=muster-dev-inventory-g1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
  fi
  grep -q "decision-archive sweep not deployed; its probes skipped" <<<"$out" &&
    grep -q "projection sweep not deployed; its probes skipped" <<<"$out" &&
    grep -q "re-merge pass not deployed; its probes skipped" <<<"$out" &&
    grep -q "processing stack not deployed; worker probes skipped" <<<"$out" &&
    ! grep -qE "iam create-role --role-name muster-dev-iam-check-(worker|todosweep|decisionarchive|remerge|projectionsweep) " "$AWS_LOG" &&
    grep -q "passed, .* failed, .* skipped" <<<"$out" &&
    ok "processing roles absent ($absent): skipped, no temporary roles" || bad "processing absent ($absent)"
done

# Another sweep's checkpoint is probed by a write as well as a read, and the written key, should a
# wrong grant let it through, is removed by cleanup.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_DECARCHIVE_ROLE=muster-dev-decisionarchiverole STUB_INVENTORY=muster-dev-inventory-g1 \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
# (The stub allows every call, so these probes report "got allowed"; what is checked is that they run.)
grep -q "decision archive: write of another sweep's checkpoint (SWEEP#process-todo)" <<<"$out" &&
  grep -q "archiver: write of another sweep's checkpoint (SWEEP#process-archive)" <<<"$out" &&
  grep -q 'put-item .*SWEEP#process-todo.*IAMPROBE-iam-check-[^"]*-decision-archive' "$AWS_LOG" &&
  grep -q 'delete-item .*SWEEP#process-todo.*IAMPROBE-iam-check-[^"]*-decision-archive' "$AWS_LOG" &&
  ok "other sweeps' checkpoints are probed with a write too, and its key is cleaned up" || bad "checkpoint write probes"

# A failed read of the processing stack's outputs (throttling, say) is not "not deployed": the run
# stops before it makes anything, rather than pass without probing those roles.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_DENY="--stack-name muster-dev-processing" STUB_DENY_CODE=Throttling \
  STUB_DENY_TIMES=1 STUB_DECARCHIVE_ROLE=muster-dev-decisionarchiverole STUB_INVENTORY=muster-dev-inventory-g1 \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"cannot read the processing stack's outputs"* && "$out" != *"not deployed; its probes skipped"* ]] &&
  ! grep -q "iam create-role" "$AWS_LOG" &&
  ok "a failed read of a processing output stops the run, never skips that role's probes" || bad "transient output failure ($rc): ${out:0:300}"

# The to-do sweep runs every worker probe on a temporary role of its own, with its own write-once
# S3 key, then its own: the T shards, its checkpoint (cleaned up), and no stream.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_TODOSWEEP_ROLE=muster-dev-todosweeprole STUB_INVENTORY=muster-dev-inventory-g1 \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^ok   to-do sweep: decision put and to-do delete in one transaction" <<<"$out" &&
  grep -q "^ok   to-do sweep: a to-do shard (T00) of the pending index" <<<"$out" &&
  grep -q "^FAIL to-do sweep: reading the observations stream .*got allowed, want denied" <<<"$out" &&
  grep -q "iam create-role --role-name muster-dev-iam-check-todosweep" "$AWS_LOG" &&
  grep -q "dynamodbstreams describe-stream .*--stream-arn arn:aws:dynamodb:.*/stream/" "$AWS_LOG" &&
  grep -qE -- "--key decisions/auto/[^ ]+/todosweep.json --if-none-match" "$AWS_LOG" &&
  grep -q 'delete-item .*--table-name muster-dev-control .*"SWEEP#process-todo"},"sk":{"S":"IAMPROBE-' "$AWS_LOG" &&
  grep -q 'delete-item .*--table-name muster-dev-control .*"SWEEP#archive"},"sk":{"S":"IAMPROBE-' "$AWS_LOG" &&
  ok "the to-do sweep is probed on its own role, and its checkpoint probes are cleaned up" ||
  bad "to-do sweep probes: $(grep -c 'to-do sweep' <<<"$out") lines"
# The resolver probes and the archiver's refuse the projection sweep's index and the new sweeps'
# checkpoints.
grep -q "^FAIL to-do sweep: a projection shard (Q00) of the byProjectPending index .*want denied" <<<"$out" &&
  grep -q "^FAIL to-do sweep: read of another sweep's checkpoint (SWEEP#process-archive) .*want denied" <<<"$out" &&
  grep -q "^FAIL to-do sweep: read of another sweep's checkpoint (SWEEP#process-project) .*want denied" <<<"$out" &&
  grep -q "^FAIL query of a projection shard (Q00) of the byProjectPending index .*want denied" <<<"$out" &&
  grep -q "^FAIL archiver: read of another sweep's checkpoint (SWEEP#process-archive) .*want denied" <<<"$out" &&
  grep -q "^FAIL archiver: read of another sweep's checkpoint (SWEEP#process-project) .*want denied" <<<"$out" &&
  ok "the to-do sweep and the archiver are probed for the new sweeps' index and checkpoints" ||
  bad "to-do sweep/archiver new denials"
# The worker is probed for the sweeps' extras too, as refusals.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_WORKER_ROLE=muster-dev-workerrole STUB_INVENTORY=muster-dev-inventory-g1 \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL worker: query of a to-do shard (T00) of the pending index .*want denied" <<<"$out" &&
  grep -q "^FAIL worker: query of a decision shard (D00) of the pending index .*want denied" <<<"$out" &&
  grep -q "^FAIL worker: a projection shard (Q00) of the byProjectPending index .*want denied" <<<"$out" &&
  grep -q "^FAIL worker: the to-do sweep's checkpoint (SWEEP#process-todo) .*want denied" <<<"$out" &&
  grep -q "^FAIL worker: read of another sweep's checkpoint (SWEEP#process-archive) .*want denied" <<<"$out" &&
  grep -q "^FAIL worker: read of another sweep's checkpoint (SWEEP#process-project) .*want denied" <<<"$out" &&
  grep -q 'delete-item .*--table-name muster-dev-control .*"SWEEP#process-todo"},"sk":{"S":"IAMPROBE-[^"]*-worker"' "$AWS_LOG" &&
  ok "the worker is probed for the sweeps' shards and checkpoints" || bad "worker extras"

# A temporary role that never came into being (a Ctrl-C during its creation) is not a failed
# cleanup; one this run could not create is never deleted, since it may be another run's.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_ROLE_GONE=1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
[[ "$out" != *"cleanup incomplete"* ]] && ! grep -q "iam delete-role " "$AWS_LOG" &&
  ok "cleanup passes over a temporary role that was never created" || bad "role gone: $(grep -c 'delete-role ' "$AWS_LOG")"
# seeded_items_removed: every item the run seeded (table, pk, sk) has a matching delete.
seeded_items_removed() {
  local line table item pk sk
  while IFS= read -r line; do
    table=$(sed -E 's/.*--table-name ([^ ]+).*/\1/' <<<"$line")
    item=${line#*--item }
    pk=$(jq -r '.pk.S' <<<"$item") && sk=$(jq -r '.sk.S' <<<"$item") || return 1
    grep -F 'delete-item' "$AWS_LOG" | grep -F -- "--table-name $table " |
      grep -cF "\"pk\":{\"S\":\"$pk\"},\"sk\":{\"S\":\"$sk\"}" >/dev/null || { echo "not removed: $table $pk $sk" >&2; return 1; }
  done < <(grep 'put-item' "$AWS_LOG")
}
# The copy must hold every policy the real role has: a refused listing or read stops the run
# before any probe, rather than probing a copy that lacks a policy.
for call in list-attached-role-policies "list-role-policies --role-name muster-dev-archiverrole" "get-role-policy --role-name muster-dev-archiverrole"; do
  fresh
  out=$(STUB_INLINE_JSON='["archive-access"]' STUB_DENY="$call" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
  # Its synthetic DynamoDB items are already written by then; they are removed on the way out.
  [[ $rc -eq 2 && "$out" == *"cannot "*"muster-dev-archiverrole"* ]] && ! grep -q "create-role\|sts assume-role" "$AWS_LOG" &&
    [[ $(grep -c 'put-item' "$AWS_LOG") -gt 0 ]] && seeded_items_removed &&
    ok "a refused '${call%% *}' stops the run before any role is created, and removes its seeded items" || bad "refused $call ($rc): ${out: -200}"
done
# A policy literally named "None" is still a policy: read and installed on the copy.
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_INLINE_JSON='["None"]' bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q 'get-role-policy --role-name muster-dev-archiverrole --policy-name None' "$AWS_LOG" &&
  grep -q 'put-role-policy --role-name muster-dev-iam-check-archiver --policy-name None' "$AWS_LOG" &&
  ok "a policy named None is copied, not taken for an empty list" || bad "policy named None: $(grep -c role-policy "$AWS_LOG")"
fresh
out=$(STUB_INLINE_JSON='not json' bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"cannot read the inline policy names"* ]] && ! grep -q create-role "$AWS_LOG" &&
  ok "an unreadable policy list stops the run before any role is created" || bad "bad policy list ($rc)"
fresh
out=$(STUB_CREATE_FAILS=1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"cannot create muster-dev-iam-check-archiver"* ]] && ! grep -q "iam delete-role\|list-role-policies --role-name muster-dev-iam" "$AWS_LOG" &&
  ok "a temporary role this run could not create is left alone" || bad "create failed ($rc)"

# The wait must be whole seconds, checked before anything is created; a leading zero is decimal.
for bad_wait in 3m 1.5 -1 'PASS[$(touch '"$TMPD"'/ran)]'; do
  fresh
  out=$(MUSTER_IAM_WAIT_SECONDS="$bad_wait" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
  [[ $rc -eq 2 && "$out" == *"must be a whole number of seconds"* && ! -e "$TMPD/ran" ]] && ! grep -q create-role "$AWS_LOG" &&
    ok "a wait of '$bad_wait' is refused before any change" || bad "wait '$bad_wait' ($rc)"
done
fresh
out=$(MUSTER_IAM_WAIT_SECONDS=08 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
[[ "$out" != *"whole number"* && "$out" == *"passed,"* ]] && ok "a wait of 08 is eight seconds" || bad "wait 08"

# The copy checker's and the restore runner's probes too: whatever their verdicts against these
# stand-ins, every S3 call they make is checked for its owner above.
fresh
MUSTER_IAM_WAIT_SECONDS=0 STUB_COPYCHECK_ROLE=muster-dev-evidencecopycheckrole STUB_REBUILD_ROLE=muster-dev-rebuildrole \
  STUB_RESTORE_STAGE=observations bash "$SCRIPT" "$TMPD/cfg.json" > /dev/null 2>&1
grep -q 's3api get-bucket-replication' "$AWS_LOG" && grep -q 's3api head-object' "$AWS_LOG" &&
  ok "the copy checker's probes run against the stand-ins" || bad "copy checker probes did not run"

[[ -s "$OWNERLESS_LOG" ]] && bad "an S3 call without the bucket's owner, of $(wc -l < "$OWNERLESS_LOG"): $(head -1 "$OWNERLESS_LOG")" ||
  ok "no scenario made an S3 call without the bucket's owner"

[[ $fails -eq 0 ]] && echo "PASS verify-archiver-iam" || { echo "FAIL verify-archiver-iam ($fails)"; exit 1; }
