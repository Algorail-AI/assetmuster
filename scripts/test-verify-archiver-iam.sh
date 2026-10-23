#!/usr/bin/env bash
# Tests for scripts/verify-archiver-iam.sh. Offline: aws is a stub on PATH that logs every call.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/verify-archiver-iam.sh"
TMPD="$(mktemp -d)"; trap 'rm -rf "$TMPD"' EXIT
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

mkdir -p "$TMPD/bin"
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
# STUB_DENY: any call whose arguments contain it is refused, as a policy not yet in effect would be.
if [[ -n "${STUB_DENY:-}" && "$*" == *"$STUB_DENY"* ]]; then
  echo "An error occurred (AccessDeniedException) when calling the operation: not authorized" >&2
  exit 254
fi
case "$*" in
  *get-caller-identity*) echo "{\"Account\":\"${STUB_ACCOUNT:-123456789012}\",\"Arn\":\"${STUB_ARN:-arn:aws:sts::123456789012:assumed-role/r/s}\"}" ;;
  *ArchiverRoleName*) echo "${STUB_ROLE-muster-dev-archiverrole}" ;;
  *ObservationsTableName*) echo "muster-dev-observations" ;;
  *EvidenceBucketName*) echo "muster-dev-evidence" ;;
  *"iam get-role --role-name r "*) echo "arn:aws:iam::123456789012:role/r" ;;
  *"iam get-role"*) [[ -n "${STUB_ROLE_EXISTS:-}" ]] && echo '{}' || exit 254 ;;
  *ControlTableName*) echo "muster-dev-control" ;;
  *list-attached-role-policies*) echo "" ;;
  *"sts assume-role"*) echo '{"AccessKeyId":"AK","SecretAccessKey":"SK","SessionToken":"ST"}' ;;
  *"dynamodb get-item"*) echo '{"Item":{"pk":{"S":"x"}}}' ;;
  *transact-write-items*)
    # STUB_TX_REPEAT: the first transaction commits; every later one is cancelled this way.
    n=$(($(cat "$TX_COUNT" 2>/dev/null || echo 0) + 1)); echo "$n" > "$TX_COUNT"
    if [[ $n -gt 1 && -n "${STUB_TX_REPEAT:-}" ]]; then
      echo "An error occurred (TransactionCanceledException) when calling the TransactWriteItems operation: Transaction cancelled, please refer cancellation reasons for specific reasons [$STUB_TX_REPEAT]" >&2
      exit 254
    fi ;;
  *IngestRoleName*) echo "muster-dev-ingestrole" ;;
  *AdminRoleName*) echo "muster-dev-adminrole" ;;
  *ReadRoleName*) echo "None" ;;
  *WorkerRoleName*) echo "None" ;;
  *RebuildRoleName*) echo "${STUB_REBUILD_ROLE:-None}" ;;
  *RebuildFunctionName*) echo "${STUB_REBUILD_ROLE:+muster-dev-rebuild}" ;;
  *RebuildTargetTable*) echo "${STUB_REBUILD_ROLE:+muster-dev-inventory-g2}" ;;
  *RestoreStage*) echo "${STUB_RESTORE_STAGE:-None}" ;;
  *RestoreObservationsTable*) echo "${STUB_RESTORE_OBS:-muster-dev-observations-g2}" ;;
  *RestoreControlTable*) echo "muster-dev-control-g2" ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$TMPD/bin/aws"
export PATH="$TMPD/bin:$PATH" AWS_LOG="$TMPD/aws.log" TX_COUNT="$TMPD/tx.count"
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

# The repeated ingest transaction must be refused by its own condition. A cancellation for any
# other reason (throttling, a conflict) proves nothing about IAM and must fail the check.
for reason in "ThrottlingError, None" "TransactionConflict, None"; do
  : > "$AWS_LOG"; rm -f "$TX_COUNT"
  out=$(STUB_TX_REPEAT="$reason" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
  grep -q "^FAIL ingest: the repeat is refused by its condition, not by IAM" <<<"$out" &&
    ok "a repeat cancelled by '$reason' fails the transaction check" ||
    bad "a repeat cancelled by '$reason' was accepted"
done
: > "$AWS_LOG"; rm -f "$TX_COUNT"
out=$(STUB_TX_REPEAT="ConditionalCheckFailed, None" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^ok   ingest: the repeat is refused by its condition, not by IAM" <<<"$out" &&
  ok "a repeat cancelled by its condition passes the transaction check" ||
  bad "a conditional cancellation was not accepted"

# A restore's observations stage is probed against its fresh tables, never with fresh = live.
: > "$AWS_LOG"; rm -f "$TX_COUNT"
out=$(STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_RESTORE_STAGE=observations bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "put-item --region example-region-1 --table-name muster-dev-observations-g2" "$AWS_LOG" &&
  grep -q "^ok   restore: to-do put in the fresh observations table" <<<"$out" &&
  ! grep -q "^ok   rebuild: standalone head put in the target" <<<"$out" &&
  ok "the restore observations stage is probed on the fresh tables" || bad "restore observations stage probes"
grep -q "delete-item --region example-region-1 --table-name muster-dev-control-g2" "$AWS_LOG" &&
  ok "cleanup removes restore probe items from the fresh tables" || bad "restore cleanup"
: > "$AWS_LOG"
out=$(STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_RESTORE_STAGE=observations STUB_RESTORE_OBS=muster-dev-observations \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"fresh tables are the live ones"* ]] && ok "fresh tables equal to live ones are refused" ||
  bad "fresh = live (rc=$rc)"

# A role whose copied policies never take effect within the wait is reported once as a timeout,
# and its other probes are skipped, not reported as wrong; the next role is probed as usual.
: > "$AWS_LOG"; rm -f "$TX_COUNT"
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_DENY="--table-name muster-dev-control --item" bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -ne 0 ]] && grep -q "^FAIL admin: timed out waiting for its policies .*still refused after 0s" <<<"$out" &&
  grep -q "^skip admin: write to MERGEENGINE" <<<"$out" && ! grep -q "^FAIL admin: write to\|^ok   admin:" <<<"$out" &&
  grep -q "^ok   ingest: observation and to-do committed" <<<"$out" && grep -q "failed, [1-9][0-9]* skipped$" <<<"$out" &&
  ok "an unsettled role is one timeout failure, its probes skipped" || bad "admin timeout ($rc): $(grep -E '^(FAIL|skip) admin' <<<"$out" | head -3)"
# The 2026-10-23 case: the rebuild's target put still refused when its probes began.
: > "$AWS_LOG"; rm -f "$TX_COUNT"
out=$(MUSTER_IAM_WAIT_SECONDS=0 STUB_REBUILD_ROLE=muster-dev-rebuildrole STUB_DENY="--table-name muster-dev-inventory-g2" \
  bash "$SCRIPT" "$TMPD/cfg.json" 2>&1)
grep -q "^FAIL rebuild: timed out waiting for its policies" <<<"$out" && ! grep -q "want allowed" <<<"$out" &&
  grep -q "^skip rebuild: standalone head put in the target" <<<"$out" &&
  ok "a rebuild role still propagating is reported as a timeout, not a refusal" || bad "rebuild timeout: $(grep -E '^FAIL rebuild' <<<"$out" | head -2)"

[[ $fails -eq 0 ]] && echo "PASS verify-archiver-iam" || { echo "FAIL verify-archiver-iam ($fails)"; exit 1; }
