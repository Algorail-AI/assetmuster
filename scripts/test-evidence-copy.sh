#!/usr/bin/env bash
# Tests for scripts/evidence-copy-backfill.sh and scripts/evidence-copy-back.sh (ADR-0020).
# Offline: aws and pnpm are stubs on PATH.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKFILL="$HERE/evidence-copy-backfill.sh"
COPYBACK="$HERE/evidence-copy-back.sh"
TMPD="$(mktemp -d)" || { echo "test-evidence-copy: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMPD"' EXIT
[[ -n "$TMPD" && -d "$TMPD" && "$TMPD" != / ]] || exit 1 # never carry on with an empty or root path
# Real AWS settings never reach the stubs or their logs: every AWS_ variable is dropped here.
for v in $(compgen -e); do [[ $v == AWS_* ]] && unset "$v"; done
# Nor do the AWS config and credentials files or the instance role: a call a stub misses fails.
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

mkdir -p "$TMPD/bin" "$TMPD/stub"
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
case "$*" in
  *get-caller-identity*) echo 111111111111 ;;
  *"OutputKey=='EvidenceBucketName'"*) echo "${STUB_EVIDENCE-muster-dev-evidence}" ;;
  *"OutputKey=='EvidenceCopyBucketName'"*) echo "${STUB_COPY-muster-dev-evidence-copy-111111111111-us-west-2}" ;;
  *"OutputKey=='EvidenceCopyRegion'"*) echo "${STUB_COPY_REGION-us-west-2}" ;;
  *"OutputKey=='EvidenceBackfillRoleArn'"*) echo "arn:aws:iam::111111111111:role/muster-dev-evidence-backfill" ;;
  *NumberOfObjects*) echo "${STUB_OBJECTS:-44000.0}" ;;
  *create-job*) [[ -n "${STUB_CREATE_FAIL:-}" ]] && exit 254; echo "job-1" ;;
  *describe-job*)
    n=$(($(cat "$TMPD_STUB/polls" 2>/dev/null || echo 0) + 1)); echo "$n" > "$TMPD_STUB/polls"
    if [[ $n -lt 2 ]]; then status=Active; else status=${STUB_STATUS:-Complete}; fi
    jq -cn --arg s "$status" --argjson t "${STUB_TOTAL:-10}" --argjson d "${STUB_DONE:-10}" --argjson f "${STUB_FAILED:-0}" \
      '{Job: {Status: $s, ProgressSummary: {TotalNumberOfTasks: $t, NumberOfTasksSucceeded: $d, NumberOfTasksFailed: $f},
        FailureReasons: (if $s == "Failed" then [{FailureCode: $code, FailureReason: $why}] else [] end)}}' \
      --arg code "${STUB_REASON_CODE:-AccessDenied}" --arg why "${STUB_REASON:-no}" ;;
  *"list-objects-v2"*muster-dev-evidence-copy*) printf '%b\n' "${STUB_COPY_LIST:-a\t1\nb\t2}" ;;
  *"list-objects-v2"*) printf '%b\n' "${STUB_EVIDENCE_LIST:-a\t1\nb\t2}" ;;
  *) echo "unexpected aws $*" >&2; exit 99 ;;
esac
EOF
cat > "$TMPD/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
echo "PNPM $*" >> "$AWS_LOG"
[[ -n "${STUB_CLI_CRASH:-}" ]] && { echo "copy-back: AccessDenied: no"; exit 1; }
if [[ -n "${STUB_REPORT:-}" ]]; then echo "$STUB_REPORT"; else
  echo '{"files":5,"probesLeftOut":1,"written":4,"alreadyPresent":0,"presentButDifferent":[],"laterVersionsDiffer":[],"missingAfter":[],"failed":[]}'
fi
exit "${STUB_CLI_RC:-0}"
EOF
cat > "$TMPD/bin/sleep" <<'EOF'
#!/usr/bin/env bash
echo "SLEEP $*" >> "$AWS_LOG"
EOF
chmod +x "$TMPD/bin/"*
export PATH="$TMPD/bin:$PATH" TMPD_STUB="$TMPD/stub" AWS_LOG="$TMPD/aws.log"

cfg() { # cfg NAME JQ-EDIT
  jq "${2:-.}" > "$TMPD/$1.json" <<'EOF'
{ "environment": "dev", "namePrefix": "muster", "account": "111111111111", "region": "us-east-1",
  "evidenceCopy": { "enabled": true, "region": "us-west-2" } }
EOF
}
run() { # run SCRIPT ARGS... ; sets rc, out
  : > "$AWS_LOG"; rm -f "$TMPD/stub/"*
  out=$("$@" 2>&1 </dev/null); rc=$?
}
cfg dev
cfg off '.evidenceCopy.enabled = false'

