#!/usr/bin/env bash
# Tests for scripts/remerge-now.sh. Offline: aws is a stub on PATH that logs every call.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/remerge-now.sh"
TMPD="$(mktemp -d)" || { echo "test-remerge-now: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMPD"' EXIT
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
case "$*" in
  *get-caller-identity*) echo "${STUB_ACCOUNT:-123456789012}" ;;
  *describe-stacks*)
    [[ -z "${STUB_NOSTACK:-}" ]] || { echo "An error occurred (Throttling)" >&2; exit 254; }
    [[ -z "${STUB_GONE:-}" ]] || { printf '\naws: [ERROR]: An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id muster-dev-processing does not exist\n' >&2; exit 254; }
    owner=${STUB_OWNER-muster dev}
    jq -n --arg p "${owner% *}" --arg e "${owner#* }" --arg f "${STUB_FUNCTION-muster-dev-remerge}" --arg z "${STUB_PAUSED:-false}" \
      '{Stacks: [{StackName: "muster-dev-processing", StackStatus: "UPDATE_COMPLETE",
        StackId: "arn:aws:cloudformation:example-region-1:123456789012:stack/muster-dev-processing/p1", Tags: [{Key: "muster:prefix", Value: $p}, {Key: "muster:environment", Value: $e}] | map(select(.Value != "-")),
        Outputs: [{OutputKey: "Paused", OutputValue: $z}, {OutputKey: "RemergeFunctionName", OutputValue: $f}] | map(select(.OutputValue != ""))}]}' ;;
  *"lambda invoke"*)
    if [[ -n "${STUB_THROTTLED:-}" ]]; then
      echo "An error occurred (TooManyRequestsException) when calling the Invoke operation: Rate Exceeded." >&2
      exit 254
    fi
    for out; do :; done # the last argument is the output file
    report=${STUB_REPORT:-}
    [[ -n "$report" ]] || report='{"passes":2,"clean":true,"shardsDone":0,"merged":3,"failed":0}'
    printf '%s' "$report" > "$out"
    if [[ -n "${STUB_FUNCTION_ERROR:-}" ]]; then echo '{"StatusCode":200,"FunctionError":"Unhandled"}'
    else echo '{"StatusCode":200}'; fi ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$TMPD/bin/aws"
export PATH="$TMPD/bin:$PATH" AWS_LOG="$TMPD/aws.log"
printf '{"namePrefix":"muster","environment":"dev","region":"example-region-1","account":"123456789012"}\n' > "$TMPD/cfg.json"
# Each fixture below must be the JSON it claims to be.
for f in '{"passes":0,"clean":false,"shardsDone":5,"merged":40,"failed":0}' \
  '{"passes":1,"clean":false,"shardsDone":0,"merged":2,"failed":1}'; do
  jq -e . <<<"$f" >/dev/null || { echo "FAIL: fixture is not JSON: $f"; exit 1; }
done
run() { : > "$AWS_LOG"; out=$(bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?; }

bash -n "$SCRIPT" && ok "parses" || bad "syntax error"
out=$(bash "$SCRIPT" --help); rc=$?
[[ $rc -eq 0 && "$out" == *"Run the re-merge pass now"* ]] && ok "--help prints usage" || bad "--help (rc=$rc)"
bash "$SCRIPT" "$TMPD/missing.json" >/dev/null 2>&1; rc=$?
[[ $rc -eq 2 ]] && ok "missing config exits 2" || bad "missing config exited $rc"

run
[[ $rc -eq 0 && "$out" == *"complete, as indexed"* ]] &&
  grep -q -- "lambda invoke --region example-region-1 --function-name muster-dev-remerge --cli-read-timeout 960" "$AWS_LOG" &&
  ok "a clean run is reported as every asset current" || bad "clean run (rc=$rc): $out"

STUB_ACCOUNT=999999999999 run
[[ $rc -eq 2 && "$out" == *"not 123456789012"* ]] && ! grep -q "lambda invoke\|describe-stacks" "$AWS_LOG" &&
  ok "credentials for another account are refused before anything is read or invoked" || bad "account (rc=$rc)"

for owner in 'muster-dev x' 'other dev' '- dev' 'muster -' '- -'; do
  STUB_OWNER=$owner run
  [[ $rc -eq 2 && "$out" == *"is not tagged as prefix muster, environment dev"* ]] && ! grep -q "lambda invoke" "$AWS_LOG" &&
    ok "another installation's stack of the same name is refused ($owner)" || bad "owner $owner (rc=$rc): $out"
done

STUB_NOSTACK=1 run
[[ $rc -eq 2 && "$out" == *"cannot read stack muster-dev-processing"* ]] && ! grep -q "lambda invoke" "$AWS_LOG" &&
  ok "a stack that cannot be read runs nothing" || bad "unreadable stack (rc=$rc): $out"
STUB_GONE=1 run
[[ $rc -eq 2 && "$out" == *"does not exist; is processing enabled and deployed?"* ]] && ! grep -q "lambda invoke" "$AWS_LOG" &&
  ok "a stack that does not exist says so" || bad "no stack (rc=$rc): $out"

STUB_REPORT='not json' run
[[ $rc -eq 1 && "$out" == *"report is not what the pass returns"* ]] && ok "a report that is not the pass's fails" ||
  bad "bad report (rc=$rc): $out"

STUB_FUNCTION='' run
[[ $rc -eq 2 && "$out" == *"is processing enabled"* ]] && ! grep -q "lambda invoke" "$AWS_LOG" &&
  ok "no deployed pass is refused before any invoke" || bad "no function (rc=$rc)"

STUB_PAUSED=true run
[[ $rc -eq 2 && "$out" == *"paused"* ]] && ! grep -q "lambda invoke" "$AWS_LOG" &&
  ok "a paused pipeline is refused before any invoke" || bad "paused (rc=$rc)"

STUB_THROTTLED=1 run
[[ $rc -eq 3 && "$out" == *"already in progress"* ]] && ok "a run in progress exits 3" || bad "throttled (rc=$rc)"

STUB_FUNCTION_ERROR=1 STUB_REPORT='{"errorMessage":"schema or registry pointer is missing"}' run
[[ $rc -eq 1 && "$out" == *"the run failed: schema or registry pointer is missing"* ]] &&
  ok "a failed run exits 1 with its error" || bad "function error (rc=$rc): $out"

STUB_REPORT='{"passes":0,"clean":false,"shardsDone":5,"merged":40,"failed":0}' run
[[ $rc -eq 0 && "$out" == *"ran out of time part-way"* ]] && ok "a run cut short says to run again" || bad "partial: $out"

STUB_REPORT='{"passes":1,"clean":false,"shardsDone":0,"merged":0,"failed":0,"newerEngine":3}' run
[[ $rc -eq 0 && "$out" == *"3 record(s) were merged by a newer merge engine"*"repair rebuild"* ]] &&
  ok "records a newer engine merged are reported, with what to do" || bad "newer: $out"

STUB_REPORT='{"passes":1,"clean":false,"shardsDone":0,"merged":2,"failed":1}' run
[[ $rc -eq 0 && "$out" == *"1 asset(s) failed to merge"*"/muster/dev/remerge"* ]] &&
  ok "failures point at the function's log" || bad "failures: $out"

[[ $fails -eq 0 ]] && echo "PASS remerge-now" || { echo "FAIL remerge-now ($fails)"; exit 1; }