# ---- Backfill.
run "$BACKFILL" "$TMPD/off.json" --yes
[[ $rc -eq 2 && "$out" == *"has no evidence copy"* ]] && ! grep -q create-job "$AWS_LOG" && ok "backfill refuses without a copy" || bad "no copy ($rc): $out"

run "$BACKFILL" "$TMPD/dev.json"
[[ $rc -eq 2 && "$out" == *"not started"* ]] && ! grep -q create-job "$AWS_LOG" && ok "backfill asks first, and a no starts nothing" || bad "asks ($rc): $out"

run "$BACKFILL" "$TMPD/dev.json" --yes
job=$(grep create-job "$AWS_LOG")
[[ $rc -eq 0 && "$out" == *"about 44000 files"*'$0.51'* && "$out" == *"10 of 10 copied, 0 failed"* ]] &&
  [[ "$job" == *'"ObjectReplicationStatuses":["NONE","FAILED"]'* && "$job" == *'"EnableManifestOutput":false'* ]] &&
  [[ "$job" == *'--report {"Enabled":false}'* && "$job" == *"role/muster-dev-evidence-backfill"* ]] &&
  [[ "$job" == *'"SourceBucket":"arn:aws:s3:::muster-dev-evidence"'* && "$job" == *'"ExpectedBucketOwner":"111111111111"'* ]] &&
  grep -q "SLEEP 30" "$AWS_LOG" && ! grep -q list-objects-v2 "$AWS_LOG" &&
  ok "backfill copies NONE and FAILED files, writes no manifest or report, waits for the job" || bad "backfill ($rc): $out / $job"

cfg elsewhere '.account = "222222222222"'
run "$BACKFILL" "$TMPD/elsewhere.json" --yes
[[ $rc -eq 2 && "$out" == *"is for account 222222222222, but these credentials are for 111111111111"* ]] && ! grep -q create-job "$AWS_LOG" &&
  ok "backfill runs only as the account the configuration names, the evidence bucket's owner" || bad "backfill other account ($rc): $out"
cfg noaccount 'del(.account)'
run "$BACKFILL" "$TMPD/noaccount.json" --yes
[[ $rc -eq 2 && "$out" == *"is for account (none named)"* ]] && ! grep -q create-job "$AWS_LOG" &&
  ok "backfill needs the configuration to name the bucket's owner" || bad "backfill no account ($rc): $out"
cfg dev
run "$BACKFILL" "$TMPD/dev.json" --yes --all
grep create-job "$AWS_LOG" | grep -c '"ObjectReplicationStatuses":\["NONE","FAILED","COMPLETED"\]' >/dev/null && [[ $rc -eq 0 ]] &&
  ok "--all also copies files sent to an old copy" || bad "--all ($rc): $out"

STUB_DONE=8 STUB_FAILED=2 run "$BACKFILL" "$TMPD/dev.json" --yes
[[ $rc -eq 1 && "$out" == *"2 files were not copied"*"a rerun picks up the failed files"* ]] && ok "failed tasks fail the backfill and say to rerun" || bad "failed tasks ($rc): $out"

STUB_STATUS=Failed run "$BACKFILL" "$TMPD/dev.json" --yes
[[ $rc -eq 1 && "$out" == *"job job-1 Failed: AccessDenied no"* ]] && ok "a failed job says why" || bad "failed job ($rc): $out"

EMPTY='Manifest generation found no keys matching the filter criteria.'
STUB_STATUS=Failed STUB_TOTAL=0 STUB_DONE=0 STUB_REASON_CODE=InvalidManifestContent STUB_REASON="$EMPTY" \
  run "$BACKFILL" "$TMPD/dev.json" --yes --verify
[[ $rc -eq 0 && "$out" == *"found nothing to copy: no file has replication status NONE,FAILED"* &&
  "$out" == *"holds all 2 evidence files"* ]] && ok "a job with nothing to copy succeeds and still verifies" ||
  bad "nothing to copy ($rc): $out"

STUB_STATUS=Failed STUB_TOTAL=0 STUB_DONE=0 STUB_REASON_CODE=InvalidManifestContent STUB_REASON='Manifest is malformed' \
  run "$BACKFILL" "$TMPD/dev.json" --yes --verify
[[ $rc -eq 1 && "$out" == *"Failed: InvalidManifestContent Manifest is malformed"* && "$out" != *"holds all"* ]] &&
  ok "any other manifest failure still fails" || bad "other manifest failure ($rc): $out"

STUB_STATUS=Failed STUB_TOTAL=0 STUB_DONE=0 STUB_REASON="$EMPTY" run "$BACKFILL" "$TMPD/dev.json" --yes
[[ $rc -eq 1 ]] && ok "the empty-list reason counts only with its own failure code" || bad "wrong code ($rc): $out"

STUB_CREATE_FAIL=1 run "$BACKFILL" "$TMPD/dev.json" --yes
[[ $rc -eq 1 && "$out" == *"the job was not created"* ]] && ok "a refused job fails" || bad "create fails ($rc): $out"

STUB_COPY=None run "$BACKFILL" "$TMPD/dev.json" --yes
[[ $rc -eq 2 && "$out" == *"deploy"* ]] && ok "backfill refuses before the copy is deployed" || bad "undeployed ($rc): $out"

STUB_OBJECTS=None run "$BACKFILL" "$TMPD/dev.json" --yes
[[ $rc -eq 0 && "$out" == *"S3 has not counted"* ]] && ok "backfill still runs before S3's first daily count" || bad "no count ($rc): $out"

run "$BACKFILL" "$TMPD/dev.json" --verify-only
[[ $rc -eq 0 && "$out" == *"holds all 2 evidence files"* ]] && ! grep -q create-job "$AWS_LOG" &&
  grep -q -- "--region us-west-2 --bucket muster-dev-evidence-copy-111111111111-us-west-2 --expected-bucket-owner 111111111111" "$AWS_LOG" &&
  grep -q -- "--region us-east-1 --bucket muster-dev-evidence --expected-bucket-owner 111111111111" "$AWS_LOG" &&
  ok "--verify-only checks without a job, listing each bucket in its region as its owner's" || bad "verify-only ($rc): $out"

cfg other '.evidenceCopy.account = "222222222222"'
run "$BACKFILL" "$TMPD/other.json" --verify-only
grep -q -- "muster-dev-evidence-copy-111111111111-us-west-2 --expected-bucket-owner 222222222222" "$AWS_LOG" &&
  ok "--verify lists a copy in another account as that account's bucket" || bad "verify other owner ($rc): $(grep list-objects "$AWS_LOG")"

STUB_COPY_LIST='a\t1\nb\t3\nz\t9' STUB_EVIDENCE_LIST='a\t1\nb\t2\nc\t4' run "$BACKFILL" "$TMPD/dev.json" --verify-only
[[ $rc -eq 1 && "$out" == *"not in the copy: b"*"not in the copy: c"*"2 of 3 evidence files"* ]] &&
  ok "--verify finds a missing file and one at another size" || bad "verify gaps ($rc): $out"

STUB_COPY_LIST='None' STUB_EVIDENCE_LIST='None' run "$BACKFILL" "$TMPD/dev.json" --verify-only
[[ $rc -eq 0 && "$out" == *"holds all 0 evidence files"* ]] && ok "--verify handles empty buckets" || bad "verify empty ($rc): $out"

# A comparison that fails, writing nothing, is a failure, not "the copy holds every file".
mkdir -p "$TMPD/badcomm"
printf '#!/usr/bin/env bash\nexit 1\n' > "$TMPD/badcomm/comm"
chmod +x "$TMPD/badcomm/comm"
STUB_COPY_LIST='a\t1' STUB_EVIDENCE_LIST='a\t1\nb\t2' PATH="$TMPD/badcomm:$PATH" run "$BACKFILL" "$TMPD/dev.json" --verify-only
[[ $rc -eq 1 && "$out" == *"cannot compare the listings"* && "$out" != *"holds all"* ]] &&
  ok "--verify fails when the comparison fails" || bad "verify with a failed comparison ($rc): $out"

run "$BACKFILL" "$TMPD/dev.json" --verify-only --all
[[ $rc -eq 2 ]] && ok "--all cannot go with --verify-only" || bad "all+verify-only ($rc)"

# ---- Copy-back.
run "$COPYBACK" "$TMPD/dev.json"
[[ $rc -eq 2 && "$out" == *"not started"* ]] && ! grep -q PNPM "$AWS_LOG" && ok "copy-back asks first" || bad "copy-back asks ($rc): $out"

run "$COPYBACK" "$TMPD/dev.json" --yes
cli=$(grep PNPM "$AWS_LOG")
[[ $rc -eq 0 && "$cli" == *"--from muster-dev-evidence-copy-111111111111-us-west-2 --from-region us-west-2 --from-account 111111111111 --into muster-dev-evidence --into-region us-east-1 --into-account 111111111111"* ]] &&
  [[ "$out" == *'about $0.46, plus $0.02/GB between regions'* && "$out" == *"5 files in the copy: 4 copied, 0 already there, 1 IAM probe files left out"* ]] &&
  [[ "$out" == *"run scripts/restore.sh next"* ]] &&
  ok "copy-back restores the copy into the evidence bucket by default" || bad "copy-back ($rc): $out / $cli"

STUB_OBJECTS=None run "$COPYBACK" "$TMPD/dev.json" --yes
[[ $rc -eq 0 && "$out" == *"S3 has not counted the copy yet"* && "$out" != *'$0.00'* ]] &&
  ok "copy-back says when S3 has not counted a new copy yet, instead of estimating \$0" || bad "uncounted copy ($rc): $out"

run "$COPYBACK" "$TMPD/dev.json" --yes --into scratch-drill
grep PNPM "$AWS_LOG" | grep -c -- "--into scratch-drill --into-region us-east-1" >/dev/null && ok "--into names a scratch bucket" || bad "--into ($rc)"

STUB_COPY=None STUB_COPY_REGION=None run "$COPYBACK" "$TMPD/dev.json" --yes
grep PNPM "$AWS_LOG" | grep -c -- "--from muster-dev-evidence-copy-111111111111-us-west-2 --from-region us-west-2" >/dev/null &&
  ok "copy-back finds the copy from the configuration when the storage stack is gone" || bad "fallback ($rc): $(grep PNPM "$AWS_LOG")"

STUB_EVIDENCE=None run "$COPYBACK" "$TMPD/dev.json" --yes
[[ $rc -eq 2 && "$out" == *"name the target with --into"* ]] && ok "copy-back needs a target" || bad "no target ($rc): $out"

run "$COPYBACK" "$TMPD/dev.json" --yes --into muster-dev-evidence-copy-111111111111-us-west-2
[[ $rc -eq 2 && "$out" == *"same bucket"* ]] && ! grep -q PNPM "$AWS_LOG" && ok "copy-back refuses to copy the copy into itself" || bad "same ($rc): $out"

STUB_CLI_RC=1 STUB_REPORT='{"files":3,"probesLeftOut":0,"written":1,"alreadyPresent":0,"presentButDifferent":["k1"],"laterVersionsDiffer":["k2"],"missingAfter":["k3"],"failed":["k3"]}' \
  run "$COPYBACK" "$TMPD/dev.json" --yes
[[ $rc -eq 1 && "$out" == *"different content (left alone): k1"* && "$out" == *"later version with different content (the first was copied): k2"* ]] &&
  [[ "$out" == *"could not copy: k3"* && "$out" == *"not in the target afterwards, or at another size: k3"* && "$out" == *"need a person"* ]] &&
  ok "copy-back lists everything that needs a person" || bad "problems ($rc): $out"

STUB_CLI_CRASH=1 run "$COPYBACK" "$TMPD/dev.json" --yes
[[ $rc -eq 1 && "$out" == *"did not finish: copy-back: AccessDenied: no"* ]] && ok "a crashed copy-back says why" || bad "crash ($rc): $out"

run "$COPYBACK" "$TMPD/off.json" --yes
[[ $rc -eq 2 && "$out" == *"name one with --from"* ]] && ok "copy-back needs a copy" || bad "no copy ($rc): $out"

run "$COPYBACK" "$TMPD/other.json" --yes
grep PNPM "$AWS_LOG" | grep -c -- "--from-account 222222222222 --into muster-dev-evidence --into-region us-east-1 --into-account 111111111111" >/dev/null &&
  ok "copy-back reads a copy in another account only as that account's bucket" || bad "other owner ($rc): $(grep PNPM "$AWS_LOG")"

run "$COPYBACK" "$TMPD/dev.json" --yes --from-account 12345
[[ $rc -eq 2 && "$out" == *"--from-account must be a 12-digit account id"* ]] && ! grep -q PNPM "$AWS_LOG" &&
  ok "copy-back refuses an owner that is not an account id" || bad "bad owner ($rc): $out"

# A configuration value is data, never jq code: a quote in it cannot reach jq's program.
cfg inject '.evidenceCopy.account = "\" + $ENV.HOME + \"" | .evidenceCopy.region = "\" + $ENV.HOME + \""'
STUB_COPY=None STUB_COPY_REGION=None run "$COPYBACK" "$TMPD/inject.json" --yes
[[ $rc -eq 2 && "$out" == *"--from-account must be a 12-digit account id"* && "$out" != *"$HOME"* ]] && ! grep -q PNPM "$AWS_LOG" &&
  ok "copy-back treats configuration values as data, not jq code" || bad "jq injection ($rc): $out"

STUB_CLI_RC=1 STUB_REPORT='{"files":2,"probesLeftOut":0,"written":1,"alreadyPresent":0,"unexpectedKeys":["notes/readme.txt"],"presentButDifferent":[],"laterVersionsDiffer":[],"missingAfter":[],"failed":[]}' \
  run "$COPYBACK" "$TMPD/dev.json" --yes
[[ $rc -eq 1 && "$out" == *"not the shape of an evidence file, so not copied: notes/readme.txt"* ]] &&
  ok "copy-back lists files that are not evidence" || bad "unexpected keys ($rc): $out"

echo
if [[ $fails -gt 0 ]]; then echo "$fails failed"; exit 1; fi
echo "all passed"
