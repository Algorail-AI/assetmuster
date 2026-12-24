#!/usr/bin/env bash
# Tests for scripts/smoke-dev.sh. Offline: aws and curl are replaced by stubs on PATH.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SMOKE="$HERE/smoke-dev.sh"
TMPD="$(mktemp -d)" || { echo "test-smoke-dev: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMPD"' EXIT
[[ -n "$TMPD" && -d "$TMPD" && "$TMPD" != / ]] || exit 1 # never carry on with an empty or root path
# Real AWS settings never reach the stubs or their logs: every AWS_ variable is dropped here.
for v in $(compgen -e); do [[ $v == AWS_* ]] && unset "$v"; done
# Nor do the AWS config and credentials files or the instance role: a call a stub misses fails.
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

# Stubs. aws answers the handful of calls the script makes; curl logs its arguments (and any
# -K config it was handed) and answers with a status code chosen by HTTP method.
mkdir -p "$TMPD/bin"
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "AWS $*" >> "${AWS_LOG:-/dev/null}"
for a in "$@"; do [[ "$a" == file://* ]] && { printf 'INPUT '; cat "${a#file://}"; echo; } >> "${AWS_LOG:-/dev/null}"; done
[[ "$*" == *admin-delete-user* && -n "${DELETE_USER_FAILS:-}" ]] && { echo "An error occurred (InternalErrorException)" >&2; exit 254; }
[[ "$*" == *admin-create-user* && -n "${CREATE_USER_FAILS:-}" ]] && { echo "An error occurred ($CREATE_USER_FAILS)" >&2; exit 254; }
if [[ "$*" == *admin-get-user* && -n "${GET_USER_MARKER+set}" ]]; then
  [[ -z "$GET_USER_MARKER" ]] && { echo "An error occurred (UserNotFoundException)" >&2; exit 254; }
  jq -cn --arg m "$GET_USER_MARKER" '{Username: "u", UserAttributes: [{Name: "nickname", Value: $m}]}'; exit 0
fi
[[ "$*" == *RemergeFunctionName* && -n "${REMERGE_FAILS:-}" ]] && { echo "An error occurred (Throttling) when calling the DescribeStacks operation: Rate exceeded" >&2; exit 254; }
[[ "$*" == *describe-stacks* && -n "${DESCRIBE_FAILS:-}" ]] && { echo "An error occurred ($DESCRIBE_FAILS) when calling the DescribeStacks operation: ${DESCRIBE_WHY:-Rate exceeded}" >&2; exit 254; }
case "$*" in
  *export-credentials*) echo '{"Version":1,"AccessKeyId":"AKIDEXAMPLE","SecretAccessKey":"fakefakefake","SessionToken":"faketokenfake"}' ;;
  *get-caller-identity*) echo "${STUB_ACCOUNT:-123456789012}" ;;
  *ApiUrl*) echo "https://api.example.com/" ;;
  *TokenUrl*) echo "https://auth.example.com/oauth2/token" ;;
  *IamRoutes*) echo "${STUB_IAM_ROUTES:-true}" ;;
  *PeopleTestClientId*) echo "${STUB_TEST_CLIENT-test-client}" ;;
  *) echo "stub-value" ;;
esac
EOF
cat > "$TMPD/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "ARGS $*" >> "$CURL_LOG"
prev=""
for a in "$@"; do [[ "$prev" == -K ]] && sed 's/^/CONFIG /' "$a" >> "$CURL_LOG"; prev=$a; done
case "$*" in
  *"-X DELETE"*) printf '%s' "${DELETE_CODE:-500}" ;;
  *"-X PUT"*) printf '%s' "${PUT_CODE:-500}" ;;
  *) printf '%s' "${DEFAULT_CODE:-500}" ;;
esac
EOF
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMPD/bin/pnpm"
chmod +x "$TMPD/bin/aws" "$TMPD/bin/curl" "$TMPD/bin/pnpm"
export PATH="$TMPD/bin:$PATH" CURL_LOG="$TMPD/curl.log"
STUB_SK=fakefakefake # the stub credentials' secret half; see the aws stub above
cfg() { printf '{"namePrefix":"muster","environment":"%s","region":"example-region-1","account":"123456789012"}\n' "$1" > "$TMPD/cfg.json"; }

bash -n "$SMOKE" && ok "parses" || bad "syntax error"

out=$(bash "$SMOKE" --help); rc=$?
[[ $rc -eq 0 && "$out" == *"Smoke test a deployed Muster environment"* ]] && ok "--help prints usage" || bad "--help (rc=$rc)"

# ---- Setup and safety refusals exit 2 and make no HTTP call.
bash "$SMOKE" "$TMPD/missing.json" >/dev/null 2>&1; rc=$?
[[ $rc -eq 2 ]] && ok "missing config exits 2" || bad "missing config exited $rc"
printf '{"namePrefix":"muster","environment":"dev","account":"123456789012"}\n' > "$TMPD/noregion.json"
bash "$SMOKE" "$TMPD/noregion.json" >/dev/null 2>&1; rc=$?
[[ $rc -eq 2 ]] && ok "config without region exits 2" || bad "config without region exited $rc"

: > "$CURL_LOG"; cfg prod
out=$(bash "$SMOKE" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"SMOKE_CONFIRM=prod"* && ! -s "$CURL_LOG" ]] &&
  ok "a non-dev environment is refused without SMOKE_CONFIRM" || bad "non-dev environment (rc=$rc)"
: > "$CURL_LOG"
SMOKE_CONFIRM=prod bash "$SMOKE" "$TMPD/cfg.json" >/dev/null 2>&1; rc=$?
[[ $rc -ne 2 && -s "$CURL_LOG" ]] && ok "SMOKE_CONFIRM=<environment> lets it proceed" || bad "SMOKE_CONFIRM (rc=$rc)"

: > "$CURL_LOG"; cfg dev
out=$(STUB_ACCOUNT=999999999999 bash "$SMOKE" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"account 999999999999"* && ! -s "$CURL_LOG" ]] &&
  ok "credentials for another account are refused" || bad "account mismatch (rc=$rc)"

: > "$CURL_LOG"; cfg dev
out=$(STUB_IAM_ROUTES=false bash "$SMOKE" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"iamRoutes off"* && ! -s "$CURL_LOG" ]] &&
  ok "a deployment without IAM routes is refused" || bad "iamRoutes off (rc=$rc)"
: > "$CURL_LOG"; cfg dev
out=$(STUB_TEST_CLIENT=None bash "$SMOKE" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"adminApi.testSignIn"* && ! -s "$CURL_LOG" ]] &&
  ok "dev without the test sign-in client is refused" || bad "no test client (rc=$rc)"

# ---- A broken API: the read-only preflight fails, the run fails, and nothing is written.
: > "$CURL_LOG"; cfg dev
out=$(bash "$SMOKE" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 1 && "$out" == *"FAIL GET /v1/schema"* ]] && ok "broken API fails the run with a per-check report" || bad "broken API (rc=$rc)"
! grep -qE -- '-X (PUT|POST|DELETE)' "$CURL_LOG" && ok "a failed preflight changes nothing" || bad "preflight failure still wrote"
grep -q 'aws:amz:example-region-1:execute-api' "$CURL_LOG" && ok "signs for the configured region" || bad "wrong signing region"
! grep '^ARGS' "$CURL_LOG" | grep -cE 'fakefakefake|faketokenfake' >/dev/null && grep -q '^CONFIG user = "AKIDEXAMPLE:fakefakefake"' "$CURL_LOG" &&
  ok "AWS secrets reach curl through -K config, never its command line" || bad "secrets on curl command line"

# ---- Pure helpers, sourced.
lib() { SMOKE_LIB_ONLY=1 source "$SMOKE"; }
(
  lib
  check a 200 200 >/dev/null; check b "200 201" 201 >/dev/null; check c 200 500 body >/dev/null
  true; expect $? d >/dev/null
  false; expect $? e >/dev/null
  # A detail computed by a command must not turn a failure into a pass.
  false; expect $? f "$(true)" >/dev/null
  [[ $PASS -eq 3 && $FAIL -eq 3 ]]
) && ok "check/expect count passes and failures, whatever the detail" || bad "check/expect bookkeeping"
(
  lib
  out=$(check status 204 500 '{"error":"boom"}')
  [[ "$out" == *"FAIL"*"got 500, want 204"* && "$out" == *'{"error":"boom"}'* ]]
) && ok "a failed check prints what it got, what it wanted, and the body" || bad "failure report"
(
  lib
  out=$(printf '{"collectorId":"c","credentials":{"clientId":"id","clientSecret":"s3cr3t"},"access_token":"t0k"}' | redact)
  [[ "$out" != *s3cr3t* && "$out" != *t0k* && "$out" == *'"clientId":"id"'* ]] || exit 1
  out=$(printf '<html>clientSecret=s3cr3t \033[31mred</html>' | redact)
  [[ "$out" != *s3cr3t* && "$out" != *$'\033'* && "$out" == *"not JSON"*"not shown"* ]]
) && ok "printed bodies have secrets redacted; a non-JSON body is never printed" || bad "redaction"
(
  lib
  TMP=$TMPD; COLLECTOR=smoke-x
  admin() { echo "$LIST" > "$TMP/body"; echo 200; }
  LIST='{"collectors":[{"collectorId":"smoke-x"}]}'; [[ "$(listed)" == 200 ]] || exit 1
  LIST='{"collectors":[]}'; [[ "$(listed)" == missing && "$(absent)" == gone ]] || exit 1
  LIST='{"oops":true}'; [[ "$(listed)" == malformed-list && "$(absent)" != gone ]] || exit 1
  LIST='{"collectors":[{"collectorId":"smoke-x"},42]}'; [[ "$(absent)" != gone ]] || exit 1
  LIST='not json'; [[ "$(absent)" != gone ]]
) && ok "an unreadable collector list never counts as the collector being gone" || bad "listed/absent"
(
  lib
  TMP=$TMPD; CLIENT_ID=id; CLIENT_SECRET=s
  token_request() { echo "$TOKBODY" > "$TMP/token"; echo "$TOKCODE"; }
  TOKCODE=400 TOKBODY='{"error":"invalid_client"}'; [[ "$(token_refused)" == refused ]] || exit 1
  TOKCODE=400 TOKBODY='{"error":"invalid_grant"}'; [[ "$(token_refused)" == refused ]] || exit 1
  TOKCODE=400 TOKBODY='{"error":"invalid_request"}'; [[ "$(token_refused)" == 400 ]] || exit 1
  TOKCODE=500 TOKBODY='{"error":"server_error"}'; [[ "$(token_refused)" == 500 ]] || exit 1
  TOKCODE=transport-error TOKBODY=''; [[ "$(token_refused)" == transport-error ]] || exit 1
  TOKCODE=200 TOKBODY='{"access_token":"t"}'; [[ "$(token_refused)" == token-issued ]]
) && ok "only an OAuth credential refusal counts as a revoked collector" || bad "token_refused"
(
  lib
  jwt="aaaa.bbbb.cccccccccccccccccccccccccccccc"
  t=$(tamper "$jwt")
  diff=0; for ((i = 0; i < ${#jwt}; i++)); do [[ "${jwt:i:1}" != "${t:i:1}" ]] && diff=$((diff + 1)); done
  [[ ${#t} -eq ${#jwt} && $diff -eq 1 && "${t%%.*}" == aaaa && $(tr -cd . <<<"$t" | wc -c) -eq 2 ]]
) && ok "tamper changes exactly one signature character" || bad "tamper"
(
  lib
  TMP=$TMPD; SETTLE_SECONDS=10; sleep() { :; }; echo 0 > "$TMPD/tries"
  # settle runs the command in a subshell, so the attempt count lives in a file.
  flaky() { local t; t=$(( $(cat "$TMPD/tries") + 1 )); echo $t > "$TMPD/tries"; if [[ $t -lt 3 ]]; then echo 403; else echo 202; fi; }
  out=$(settle "converges" 202 "" -- flaky)
  [[ "$out" == "ok "* && $(cat "$TMPD/tries") -eq 3 ]]
) && ok "settle retries until the expected result" || bad "settle retry"
(
  lib
  TMP=$TMPD; RUN=r; TOKEN=t; API=https://api.example.com; SMOKE_EMAIL=smoke-owner-r@example.com
  ingest() { echo '{"accepted":0,"duplicate":1}' > "$TMP/body"; echo 202; }
  [[ "$(next_obs smoke-test-a)" == 202-not-accepted ]] || exit 1
  ingest() { echo '{"accepted":1}' > "$TMP/body"; echo 202; }
  [[ "$(next_obs smoke-test-a)" == 202 ]] || exit 1
  a=$(observation s "smoke-r-$(date +%s%N)" | jq -r .observationId); b=$(observation s "smoke-r-$(date +%s%N)" | jq -r .observationId)
  [[ "$a" != "$b" ]]
) && ok "a duplicate never passes for an accepted observation" || bad "next_obs acceptance"
(
  lib
  SMOKE_EMAIL=smoke-owner-1@example.com
  b=$(per_item_batch smoke-test-a smoke-1-each)
  jq -e 'length == 3 and ([.[].observationId] == ["smoke-1-each-ok", "smoke-1-each-ahead", "smoke-1-each-inexact"])' \
    <<<"$b" >/dev/null || exit 1
  # Only the second is ahead, by an hour; each time is one the API reads.
  jq -e --argjson now "$(date +%s)" '[.[].observedAt | fromdate - $now] |
    (.[0] <= 5 and .[2] <= 5 and .[1] >= 3500 and .[1] <= 3700)' <<<"$b" >/dev/null || exit 2
  # 2^53 exactly, as the request carries it: one more than the largest exact integer.
  grep -q '"memoryGiB":9007199254740992[,}]' <<<"$b" || exit 3
  jq -e '[.[0], .[1]] | all(.attributes.memoryGiB == 4)' <<<"$b" >/dev/null || exit 4
) && ok "the per-observation batch holds one valid, one ahead of the clock, one inexact" ||
  bad "per_item_batch (case $?)"
(
  lib
  f="$TMPD/each-body"
  good='{"accepted":1,"duplicate":0,"rejected":2,"results":[
    {"index":0,"status":"accepted"},
    {"index":1,"status":"rejected","problems":[{"path":"observedAt",
      "message":"is more than 5 minutes after the request was received; check the collector'"'"'s clock"}]},
    {"index":2,"status":"rejected","problems":[{"path":"attributes.memoryGiB",
      "message":"number cannot be stored exactly: use zero or a magnitude from 1e-130 to 9,007,199,254,740,991 (send larger integers as strings)"}]}]}'
  echo "$good" > "$f"; [[ $(per_item_verdict "$f") == ok ]] || exit 1
  # Each way it can go wrong is named, never passed.
  for edit in '.accepted = 3 | .rejected = 0' '.results[0].status = "rejected"' \
    '.results[1].problems[0].path = "(envelope)"' '.results[1].problems += [.results[1].problems[0]]' \
    '.results[2].problems[0].message = "Too big: expected int to be <=9007199254740991"' \
    '.results[2].status = "duplicate"' 'del(.results[2].problems)'; do
    jq "$edit" <<<"$good" > "$f"
    v=$(per_item_verdict "$f"); [[ -n "$v" && "$v" != ok ]] || { echo "passed: $edit"; exit 2; }
  done
  echo 'not json' > "$f"; [[ $(per_item_verdict "$f") == "not a batch response" ]] || exit 3
) && ok "the per-observation verdict passes only each refusal by its own rule" ||
  bad "per_item_verdict (case $?)"
(
  lib
  TMP=$TMPD; SETTLE_SECONDS=0
  wrong_reason() { echo '{"error":"source is disabled"}' > "$TMP/body"; echo 403; }
  out=$(settle "reason" 403 "collector is disabled" -- wrong_reason)
  [[ "$out" == "FAIL "* ]]
) && ok "settle fails a refusal given for the wrong reason" || bad "settle reason"

(
  lib
  alarm() { printf '{"AlarmName":"m-dev-read-%s","Namespace":"%s","MetricName":"%s","Dimensions":[{"Name":"%s","Value":"%s"}%s]}' "$1" "$2" "$3" "$4" "$5" "${6:-}"; }
  throttles=$(alarm throttles AWS/Lambda Throttles FunctionName m-dev-read)
  gateway=$(alarm gateway-refusals Muster/Read GatewayRefusals Environment dev ',{"Name":"Prefix","Value":"m"}')
  units=$(alarm inventory-units AWS/DynamoDB ConsumedReadCapacityUnits TableName m-dev-inventory-g2)
  set_alarms() { printf '{"MetricAlarms":[%s]}' "$(IFS=,; echo "$*")" > "$TMPD/alarms.json"; }
  okay() { read_alarms_ok m dev m-dev-read m-dev-inventory-g2 "$TMPD/alarms.json"; }
  set_alarms "$throttles" "$gateway" "$units"
  okay || exit 1
  # Each must fail: the wrong function, a retired generation, another environment, an alarm
  # missing, and outputs the stacks did not give.
  set_alarms "$(alarm throttles AWS/Lambda Throttles FunctionName m-dev-export)" "$gateway" "$units"
  okay && exit 2
  set_alarms "$throttles" "$gateway" "${units/inventory-g2/inventory-g1}"
  okay && exit 3
  set_alarms "$throttles" "${gateway/\"dev\"/\"test\"}" "$units"
  okay && exit 4
  # Another installation's refusals in the same environment, and a series with no prefix.
  set_alarms "$throttles" "${gateway/\"Value\":\"m\"/\"Value\":\"other\"}" "$units"
  okay && exit 9
  set_alarms "$throttles" "$(alarm gateway-refusals Muster/Read GatewayRefusals Environment dev)" "$units"
  okay && exit 10
  set_alarms "$throttles" "$units"
  okay && exit 5
  # A missing stack output reads as None or nothing; it fails even if an alarm names the same.
  set_alarms "$(alarm throttles AWS/Lambda Throttles FunctionName None)" "$gateway" "$units"
  read_alarms_ok m dev None m-dev-inventory-g2 "$TMPD/alarms.json" && exit 6
  set_alarms "$throttles" "$gateway" "${units/m-dev-inventory-g2/}"
  read_alarms_ok m dev m-dev-read "" "$TMPD/alarms.json" && exit 7
  echo 'not json' > "$TMPD/alarms.json"
  okay && exit 8
  true
) && ok "the read alarms check passes only for the live function, environment and table" ||
  bad "read_alarms_ok (case $?)"
(
  lib
  # Synthetic ids. A subject need not be a UUID: Cognito does not promise its shape.
  line() { printf '{"requestId":"%s","ip":"192.0.2.1","personId":"%s","iamCaller":"%s","routeKey":"GET /v1/assets"}\n' "$@" > "$TMPD/line"; }
  names() { access_line_names "$1" "$2" "$3" "$TMPD/line"; }
  line Req-1= sub-0001 -
  names Req-1= personId sub-0001 || exit 1
  line Req-2= - AROAEXAMPLEID:smoke-session
  names Req-2= iamCaller AROAEXAMPLEID:smoke-session || exit 2
  # Each must fail: another person, the field left as "-", nothing expected, another request's
  # line, a field that is not an identity, two lines, and a line that is not JSON.
  line Req-1= sub-0001 -
  names Req-1= personId sub-0002 && exit 3
  names Req-1= iamCaller - && exit 4
  line Req-1= - -
  names Req-1= personId - && exit 5
  line Req-1= "" -
  names Req-1= personId "" && exit 6
  line Req-1= sub-0001 -
  names Req-9= personId sub-0001 && exit 7
  line "" sub-0001 -
  names "" personId sub-0001 && exit 15
  line Req-1= sub-0001 -
  names Req-1= ip 192.0.2.1 && exit 8
  line Req-1= sub-0001 - && cat "$TMPD/line" "$TMPD/line" > "$TMPD/two" && mv "$TMPD/two" "$TMPD/line"
  names Req-1= personId sub-0001 && exit 9
  echo 'not json' > "$TMPD/line"
  names Req-1= personId sub-0001 && exit 10
  # Request ids go into a filter pattern: only the backend's own shape is accepted.
  request_id_ok 'Abc-1_2.3:4=' || exit 11
  request_id_ok 'a" || $.x = "b' && exit 12
  request_id_ok 'a b' && exit 13
  request_id_ok '' && exit 14
  true
) && ok "the access log check passes only for that request and that caller" ||
  bad "access_line_names / request_id_ok (case $?)"

# ---- Alarm notifications (#93). Shapes follow real describe-alarms and history output from dev.
T=arn:aws:sns:example-region-1:123456789012:m-dev-alarms
(
  lib
  TMP=$TMPD
  # alarms ACTIONS-JSON ENABLED NAME-SUFFIX...: a describe-alarms answer for m-dev-<suffix> alarms.
  alarms() {
    local actions=$1 enabled=$2; shift 2
    jq -n --argjson a "$actions" --argjson e "$enabled" '{MetricAlarms: [$ARGS.positional[]
      | {AlarmName: ("m-dev-" + .), ActionsEnabled: $e, AlarmActions: $a, OKActions: $a, InsufficientDataActions: []}]}' \
      --args "$@" > "$TMPD/wired.json"
  }
  wired() { alarms_wired m-dev "$1" "$2" "$TMPD/wired.json" >/dev/null; }
  alarms "[\"$T\"]" true "${ALWAYS_ALARMS[@]}" "${PROCESSING_ALARMS[@]}"
  wired "$T" deployed || exit 1
  alarms "[\"$T\"]" true "${ALWAYS_ALARMS[@]}"
  wired "$T" absent || exit 2
  wired "$T" deployed && exit 3 # the processing alarms are missing
  [[ "$(alarms_wired m-dev "$T" deployed "$TMPD/wired.json")" == *"missing m-dev-processing-corruption"* ]] || exit 4
  # A processing alarm left behind by a stack the configuration no longer deploys is still checked.
  alarms "[\"$T\"]" true "${ALWAYS_ALARMS[@]}"
  jq '.MetricAlarms += [{AlarmName: "m-dev-processing-corruption", ActionsEnabled: true, AlarmActions: [], OKActions: []}]' \
    "$TMPD/wired.json" > "$TMPD/w2" && mv "$TMPD/w2" "$TMPD/wired.json"
  wired "$T" absent && exit 5
  alarms "[\"$T\", \"arn:aws:sns:example-region-1:123456789012:other\"]" true "${ALWAYS_ALARMS[@]}"
  wired "$T" absent && exit 6 # an extra action
  alarms '["arn:aws:sns:example-region-1:123456789012:other"]' true "${ALWAYS_ALARMS[@]}"
  wired "$T" absent && exit 7 # the wrong topic
  alarms "[\"$T\"]" false "${ALWAYS_ALARMS[@]}"
  wired "$T" absent && exit 8 # actions disabled
  alarms "[\"$T\"]" true "${ALWAYS_ALARMS[@]}"
  jq --arg t "$T" '.MetricAlarms[0].InsufficientDataActions = [$t]' "$TMPD/wired.json" > "$TMPD/w2" && mv "$TMPD/w2" "$TMPD/wired.json"
  wired "$T" absent && exit 9
  # Setting off: no alarm may have an action.
  alarms '[]' true "${ALWAYS_ALARMS[@]}"
  wired "" absent || exit 10
  alarms "[\"$T\"]" true "${ALWAYS_ALARMS[@]}"
  wired "" absent && exit 11
  alarms '[]' true "${ALWAYS_ALARMS[@]}"
  jq --arg t "$T" '.MetricAlarms[0].InsufficientDataActions = [$t]' "$TMPD/wired.json" > "$TMPD/w2" && mv "$TMPD/w2" "$TMPD/wired.json"
  wired "" absent && exit 14 # an INSUFFICIENT_DATA action is an action too
  # A stack lookup that failed, or an unreadable answer, never passes.
  alarms "[\"$T\"]" true "${ALWAYS_ALARMS[@]}"
  [[ "$(alarms_wired m-dev "$T" failed "$TMPD/wired.json")" == "cannot tell whether the processing stack is deployed"* ]] || exit 12
  echo 'not json' > "$TMPD/wired.json"
  wired "$T" absent && exit 13
  true
) && ok "every alarm must send ALARM and OK to the topic only, with actions enabled" ||
  bad "alarms_wired (case $?)"
(
  lib
  TMP=$TMPD PREFIX=m ENVIRONMENT=dev REGION=example-region-1
  aws() { [[ "$STUB" == ok ]] && { echo CREATE_COMPLETE; return 0; }; echo "$STUB" >&2; return 254; }
  STUB=ok; [[ "$(stack_state processing)" == deployed ]] || exit 1
  STUB='An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id m-dev-processing does not exist'
  [[ "$(stack_state processing)" == absent ]] || exit 2
  STUB='An error occurred (ExpiredToken) when calling the DescribeStacks operation: expired'
  [[ "$(stack_state processing)" == failed ]]
) && ok "the processing stack is absent only when CloudFormation says so" || bad "stack_state (case $?)"
(
  lib
  TMP=$TMPD REGION=example-region-1
  other=arn:aws:sns:example-region-1:111122223333:ops-alarms
  [[ "$(topic_key_arn "$other" alias/ops)" == arn:aws:kms:example-region-1:111122223333:alias/ops ]] || exit 1
  [[ "$(topic_key_arn "$other" 1234abcd-12ab-34cd-56ef-1234567890ab)" == arn:aws:kms:example-region-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab ]] || exit 2
  [[ "$(topic_key_arn "$other" arn:aws:kms:example-region-1:111122223333:key/k)" == arn:aws:kms:example-region-1:111122223333:key/k ]] || exit 3
  aws() {
    case "$1 $2" in
      "sns get-topic-attributes") [[ -n "${SNS_FAIL:-}" ]] && { echo "AuthorizationError" >&2; return 254; }; echo "$KEY" ;;
      "kms describe-key") echo "$*" > "$TMPD/describe-key"; [[ -n "${KMS_FAIL:-}" ]] && { echo "AccessDenied" >&2; return 254; }; echo "$MANAGER" ;;
    esac
  }
  KEY=alias/m-dev-alarms MANAGER=CUSTOMER
  [[ "$(topic_encryption "$T")" == customer ]] || exit 4
  # The alias is looked up in the topic's own account and region.
  grep -q -- '--key-id arn:aws:kms:example-region-1:123456789012:alias/m-dev-alarms' "$TMPD/describe-key" || exit 5
  KEY=None; [[ "$(topic_encryption "$T")" == none ]] || exit 6
  KEY=alias/aws/sns MANAGER=AWS; [[ "$(topic_encryption "$T")" == aws-managed ]] || exit 7
  # The AWS managed key cannot pass under its key ARN either.
  KEY=arn:aws:kms:example-region-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab MANAGER=AWS
  [[ "$(topic_encryption "$T")" == aws-managed ]] || exit 8
  SNS_FAIL=1; [[ "$(topic_encryption "$T")" == unreadable-topic ]] || exit 9
  SNS_FAIL='' KMS_FAIL=1 KEY=alias/x; [[ "$(topic_encryption "$T")" == unreadable-key ]]
) && ok "the topic passes only under a customer managed key" || bad "topic_encryption (case $?)"
(
  lib
  probe_alarms() { jq -n --arg t "$1" --argjson te "$2" --arg g "$3" '{MetricAlarms: [
    {AlarmName: "m-dev-read-gateway-refusals", StateValue: $g, ActionsEnabled: true},
    {AlarmName: "m-dev-read-throttles", StateValue: $t, ActionsEnabled: $te}]}' > "$TMPD/probe.json"; }
  probe_alarms OK true OK; [[ "$(pick_probe m-dev "$TMPD/probe.json")" == m-dev-read-throttles ]] || exit 1
  probe_alarms ALARM true OK; [[ "$(pick_probe m-dev "$TMPD/probe.json")" == m-dev-read-gateway-refusals ]] || exit 2
  probe_alarms OK false OK; [[ "$(pick_probe m-dev "$TMPD/probe.json")" == m-dev-read-gateway-refusals ]] || exit 3
  probe_alarms ALARM true ALARM; [[ -z "$(pick_probe m-dev "$TMPD/probe.json")" ]] || exit 4
  probe_alarms INSUFFICIENT_DATA true ALARM; [[ -z "$(pick_probe m-dev "$TMPD/probe.json")" ]] || exit 5
  probe_allowed dev && probe_allowed test && ! probe_allowed prod && ! probe_allowed staging
) && ok "the publication test forces only a read alarm in OK, and only in dev or test" ||
  bad "pick_probe / probe_allowed (case $?)"
(
  lib
  R="make smoke notification test 20261030122646-beef"
  # su TIMESTAMP STATE REASON and act TIMESTAMP STATE-UPDATE-MS OUTCOME RESOURCE [ERROR]: history
  # entries shaped like dev's (newest first, HistoryData a JSON string).
  su() { jq -n --arg t "$1" --arg s "$2" --arg r "$3" '{Timestamp: $t, HistoryItemType: "StateUpdate",
    HistorySummary: "Alarm updated to \($s)", HistoryData: ({version: "1.0", newState: {stateValue: $s, stateReason: $r}} | tojson)}'; }
  act() { jq -n --arg t "$1" --argjson ms "$2" --arg a "$3" --arg r "$4" --arg e "${5:-}" '{Timestamp: $t, HistoryItemType: "Action",
    HistorySummary: ((if $a == "Succeeded" then "Successfully executed action " else "Failed to execute action " end) + $r)[0:255],
    HistoryData: ({actionState: $a, stateUpdateTimestamp: $ms, notificationResource: $r, publishedMessage: null,
      error: (if $e == "" then null else $e end)} | tojson)}'; }
  hist() { jq -s '{AlarmHistoryItems: .}' > "$TMPD/hist.json"; }
  res() { probe_result "$R" "${1:-$T}" "$TMPD/hist.json"; }
  A=2026-10-30T12:26:46.557000+00:00 A_MS=1793363206557
  O=2026-10-30T12:27:30.791000+00:00 O_MS=1793363250791
  # As dev recorded it: the forced ALARM, its action, the recovery to OK, and its action.
  { act 2026-10-30T12:27:30.835000+00:00 $O_MS Succeeded "$T"; su $O OK "Threshold Crossed"
    act 2026-10-30T12:26:46.630000+00:00 $A_MS Succeeded "$T"; su $A ALARM "$R"; } | hist
  [[ "$(res)" == ok ]] || exit 1
  # The recovery's action may be recorded before the forced change's; one success is enough.
  { act 2026-10-30T12:27:30.835000+00:00 $O_MS Succeeded "$T"; su $O OK "x"; su $A ALARM "$R"; } | hist
  [[ "$(res)" == ok ]] || exit 2
  # Nothing yet: no state change with this run's reason, or no action after it.
  { act 2026-10-30T12:20:00.100000+00:00 1793362800000 Succeeded "$T"; } | hist
  [[ "$(res)" == waiting ]] || exit 3
  { su $A ALARM "$R"; } | hist
  [[ "$(res)" == waiting ]] || exit 4
  # A success from before this run's change is stale.
  { su $A ALARM "$R"; act 2026-10-30T12:20:00.100000+00:00 1793362800000 Succeeded "$T"; } | hist
  [[ "$(res)" == waiting ]] || exit 5
  # A failure fails, with CloudWatch's error, even next to a success.
  { act 2026-10-30T12:26:46.630000+00:00 $A_MS Failed "$T" "Topic does not exist"; su $A ALARM "$R"; } | hist
  [[ "$(res)" == "failed: Failed to execute action $T (Topic does not exist)" ]] || exit 6
  { act $O $O_MS Failed "$T" "KMS denied"; act 2026-10-30T12:26:46.630000+00:00 $A_MS Succeeded "$T"; su $A ALARM "$R"; } | hist
  [[ "$(res)" == failed:* ]] || exit 7
  # A success for another topic is not this topic's.
  { act 2026-10-30T12:26:46.630000+00:00 $A_MS Succeeded "${T}-other"; su $A ALARM "$R"; } | hist
  [[ "$(res)" == failed:* ]] || exit 8
  # A long topic ARN: the summary is cut at 255 characters, the structured data is whole.
  long="arn:aws:sns:example-region-1:123456789012:$(printf 'a%.0s' {1..256})"
  { act 2026-10-30T12:26:46.630000+00:00 $A_MS Succeeded "$long"; su $A ALARM "$R"; } | hist
  [[ "$(jq -r '.AlarmHistoryItems[0].HistorySummary | length' "$TMPD/hist.json")" -eq 255 && "$(res "$long")" == ok ]] || exit 9
  # Whole seconds, with no fraction.
  { act 2026-10-30T12:26:46.630000+00:00 1793363206000 Succeeded "$T"; su 2026-10-30T12:26:46+00:00 ALARM "$R"; } | hist
  [[ "$(res)" == ok ]] || exit 10
  # The CLI prints times in the local zone: the same instant east and west of UTC, and Z.
  for at in 2026-10-30T13:26:46.557000+01:00 2026-10-30T07:26:46.557-05:00 2026-10-30T12:26:46.557Z; do
    { act $O $A_MS Succeeded "$T"; su "$at" ALARM "$R"; } | hist
    [[ "$(res)" == ok ]] || exit 12
    # A success from a minute before the change is still stale in any zone.
    { act $O $((A_MS - 60000)) Succeeded "$T"; su "$at" ALARM "$R"; } | hist
    [[ "$(res)" == waiting ]] || exit 13
  done
  # cli_timestamp_format wire: epoch seconds.
  { act $O $A_MS Succeeded "$T"; jq -n --arg r "$R" '{Timestamp: 1793363206.557, HistoryItemType: "StateUpdate",
      HistoryData: ({newState: {stateValue: "ALARM", stateReason: $r}} | tojson)}'; } | hist
  [[ "$(res)" == ok ]] || exit 14
  # A time in any other shape is unreadable, never a pass.
  { act $O $A_MS Succeeded "$T"; su "30 Oct 2026 12:26:46" ALARM "$R"; } | hist
  [[ "$(res)" == "failed: unreadable alarm history" ]] || exit 15
  echo 'not json' > "$TMPD/hist.json"
  [[ "$(res)" == "failed: unreadable alarm history" ]]
) && ok "the publication check passes only on this run's successful publish to the topic" ||
  bad "probe_result (case $?)"
(
  lib
  TMP=$TMPD REGION=example-region-1 SMOKE_PROBE_SECONDS=0
  sleep() { :; }
  aws() { echo '{"AlarmHistoryItems": []}'; }
  [[ "$(probe_wait m-dev-read-throttles r "$T" 0)" == "failed: no action entry for the test change within 0s" ]] || exit 1
  # Time spent in AWS calls and sleeps counts. Each simulated call hangs until its own timeouts
  # give up (at most 40 seconds); the wait must still end within its limit (plus a 2-second floor).
  slow() { # slow OUTPUT: a hung call that lasts as long as its timeout options allow
    local a c=0 r=0 prev=""
    for a in "$@"; do
      [[ "$prev" == --cli-connect-timeout ]] && c=$a
      [[ "$prev" == --cli-read-timeout ]] && r=$a
      prev=$a
    done
    echo "$AWS_MAX_ATTEMPTS" >> "$TMPD/calls"
    SECONDS=$((SECONDS + (c + r < 40 ? c + r : 40)))
  }
  sleep() { SECONDS=$((SECONDS + $1)); }
  # Simulated time only. Once unset, SECONDS is an ordinary variable in this subshell: it no longer
  # counts real time, so only the mocked calls and sleeps move it and the check is exact. Taking
  # real time off with date instead failed now and then by one second, when a second turned
  # between the two clock reads (#179).
  unset SECONDS
  start() { SECONDS=0; }
  simulated() { echo "$SECONDS"; }
  for limit in 120 60 41 35 25 7 3 1 0; do
    SMOKE_PROBE_SECONDS=$limit
    aws() { slow "$@"; echo '{"AlarmHistoryItems": []}'; }
    : > "$TMPD/calls"; start
    probe_wait m-dev-read-throttles r "$T" 0 > "$TMPD/out"
    [[ $(simulated) -le $((limit > 2 ? limit : 2)) && "$(cat "$TMPD/out")" == *"within ${limit}s" ]] || exit 6
    ! grep -qv '^1$' "$TMPD/calls" || exit 8 # each call is tried once
    aws() { slow "$@"; printf 'ALARM\tstill\n'; }
    start
    probe_report m-dev-read-throttles > "$TMPD/out" # not in $(...): its time must count here
    [[ "$(cat "$TMPD/out")" == *"still in ALARM"* && $(simulated) -le $((limit > 2 ? limit : 2)) ]] || exit 9
  done
  sleep() { :; }
  SMOKE_PROBE_SECONDS=0
  aws() { echo "AccessDenied" >&2; return 254; }
  [[ "$(probe_wait m-dev-read-throttles r "$T" 0)" == "failed: cannot read the alarm's history: AccessDenied"* ]] || exit 2
  aws() { printf 'OK\tThreshold Crossed\n'; }
  [[ "$(probe_report m-dev-read-throttles)" == "m-dev-read-throttles is back to OK" ]] || exit 3
  aws() { printf 'ALARM\tmake smoke notification test x\n'; }
  [[ "$(probe_report m-dev-read-throttles)" == "m-dev-read-throttles is still in ALARM, so look at it: make smoke notification test x" ]] || exit 4
  # A reason is anyone's text: escape sequences never reach the terminal.
  aws() { printf 'ALARM\tred \033[31malert\n'; }
  out=$(probe_report m-dev-read-throttles)
  [[ "$out" != *$'\033'* && "$out" == *"red [31malert" ]] || exit 7
  aws() { return 254; }
  [[ "$(probe_report m-dev-read-throttles)" == "m-dev-read-throttles state after the test: unreadable" ]]
) && ok "the publication wait gives up with a reason, and the report says what it saw" ||
  bad "probe_wait / probe_report (case $?)"
(
  lib
  out=$(check name ok failed $'detail \033[2Jcleared')
  [[ "$out" != *$'\033'* && "$out" == *"detail [2Jcleared"* ]]
) && ok "a failed check's detail never carries control characters" || bad "check detail sanitizing"
(
  lib
  # The whole alarm section, with AWS stubbed. $TMPD/mutations records every state change asked for.
  TMP=$TMPD PREFIX=m ENVIRONMENT=dev REGION=example-region-1 COLLECTOR=smoke-r-beef SMOKE_PROBE_SECONDS=0
  sleep() { :; }
  printf '{"alarms":{"topicArn":"%s"}}' "$T" > "$TMPD/cfg-topic.json"
  printf '{}' > "$TMPD/cfg-none.json"
  CONFIG=$TMPD/cfg-topic.json
  ACTIONS="[\"$T\"]" STACK=deployed KEY=alias/k MANAGER=CUSTOMER HIST=ok
  aws() {
    case "$1 $2" in
      "cloudwatch describe-alarms")
        [[ -n "${LIST_FAIL:-}" ]] && { echo "Throttling" >&2; return 254; }
        jq -n --argjson a "$ACTIONS" --arg p "m-$ENVIRONMENT-" '{MetricAlarms: [$ARGS.positional[] | {AlarmName: ($p + .),
          StateValue: "OK", ActionsEnabled: true, AlarmActions: $a, OKActions: $a, InsufficientDataActions: []}]}' \
          --args "${ALWAYS_ALARMS[@]}" "${PROCESSING_ALARMS[@]}" ;;
      "cloudformation describe-stacks")
        [[ "$STACK" == deployed ]] && { echo CREATE_COMPLETE; return 0; }
        echo "An error occurred (ExpiredToken)" >&2; return 254 ;;
      "sns get-topic-attributes") echo "$KEY" ;;
      "kms describe-key") echo "$MANAGER" ;;
      "cloudwatch set-alarm-state")
        echo "$*" >> "$TMPD/mutations"
        [[ -n "${SET_FAIL:-}" ]] && { echo "AccessDenied" >&2; return 254; }
        return 0 ;;
      "cloudwatch describe-alarm-history")
        # This run's reason, as the section passed it to set-alarm-state.
        local reason
        reason=$(sed -n 's/.*--state-reason //p' "$TMPD/mutations" | tail -1)
        jq -n --arg r "$reason" --arg t "$T" --arg h "$HIST" '{AlarmHistoryItems: [
          {Timestamp: "2026-10-30T12:26:46.630000+00:00", HistoryItemType: "Action", HistorySummary: "s",
           HistoryData: ({actionState: (if $h == "ok" then "Succeeded" else "Failed" end),
             stateUpdateTimestamp: 1793363206557, notificationResource: $t,
             error: (if $h == "ok" then null else "KMS denied" end)} | tojson)},
          {Timestamp: "2026-10-30T12:26:46.557000+00:00", HistoryItemType: "StateUpdate",
           HistoryData: ({newState: {stateValue: "ALARM", stateReason: $r}} | tojson)}]}' ;;
      *) echo "unexpected aws $*" >&2; return 254 ;;
    esac
  }
  run() { PASS=0 FAIL=0 PROBE=""; : > "$TMPD/mutations"; alarm_notifications > "$TMPD/section.out" 2>&1; }
  mutations() { wc -l < "$TMPD/mutations"; }
  run
  [[ $PASS -eq 3 && $FAIL -eq 0 && $(mutations) -eq 1 && "$PROBE" == m-dev-read-throttles ]] || exit 1
  grep -q -- '--alarm-name m-dev-read-throttles --state-value ALARM --state-reason make smoke notification test r-beef$' \
    "$TMPD/mutations" || exit 2
  # Outside dev and test nothing is forced, whatever SMOKE_CONFIRM says; the read-only checks run.
  ENVIRONMENT=prod SMOKE_CONFIRM=prod
  run
  [[ $PASS -eq 2 && $FAIL -eq 0 && $(mutations) -eq 0 && -z "$PROBE" ]] || exit 3
  ENVIRONMENT=dev
  # Any failed check stops the probe: the alarm list, the wiring, the stack lookup, the key.
  LIST_FAIL=1; run; [[ $FAIL -ge 1 && $(mutations) -eq 0 ]] || exit 4
  LIST_FAIL=""
  ACTIONS="[\"$T\", \"arn:aws:lambda:example-region-1:123456789012:function:f\"]"; run
  [[ $FAIL -eq 1 && $(mutations) -eq 0 ]] || exit 5
  ACTIONS="[\"$T\"]"
  STACK=failed; run; [[ $FAIL -eq 1 && $(mutations) -eq 0 ]] || exit 6
  STACK=deployed
  MANAGER=AWS; run; [[ $FAIL -eq 1 && $(mutations) -eq 0 ]] || exit 7
  KEY=None; run; [[ $FAIL -eq 1 && $(mutations) -eq 0 ]] || exit 8
  KEY=alias/k MANAGER=CUSTOMER
  # A refused state change fails and records no probe; a failed publish fails with its reason.
  SET_FAIL=1; run; [[ $FAIL -eq 1 && -z "$PROBE" ]] || exit 9
  SET_FAIL=""
  HIST=failed; run; [[ $FAIL -eq 1 ]] && grep -q 'KMS denied' "$TMPD/section.out" || exit 10
  HIST=ok
  # Setting off: one check, no topic or key lookups, nothing forced.
  CONFIG=$TMPD/cfg-none.json ACTIONS='[]'; run
  [[ $PASS -eq 1 && $FAIL -eq 0 && $(mutations) -eq 0 ]] && grep -q 'skip alarm topic checks' "$TMPD/section.out" ||
    exit 11
  ACTIONS="[\"$T\"]"; run; [[ $FAIL -eq 1 ]] || exit 12
) && ok "the alarm section forces an alarm only in dev or test, and only after its checks pass" ||
  bad "alarm_notifications (case $?)"


# ---- The to-do sweep's live test: the stream mapping is always put back.
# esm_stub STATE-FILE CALLS-FILE [FAIL-ENABLE]: an aws function whose mapping moves through
# Disabling and Enabling, one state per read, as Lambda's does.
esm_stub() {
  ESM_STATE=$1 ESM_CALLS=$2 ESM_FAIL_ENABLE=${3:-}
  aws() {
    echo "$*" >> "$ESM_CALLS"
    local s
    case "$*" in
      *"update-event-source-mapping"*--no-enabled*) echo Disabling > "$ESM_STATE" ;;
      *"update-event-source-mapping"*--enabled*)
        [[ -n "$ESM_FAIL_ENABLE" ]] && { echo "An error occurred (ServiceException)" >&2; return 254; }
        echo Enabling > "$ESM_STATE" ;;
      *get-event-source-mapping*)
        s=$(cat "$ESM_STATE"); echo "$s"
        case "$s" in Disabling) echo Disabled > "$ESM_STATE" ;; Enabling) echo Enabled > "$ESM_STATE" ;; esac ;;
    esac
  }
}
(
  lib
  TMP=$TMPD; REGION=example-region-1; sleep() { :; }
  echo Enabled > "$TMPD/esm.state"; : > "$TMPD/esm.calls"; esm_stub "$TMPD/esm.state" "$TMPD/esm.calls"
  stall_stream u-1 || exit 1
  [[ "$MAPPING_UUID" == u-1 && "$(cat "$TMPD/esm.state")" == Disabled ]] || exit 2
  restore_stream || exit 3
  [[ -z "$MAPPING_UUID" && "$(cat "$TMPD/esm.state")" == Enabled ]] || exit 4
  grep -q -- '--uuid u-1 --no-enabled' "$TMPD/esm.calls" && grep -q -- '--uuid u-1 --enabled' "$TMPD/esm.calls"
) && ok "the stream mapping is disabled through Disabling, and enabled again through Enabling" ||
  bad "mapping round trip (case $?)"
(
  lib
  TMP=$TMPD; REGION=example-region-1; sleep() { :; }
  # Stuck in Disabling: the wait gives up, but the mapping is already registered for cleanup.
  echo Disabling > "$TMPD/esm.state"; : > "$TMPD/esm.calls"
  aws() { echo "$*" >> "$TMPD/esm.calls"; [[ "$*" == *get-event-source-mapping* ]] && echo Disabling; return 0; }
  SMOKE_MAPPING_SECONDS=0 stall_stream u-2 && exit 1
  [[ "$MAPPING_UUID" == u-2 ]]
) && ok "a mapping stuck in Disabling fails the wait, still registered for cleanup" || bad "stuck disabling (case $?)"
(
  lib
  TMP=$TMPD; REGION=example-region-1; sleep() { :; }
  # Interrupted (Ctrl-C) after the disable: on_exit runs cleanup, which puts the mapping back.
  echo Disabled > "$TMPD/esm.state"; : > "$TMPD/esm.calls"; esm_stub "$TMPD/esm.state" "$TMPD/esm.calls"
  MAPPING_UUID=u-3; PEOPLE_USERS=(); COLLECTOR_PENDING=0; SOURCES_TOUCHED=0
  cleanup 2>/dev/null || exit 1
  [[ -z "$MAPPING_UUID" && "$(cat "$TMPD/esm.state")" == Enabled ]] && grep -q -- '--uuid u-3 --enabled' "$TMPD/esm.calls"
) && ok "cleanup re-enables a mapping the run disabled, as on Ctrl-C" || bad "cleanup restores the mapping (case $?)"
(
  lib
  TMP=$TMPD; REGION=example-region-1; sleep() { :; }
  echo Disabled > "$TMPD/esm.state"; : > "$TMPD/esm.calls"; esm_stub "$TMPD/esm.state" "$TMPD/esm.calls" fail
  MAPPING_UUID=u-4; PEOPLE_USERS=(); COLLECTOR_PENDING=0; SOURCES_TOUCHED=0
  err=$(cleanup 2>&1 >/dev/null); rc=$?
  [[ $rc -ne 0 && "$err" == *"aws lambda update-event-source-mapping --region example-region-1 --uuid u-4 --enabled"* ]] &&
    [[ $(grep -c -- '--uuid u-4 --enabled' "$TMPD/esm.calls") -eq 3 ]]
) && ok "a mapping that cannot be re-enabled fails cleanup and prints the command" || bad "restore failure (case $?)"
(
  lib
  ev() { jq -cn --argjson m "$1" '{events: [{message: "START RequestId: x"}, {message: ($m | tojson)}]}'; }
  [[ $(ev '{"message":"to-do handled","trigger":"sweep","observationId":"o-1","outcome":"done"}' | handled_in sweep o-1 done) == found ]] || exit 1
  [[ $(ev '{"message":"to-do handled","trigger":"stream","observationId":"o-1","outcome":"done"}' | handled_in sweep o-1 done) == missing ]] || exit 2
  [[ $(ev '{"message":"to-do handled","trigger":"sweep","observationId":"o-12","outcome":"done"}' | handled_in sweep o-1 done) == missing ]] || exit 3
  [[ $(ev '{"message":"to-do handled","trigger":"sweep","observationId":"o-1","outcome":"retry"}' | handled_in sweep o-1 done) == missing ]] || exit 4
  [[ $(echo '{"events":[]}' | handled_in sweep o-1 done) == missing ]] || exit 5
  [[ $(echo 'not json' | handled_in sweep o-1 done) == missing ]]
) && ok "the log matcher needs the trigger, the exact observation and the outcome" || bad "handled_in (case $?)"
(
  lib
  TMP=$TMPD; REGION=example-region-1; PREFIX=muster; PROCESSING=muster-dev-processworker; sleep() { :; }
  : > "$TMPD/esm.calls"
  output() { case "$2" in TodoSweepFunctionName) echo muster-dev-todosweep ;; Paused) echo "${STUB_PAUSED:-false}" ;; esac; }
  aws() {
    echo "$*" >> "$TMPD/esm.calls"
    [[ "$*" == *list-event-source-mappings* ]] && printf '%b\n' "${STUB_MAPPINGS:-u-5\tEnabled}"
    return 0
  }
  ENVIRONMENT=prod; out=$(todo_sweep_check 2>&1); [[ "$out" == *"SKIPPED"*"only in dev or test"* ]] || exit 1
  ENVIRONMENT=dev
  out=$(STUB_PAUSED=true todo_sweep_check 2>&1); [[ "$out" == *FAIL*"paused true"* ]] || exit 2
  out=$(STUB_MAPPINGS='u-5\tDisabled' todo_sweep_check 2>&1); [[ "$out" == *FAIL*"u-5 Disabled"* ]] || exit 3
  out=$(STUB_MAPPINGS='u-5\tEnabled\nu-6\tEnabled' todo_sweep_check 2>&1); [[ "$out" == *FAIL*"u-6 Enabled"* ]] || exit 4
  ! grep -q update-event-source-mapping "$TMPD/esm.calls"
) && ok "the to-do sweep test changes nothing outside dev and test, or unless one mapping is enabled and unpaused" ||
  bad "todo_sweep_check refusals (case $?)"

(
  lib
  REGION=example-region-1; OBS_TABLE=obs
  aws() { case "${STUB_GET:-}" in fail) return 254 ;; empty) return 0 ;; item) echo '{"Item":{"receivedAt":{"S":"2026-10-31T12:00:00.000000000Z"}}}' ;; bad) echo 'not json' ;; esac; }
  [[ $(STUB_GET=fail todo_state s o i) == error ]] || exit 1
  [[ $(STUB_GET=empty todo_state s o i) == absent ]] || exit 2
  [[ $(STUB_GET=item todo_state s o i) == 2026-10-31T12:00:00.000000000Z ]] || exit 3
  [[ $(STUB_GET=bad todo_state s o i) == error ]]
) && ok "a failed or unreadable to-do read is an error, never 'gone'" || bad "todo_state (case $?)"
(
  lib
  PASS=0; FAIL=0
  todo_sweep_unavailable >/dev/null; [[ $FAIL -eq 0 ]] || exit 1
  SMOKE_TODO_SWEEP=1 todo_sweep_unavailable >/dev/null; [[ $FAIL -eq 1 ]] || exit 2
  # The skip branch for a missing processing stack calls it.
  awk '/skip processing: stack/ { s = 1 } s && /todo_sweep_unavailable/ { found = 1; exit } /^else$/ && s { exit } END { exit !found }' "$SMOKE"
) && ok "the to-do sweep test, asked for without a processing stack, fails instead of passing quietly" ||
  bad "todo_sweep_unavailable (case $?)"
(
  lib
  TMP=""
  # A second Ctrl-C arrives while cleanup is still putting the stream mapping back.
  cleanup() { kill -INT "$BASHPID"; echo done > "$TMPD/cleanup.done"; return 0; }
  rm -f "$TMPD/cleanup.done"
  trap 'exit 130' INT TERM
  on_exit
) >/dev/null 2>&1; [[ -f "$TMPD/cleanup.done" ]] && ok "cleanup finishes even when a second Ctrl-C arrives during it" ||
  bad "a signal during cleanup cut it short"
(
  # The token is renewed after the to-do sweep test, which outlasts its 15-minute lifetime.
  awk '/^    todo_sweep_check$/ { s = 1; next } s && /TOKEN=\$\(token_for/ { found = 1 } s && /^  else$/ { exit } END { exit !found }' "$SMOKE"
) && ok "a fresh collector token follows the to-do sweep test" || bad "token refresh after the sweep test"

# ---- The decision-archive and projection sweeps' live test (make smoke-unfinished).
(
  lib
  doc=$(deny_document aws-example muster-dev-evidence 2026-11-02T13:00:00Z)
  jq -e '.Statement | length == 1' <<<"$doc" >/dev/null || exit 1
  jq -e '.Statement[0] == {Sid: "SmokeDenyDecisionCopies", Effect: "Deny", Action: "s3:PutObject",
    Resource: "arn:aws-example:s3:::muster-dev-evidence/decisions/auto/*",
    Condition: {DateLessThan: {"aws:CurrentTime": "2026-11-02T13:00:00Z"}}}' <<<"$doc" >/dev/null || exit 2
  # The live test gives it an hour from now.
  grep -q "deny_document \"\${partition:-unknown}\" \"\$BUCKET\" \"\$(date -u -d '+60 minutes' +%Y-%m-%dT%H:%M:%SZ)\")" "$SMOKE"
) && ok "the deny refuses only decision copies to S3, in the evidence bucket, and lapses after an hour" || bad "deny_document (case $?)"
(
  lib
  TMP=$TMPD; REGION=example-region-1; sleep() { :; }
  : > "$TMPD/iam.calls"
  aws() { echo "$*" >> "$TMPD/iam.calls"; return 0; }
  deny_copies role-w '{}' && deny_copies role-t '{}' || exit 1
  [[ "${DENIED_ROLES[*]}" == "role-w role-t" ]] || exit 2
  # Interrupted (Ctrl-C) now: on_exit runs cleanup, which removes both.
  MAPPING_UUID=""; PEOPLE_USERS=(); COLLECTOR_PENDING=0; SOURCES_TOUCHED=0
  cleanup 2>/dev/null || exit 3
  [[ ${#DENIED_ROLES[@]} -eq 0 ]] || exit 4
  grep -q -- "delete-role-policy --role-name role-w --policy-name $DENY_POLICY" "$TMPD/iam.calls" &&
    grep -q -- "delete-role-policy --role-name role-t --policy-name $DENY_POLICY" "$TMPD/iam.calls"
) && ok "cleanup removes every deny the run attached, as on Ctrl-C" || bad "deny cleanup (case $?)"
(
  lib
  TMP=$TMPD; REGION=example-region-1; sleep() { :; }
  : > "$TMPD/iam.calls"
  # The first deny fails to attach: it is still registered, so cleanup tries it (NoSuchEntity is fine).
  aws() {
    echo "$*" >> "$TMPD/iam.calls"
    case "$*" in
      *put-role-policy*) return 1 ;;
      *delete-role-policy*) echo "An error occurred (NoSuchEntity)" >&2; return 254 ;;
    esac
  }
  deny_copies role-w '{}' && exit 1
  allow_copies || exit 2
  [[ ${#DENIED_ROLES[@]} -eq 0 && $(grep -c delete-role-policy "$TMPD/iam.calls") -eq 1 ]]
) && ok "a deny that may not have attached is still removed, and an absent one counts as removed" || bad "deny not attached (case $?)"
(
  lib
  TMP=$TMPD; REGION=example-region-1; sleep() { :; }
  : > "$TMPD/iam.calls"
  aws() { echo "$*" >> "$TMPD/iam.calls"; [[ "$*" == *delete-role-policy*role-t* ]] && return 1; return 0; }
  DENIED_ROLES=(role-w role-t)
  err=$(allow_copies 2>&1); rc=$?
  [[ $rc -ne 0 && "$err" == *"aws iam delete-role-policy --role-name role-t --policy-name $DENY_POLICY"* &&
    "$err" != *"--role-name role-w"* ]] || exit 1
  [[ $(grep -c 'delete-role-policy --role-name role-t' "$TMPD/iam.calls") -eq 3 ]]
) && ok "a deny that cannot be removed fails cleanup and prints the command for that role" || bad "deny removal failure (case $?)"
(
  lib
  ev() { jq -cn --argjson m "$1" '{events: [{message: "START RequestId: x"}, {message: ($m | tojson)}]}'; }
  [[ $(ev '{"message":"asset projected","assetId":"A1","result":"merged"}' | logged_in "asset projected" assetId A1 result merged) == found ]] || exit 1
  [[ $(ev '{"message":"asset projected","assetId":"A1","result":"current"}' | logged_in "asset projected" assetId A1 result merged) == missing ]] || exit 2
  [[ $(ev '{"message":"asset projected","assetId":"A12","result":"merged"}' | logged_in "asset projected" assetId A1 result merged) == missing ]] || exit 3
  [[ $(ev '{"message":"decision handled","observationId":"o-1","outcome":"done"}' | logged_in "decision handled" observationId o-1 outcome done) == found ]] || exit 4
  [[ $(echo 'not json' | logged_in "decision handled" observationId o-1 outcome done) == missing ]]
) && ok "the sweeps' log matcher needs the message, the exact key and the result (merged, not current)" || bad "logged_in (case $?)"
(
  lib
  r=$(replay_record 'TODO#src#obs-1' 01JINST)
  jq -e '.Records | length == 1' <<<"$r" >/dev/null || exit 1
  jq -e '.Records[0] | .eventName == "INSERT" and .dynamodb.Keys == {pk: {S: "TODO#src#obs-1"}, sk: {S: "01JINST"}}
    and (.dynamodb.SequenceNumber | type == "string")' <<<"$r" >/dev/null || exit 2
  # The stream consumer reads exactly these fields.
  grep -q "record.eventName !== 'INSERT'" "$HERE/../backend/src/processing/handler.ts" &&
    grep -q 'record.dynamodb?.Keys?.pk?.S, record.dynamodb?.Keys?.sk?.S' "$HERE/../backend/src/processing/handler.ts"
) && ok "the replayed stream record has the shape the stream consumer reads" || bad "replay_record (case $?)"
(
  lib
  [[ $(plain_item <<<'{"Item":{"a":{"S":"x"},"n":{"N":"5"},"m":{"M":{"b":{"BOOL":true},"l":{"L":[{"N":"1"},{"S":"y"}]}}}}}') == \
    '{"a":"x","n":5,"m":{"b":true,"l":[1,"y"]}}' ]] || exit 1
  [[ $(plain_item <<<'{}') == '"absent"' ]] || exit 2
  [[ $(plain_item <<<'not json') == error ]] || exit 3
  REGION=example-region-1
  aws() { return 254; }; [[ $(get_plain t p s) == error ]] || exit 4
  aws() { return 0; }; [[ $(get_plain t p s) == absent ]]
) && ok "items read back as plain JSON; a failed read is an error, never absent" || bad "plain_item (case $?)"
(
  lib
  TMP=$TMPD; REGION=example-region-1; PREFIX=muster; sleep() { :; }
  : > "$TMPD/iam.calls"
  output() {
    case "$2" in
      DecisionArchiveFunctionName) echo "${STUB_ARCHIVE:-muster-dev-decisionarchive}" ;;
      ProjectionSweepFunctionName) echo muster-dev-projectionsweep ;;
      WorkerRoleName) echo role-w ;; TodoSweepRoleName) echo role-t ;;
      Paused) echo "${STUB_PAUSED:-false}" ;;
    esac
  }
  aws() { echo "$*" >> "$TMPD/iam.calls"; return 0; }
  ENVIRONMENT=prod; out=$(unfinished_check 2>&1); [[ "$out" == *"SKIPPED"*"only in dev or test"* ]] || exit 1
  ENVIRONMENT=dev
  out=$(STUB_PAUSED=true unfinished_check 2>&1); [[ "$out" == *FAIL*"paused true"* ]] || exit 2
  out=$(STUB_ARCHIVE=None unfinished_check 2>&1); [[ "$out" == *FAIL*"decision archive None"* ]] || exit 3
  ! grep -q 'iam ' "$TMPD/iam.calls"
) && ok "the unfinished-work test changes nothing outside dev and test, paused, or without the sweeps" ||
  bad "unfinished_check refusals (case $?)"
(
  lib
  PASS=0; FAIL=0
  unfinished_unavailable >/dev/null; [[ $FAIL -eq 0 ]] || exit 1
  SMOKE_UNFINISHED=1 unfinished_unavailable >/dev/null; [[ $FAIL -eq 1 ]] || exit 2
  awk '/skip processing: stack/ { s = 1 } s && /unfinished_unavailable/ { found = 1; exit } /^else$/ && s { exit } END { exit !found }' "$SMOKE"
) && ok "the unfinished-work test, asked for without a processing stack, fails instead of passing quietly" ||
  bad "unfinished_unavailable (case $?)"
(
  awk '/^    unfinished_check$/ { s = 1; next } s && /TOKEN=\$\(token_for/ { found = 1 } s && /^  else$/ { exit } END { exit !found }' "$SMOKE"
) && ok "a fresh collector token follows the unfinished-work test" || bad "token refresh after the unfinished-work test"
(
  lib
  for a in processing-decision-archive-age processing-decision-archive-heartbeat processing-projection-age processing-projection-heartbeat; do
    [[ " ${PROCESSING_ALARMS[*]} " == *" $a "* ]] || exit 1
  done
  [[ ${#PROCESSING_ALARMS[@]} -eq 13 && ${#ALWAYS_ALARMS[@]} -eq 7 ]]
) && ok "the wiring check knows all 20 alarms, the sweeps' four included" || bad "alarm list"

# ---- Cleanup: deletes a pending collector, disables the sources, and reports failure.
(
  lib
  TMP=$TMPD; API=https://api.example.com; REGION=example-region-1
  AWS_ACCESS_KEY_ID=AKIDEXAMPLE AWS_SECRET_ACCESS_KEY=$STUB_SK; unset AWS_SESSION_TOKEN
  COLLECTOR=smoke-x; COLLECTOR_PENDING=1; SOURCES_TOUCHED=1
  : > "$CURL_LOG"
  DELETE_CODE=204 PUT_CODE=200 cleanup 2>/dev/null || exit 1
  [[ $COLLECTOR_PENDING -eq 0 ]] || exit 1
  grep -q -- '-X DELETE https://api.example.com/iam/v1/collectors/smoke-x' "$CURL_LOG" || exit 1
  [[ $(grep -c '"enabled":false' "$CURL_LOG") -eq 2 ]]
) && ok "cleanup deletes the collector and disables both sources" || bad "cleanup happy path"
(
  lib
  TMP=$TMPD; API=https://api.example.com; REGION=example-region-1
  AWS_ACCESS_KEY_ID=AKIDEXAMPLE AWS_SECRET_ACCESS_KEY=$STUB_SK; unset AWS_SESSION_TOKEN
  COLLECTOR=smoke-x; COLLECTOR_PENDING=1; SOURCES_TOUCHED=1
  sleep() { :; }
  err=$(DELETE_CODE=500 PUT_CODE=500 cleanup 2>&1 >/dev/null); rc=$?
  [[ $rc -ne 0 && "$err" == *"CLEANUP FAILED: collector smoke-x"* && "$err" == *"source smoke-test-a"* ]]
) && ok "cleanup that cannot finish says what to delete by hand and returns failure" || bad "cleanup failure"
(
  lib
  TMP=$TMPD; REGION=example-region-1; PEOPLE_POOL=pool-1; PEOPLE_USERS=(smoke-1-reader smoke-1-none)
  export AWS_LOG=$TMPD/aws.log; : > "$AWS_LOG"
  cleanup 2>/dev/null || exit 1
  [[ ${#PEOPLE_USERS[@]} -eq 0 && $(grep -c '^AWS cognito-idp admin-delete-user' "$AWS_LOG") -eq 2 ]] || exit 1
  grep -q '^INPUT {"UserPoolId":"pool-1","Username":"smoke-1-none"}' "$AWS_LOG"
) && ok "cleanup deletes every temporary user" || bad "cleanup of people users"
(
  lib
  TMP=$TMPD; REGION=example-region-1; PEOPLE_POOL=pool-1; PEOPLE_USERS=(smoke-1-reader); sleep() { :; }
  err=$(DELETE_USER_FAILS=1 cleanup 2>&1 >/dev/null); rc=$?
  [[ $rc -ne 0 && "$err" == *"test user smoke-1-reader may still exist"* ]]
) && ok "a user that cannot be deleted fails cleanup with instructions" || bad "people cleanup failure"
(
  lib
  TMP=$TMPD; REGION=example-region-1; export AWS_LOG=$TMPD/aws.log; : > "$AWS_LOG"
  idp admin-set-user-password '{"Password":"S3cret-value!"}' >/dev/null
  ! grep '^AWS' "$AWS_LOG" | grep -c 'S3cret' >/dev/null && grep -q '^INPUT .*S3cret' "$AWS_LOG" && [[ -z "$(ls "$TMPD"/idp.* 2>/dev/null)" ]]
) && ok "Cognito inputs travel in a private file that is removed, never on the command line" || bad "idp input handling"
(
  lib
  # The run's own call pattern: new_person in the main shell must leave the user recorded for
  # cleanup, even when a later step fails.
  TMP=$TMPD; REGION=example-region-1; PEOPLE_POOL=pool-1; TEST_CLIENT=client-1; PEOPLE_USERS=()
  new_person smoke-2-reader muster-reader 2>/dev/null >/dev/null # the stub's sign-in has no challenge
  [[ "${PEOPLE_USERS[*]}" == smoke-2-reader ]] &&
    grep -qF 'code=$(COLLECTOR=$ABSENT_COLLECTOR && listed)' "$SMOKE" &&
    ! grep -q 'saved_collector' "$SMOKE" &&
    ! grep -q 'new_person "smoke-\$RUN-\$role"[^;]*)' "$SMOKE" &&
    grep -q 'if ! new_person "smoke-\$RUN-\$role"' "$SMOKE"
) && ok "a created user stays recorded for cleanup (not lost in a subshell)" || bad "new_person records users"
(
  lib
  # After a failed create, a user is recorded for cleanup only on proof that it is this run's:
  # it exists and carries this run's marker. Someone else's same-named user, a user that does not
  # exist, or one that cannot be read is never recorded, so cleanup never deletes it.
  TMP=$TMPD; REGION=example-region-1; PEOPLE_POOL=pool-1; TEST_CLIENT=client-1; PEOPLE_USERS=(); RUN=r1
  export AWS_LOG=$TMPD/aws-np.log; : > "$AWS_LOG"
  CREATE_USER_FAILS=UsernameExistsException GET_USER_MARKER="muster-smoke r1" new_person smoke-3-reader muster-reader 2>/dev/null >/dev/null
  [[ ${#PEOPLE_USERS[@]} -eq 0 ]] || exit 1
  CREATE_USER_FAILS=InternalErrorException GET_USER_MARKER="" new_person smoke-4-reader muster-reader 2>/dev/null >/dev/null
  [[ ${#PEOPLE_USERS[@]} -eq 0 ]] || exit 2
  CREATE_USER_FAILS=InternalErrorException GET_USER_MARKER="muster-smoke other-run" new_person smoke-5-reader muster-reader 2>/dev/null >/dev/null
  [[ ${#PEOPLE_USERS[@]} -eq 0 ]] || exit 3
  CREATE_USER_FAILS=InternalErrorException new_person smoke-6-reader muster-reader 2>/dev/null >/dev/null   # unreadable
  [[ ${#PEOPLE_USERS[@]} -eq 0 ]] || exit 4
  CREATE_USER_FAILS=InternalErrorException GET_USER_MARKER="muster-smoke r1" new_person smoke-7-reader muster-reader 2>/dev/null >/dev/null
  [[ "${PEOPLE_USERS[*]}" == smoke-7-reader ]] || exit 5
  # The marker goes in with the create call.
  grep -q '"nickname","Value":"muster-smoke r1"' "$AWS_LOG"
) && ok "after a failed create, only a user proven to be this run's is recorded for cleanup" || bad "new_person records a user it did not prove ($?)"
# A configured stack is never skipped on a failed lookup: an error stops the run, and a stack the
# configuration turns on must be there. Only an absent stack the configuration leaves off is skipped.
stackcase() { # stackcase PROCESSING-ENABLED: runs configured_stack processing in a fresh lib shell
  (
    lib
    TMP=$TMPD; REGION=example-region-1; PREFIX=muster; ENVIRONMENT=dev; CONFIG=$TMPD/stack-cfg.json
    printf '{"processing":{"enabled":%s}}' "$1" > "$CONFIG"
    configured_stack processing .processing.enabled WorkerFunctionName
  )
}
out=$(DESCRIBE_FAILS=Throttling stackcase false 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"cannot inspect stack muster-dev-processing"* ]] &&
  ok "a stack lookup that fails stops the run" || bad "failed lookup ($rc): $out"
out=$(DESCRIBE_FAILS=ValidationError DESCRIBE_WHY="Stack with id muster-dev-processing does not exist" stackcase true 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"sets .processing.enabled, but stack muster-dev-processing is not deployed"* ]] &&
  ok "a configured stack that is missing stops the run" || bad "missing configured stack ($rc): $out"
out=$(DESCRIBE_FAILS=ValidationError DESCRIBE_WHY="Stack with id muster-dev-processing does not exist" stackcase false 2>&1); rc=$?
[[ $rc -eq 0 && -z "$out" ]] && ok "an absent stack the configuration leaves off is skipped" || bad "absent stack ($rc): $out"
out=$(stackcase true 2>&1); rc=$?
[[ $rc -eq 0 && "$out" == stub-value ]] && ok "a deployed stack gives its output" || bad "deployed stack ($rc): $out"
# The run itself uses the strict lookups, not the old "empty means absent" form.
grep -qF 'PROCESSING=$(configured_stack processing .processing.enabled WorkerFunctionName) || exit 2' "$SMOKE" &&
  grep -qF 'WEB=$(configured_stack web .web.hosting WebUrl) || exit 2' "$SMOKE" &&
  grep -qF 'REMERGE=$(remerge_function) || exit 2' "$SMOKE" &&
  ! grep -qE '(WorkerFunctionName|WebUrl|RemergeFunctionName) 2>/dev/null \|\| true' "$SMOKE" &&
  ok "the processing, web and re-merge lookups stop the run on failure" || bad "a lookup still falls back to skipping"
# With the worker found, a throttled re-merge lookup stops the run; it does not skip the checks.
out=$( ( lib; TMP=$TMPD; REGION=example-region-1; PREFIX=muster; ENVIRONMENT=dev; CONFIG=$TMPD/stack-cfg.json
         printf '{"processing":{"enabled":true}}' > "$CONFIG"
         w=$(configured_stack processing .processing.enabled WorkerFunctionName) || exit 9
         [[ "$w" == stub-value ]] || exit 8
         REMERGE_FAILS=1 remerge_function ) 2>&1 ); rc=$?
[[ $rc -eq 2 && "$out" == *"cannot read RemergeFunctionName"* ]] &&
  ok "a throttled re-merge lookup after a good worker lookup stops the run" || bad "re-merge lookup ($rc): $out"
RUNLINE=$(grep -m1 '^RUN=' "$SMOKE")
( eval "$RUNLINE"; a=${RUN#*-}; eval "$RUNLINE"; b=${RUN#*-}; eval "$RUNLINE"; c=${RUN#*-}
  [[ "$RUN" =~ ^[0-9]{14}-[0-9a-f]{6}$ && ( "$a" != "$b" || "$b" != "$c" ) ]] ) &&
  ok "run IDs carry random bits, not just the second" || bad "run ID format or randomness"
(
  lib
  SRC_A=smoke-test-a; ABSENT_COLLECTOR=smoke-1-absent-beef; ABSENT_ASSET=01ZZZZZZZZZZZZZZZZZZZZZZZZ
  ABSENT_REVIEW=2000-01-01T00%3A00%3A00.000Z~R00000000000000000000000000000000
  rows=$(role_matrix)
  grep -q '^DELETE|/v1/collectors/smoke-1-absent-beef||administrator|404$' <<<"$rows" || exit 1
  ! grep -q 'no-such-collector' <<<"$rows" || exit 1
  [[ $(wc -l <<<"$rows") -eq 15 ]] && [[ $(grep -c '|administrator|' <<<"$rows") -eq 5 ]] &&
    grep -q '^GET|/v1/schema||administrator steward operator auditor reader|200$' <<<"$rows" &&
    grep -q '^GET|/v1/assets?type=virtual-system||administrator steward operator auditor reader|200$' <<<"$rows" &&
    grep -q '^GET|/v1/assets/01ZZZZZZZZZZZZZZZZZZZZZZZZ||administrator steward operator auditor reader|404$' <<<"$rows" &&
    grep -q '^GET|/v1/assets/01ZZZZZZZZZZZZZZZZZZZZZZZZ/changes||administrator steward operator auditor reader|404$' <<<"$rows" &&
    grep -q '^GET|/v1/assets.csv?type=virtual-system&columns=||administrator steward operator auditor reader|200$' <<<"$rows" &&
    grep -q '^GET|/v1/review||administrator steward auditor|200$' <<<"$rows" &&
    grep -q '^GET|/v1/review/2000-01-01T00%3A00%3A00.000Z~R0\{32\}||administrator steward auditor|404$' <<<"$rows"
) && ok "the role matrix covers all fifteen routes" || bad "role matrix"
(
  lib
  SMOKE_EMAIL=smoke-owner-1@example.com
  o=$(observation smoke-test-a smoke-1-x)
  jq -e '.attributes.pointOfContactEmail == "smoke-owner-1@example.com"' <<<"$o" >/dev/null &&
    jq -e '.allowedFields | index("pointOfContactEmail") != null' <<<"$(source_json smoke-test-a true)" >/dev/null
) && ok "the smoke report carries a confidential value its source may send" || bad "smoke confidential value"
(
  lib
  TMP=$TMPD; TEST_CLIENT=client-1
  (umask 077; echo '{"AccessToken":"a1","RefreshToken":"r1-secret","IdToken":"i1"}' > "$TMP/tokens-u1.json")
  idp() { [[ $1 == get-tokens-from-refresh-token ]] && printf '%s' "$2" > "$TMPD/refresh.in" &&
    echo '{"AuthenticationResult":{"AccessToken":"a2","RefreshToken":"r2","IdToken":"i2"}}'; }
  refresh_person u1 || exit 1
  jq -e '.RefreshToken == "r1-secret" and .ClientId == "client-1"' "$TMPD/refresh.in" >/dev/null || exit 2
  [[ $(token_of u1 AccessToken) == a2 && $(token_of u1 RefreshToken) == r2 ]] || exit 3
  [[ $(stat -c %a "$TMP/tokens-u1.json") == 600 ]] || exit 4
  idp() { return 1; }
  ! refresh_person u1 2>/dev/null
) && ok "a token refresh goes through the private-input helper and keeps the rotated token" || bad "refresh_person (case $?)"

# A fake read API for the clearance checks: token tok-ROLE; LEAK names a role that gets too much.
clearance_api() {
  TMP=$TMPD; RUN=1; ASSET_A=01JASSET000000000000000001; SMOKE_EMAIL=smoke-owner-1@example.com
  SETTLE_SECONDS=0; sleep() { :; }
  CONFIG=$TMPD/clearance-config.json
  printf '%s\n' "${CLEARANCE_CONFIG:-{\}}" > "$CONFIG"
  refresh_person() { (umask 077; jq -n --arg r "${1##*-}" '{AccessToken: ("tok-" + $r)}' > "$TMP/tokens-$1.json"); }
  sees() { [[ $1 =~ ^(administrator|auditor|steward)$ || $1 == "${LEAK:-}" || $1 == "${RAISED:-}" ]]; }
  person() {
    local role=${3#tok-} e=$SMOKE_EMAIL
    case $2 in
      /v1/schema)
        jq -n --arg c "$(case $role in administrator | auditor) echo restricted ;; steward) echo confidential ;;
          "${RAISED:-}") echo confidential ;; *) echo internal ;; esac)" '{clearance: $c}' > "$TMP/body"; echo 200 ;;
      "/v1/assets/$ASSET_A")
        if sees "$role"; then jq -n --arg e "$e" '{asset: {attributes: {pointOfContactEmail: {value: $e, provenance: {}}}}}'
        else echo '{"asset":{"attributes":{"pointOfContactEmail":{"masked":true,"reason":"clearance"}}}}'; fi > "$TMP/body"; echo 200 ;;
      "/v1/assets/$ASSET_A/changes"*)
        if sees "$role"; then jq -n --arg e "$e" '{changes: [{fields: [{field: "pointOfContactEmail", after: {value: $e}}]}]}'
        else echo '{"changes":[{"fields":[{"field":"pointOfContactEmail","masked":true,"reason":"clearance"}]}]}'; fi > "$TMP/body"; echo 200 ;;
      *pointOfContactEmail*)
        if sees "$role"; then jq -n --arg a "$ASSET_A" '{assets: [{assetId: $a}]}' > "$TMP/body"; echo 200
        else echo '{"error":"you may not search"}' > "$TMP/body"; echo 403; fi ;;
      *) echo 500 ;;
    esac
  }
  person_csv() {
    if sees "${2#tok-}"; then
      printf '"assetId","assetType","deviceName","pointOfContactEmail"\r\n"%s","virtual-system","smoke-vm01","%s"\r\n' \
        "$ASSET_A" "$SMOKE_EMAIL" > "$TMP/export.csv"; echo 200
    else echo '{"error":"no"}' > "$TMP/export.csv"; echo 403; fi
  }
}
(
  lib
  clearance_api
  clearance_check >/dev/null
  [[ $FAIL -eq 0 && $PASS -eq 35 ]] || { echo "pass $PASS fail $FAIL" >&2; exit 1; }
) && ok "the clearance checks pass on an API that masks by role" || bad "clearance checks (correct API)"
(
  for leak in reader operator; do
    (
      lib
      clearance_api
      LEAK=$leak
      clearance_check >/dev/null
      [[ $FAIL -ge 4 ]]
    ) || exit 1
  done
) && ok "the clearance checks fail when a role below the field's sensitivity gets it" || bad "clearance checks (leaky API)"
(
  lib
  # A deployment that raises the reader to confidential: the reader's checks expect the value.
  CLEARANCE_CONFIG='{"clearance":{"reader":"confidential"}}' RAISED=reader clearance_api
  RAISED=reader
  [[ $(ceiling_of reader) == confidential && $(ceiling_of operator) == internal &&
    $(ceiling_of administrator) == restricted ]] || exit 1
  clearance_check >/dev/null
  [[ $FAIL -eq 0 && $PASS -eq 35 ]] || { echo "pass $PASS fail $FAIL" >&2; exit 2; }
) && ok "the clearance checks follow the configuration's ceilings" || bad "clearance checks (configured ceilings, case $?)"
(
  lib
  cleanup() { return 1; }
  (trap on_exit EXIT; true)
  [[ $? -eq 1 ]]
) && ok "a run whose checks pass still fails when cleanup fails" || bad "on_exit exit code"

# ---- The saturated-consumer test (scripts/smoke-saturation.sh).
# sat_fixture: a passing sat_verdict input. Samples every minute for 70 minutes, the oldest to-do
# arriving at B+60 (eligible from B+960); a run before that (r0), two qualifying runs (r1
# B+1200..B+1800, r2 B+2100..B+2700), one decided load report in r1; the checkpoint after each.
B=999999960
sat_fixture() {
  jq -n --argjson b "$B" '
    def ev($t; $s; $m): {t: ($t * 1000), stream: $s, message: $m};
    def app($t; $s; $o): ev($t; $s; ($o | tojson));
    def lra($t): if $t > $b + 2700 then $b + 2690 elif $t > $b + 1800 then $b + 1790 elif $t > $b + 420 then $b + 410 else null end;
    {reserved: 2, cutoff: 900, maxGap: 150, prefix: "smoke-R-load-",
     samples: [range($b; $b + 4201; 60) | {t: ., count: 5000, oldest: ($b + 60), lastRunAt: lra(.)}],
     events: [
       ev($b + 300; "s1"; "START RequestId: r0 Version: $LATEST"),
       app($b + 420; "s1"; {message: "to-do sweep finished", completed: true}),
       ev($b + 1200; "s1"; "START RequestId: r1 Version: $LATEST"),
       app($b + 1500; "s1"; {message: "decided", observationId: "smoke-R-load-r1-0001", kind: "assigned"}),
       app($b + 1800; "s1"; {message: "to-do sweep finished", completed: true}),
       ev($b + 2100; "s1"; "START RequestId: r2 Version: $LATEST"),
       app($b + 2700; "s1"; {message: "to-do sweep finished", completed: true})],
     iteratorAge: [range($b; $b + 4201; 60) | {t: ., v: 120000}],
     concurrency: [range($b; $b + 4201; 60) | {t: ., v: 2}],
     throttles: [range($b; $b + 4201; 60) | {t: ., v: 3}],
     heartbeats: [{t: ($b + 420), v: 1}, {t: ($b + 1800), v: 1}, {t: ($b + 2700), v: 1}],
     counters: {Corruption: 0, ValidationFailures: 0, ArchiveMismatches: 0, MissingMarkers: 0}}'
}
# sat_case NAME JQ-EDIT WANT: the verdict on the fixture after the edit fails with WANT in a failure.
sat_case() {
  local v
  v=$(sat_fixture | jq -c --argjson b "$B" "$2" | sat_verdict)
  if jq -e --arg w "$3" '.pass == false and any(.failures[]; contains($w))' <<<"$v" >/dev/null; then
    ok "saturation verdict: $1"
  else
    bad "saturation verdict: $1 ($(jq -c '.failures' <<<"$v" | head -c 300))"
  fi
}
(
  lib
  v=$(sat_fixture | sat_verdict)
  jq -e --argjson b "$B" '.pass and .eligibleAt == $b + 960 and .interval == {from: ($b + 1200), to: ($b + 2700)}
    and ([.runs[].id] == ["r0", "r1", "r2"]) and .runs[1].decided == 1 and .maxConcurrency == 2' <<<"$v" >/dev/null || {
    echo "$v" >&2
    exit 1
  }
) && ok "saturation verdict: the fixture passes, with its interval and runs" || bad "saturation verdict: the fixture"
(
  lib
  fails=0 # this subshell's own count: bad here cannot reach the parent's
  sat_case "a gap in the backlog samples fails" 'del(.samples[] | select(.t > $b + 1400 and .t < $b + 1600))' "gap longer than"
  sat_case "a backlog that emptied in the interval fails" '(.samples[] | select(.t == $b + 1500) | .count) = 0' "emptied inside"
  sat_case "a failed backlog read in the interval fails" '(.samples[] | select(.t == $b + 1500) | .count) = null' "could not be read"
  sat_case "a missing IteratorAge minute fails" 'del(.iteratorAge[] | select(.t == $b + 1500))' "IteratorAge is missing for 1 of"
  sat_case "an IteratorAge of a minute or less fails" '(.iteratorAge[] | select(.t == $b + 1500) | .v) = 60000' "60 seconds or less in 1"
  sat_case "an unreadable IteratorAge fails" '.iteratorAge = null' "IteratorAge could not be read"
  sat_case "a single qualifying run fails" 'del(.events[] | select(.t >= ($b + 2100) * 1000))' "fewer than two sweep runs"
  sat_case "two finished lines from one invocation are one run" 'del(.events[] | select(.t == ($b + 2100) * 1000))' "fewer than two sweep runs"
  sat_case "a run with no committed decision for the load fails" \
    '(.events[] | select(.t == ($b + 1500) * 1000) | .message) = ({message: "to-do handled", observationId: "smoke-R-load-r1-0001", outcome: "done"} | tojson)' \
    "committed no decision"
  sat_case "a decision for another report does not count" \
    '(.events[] | select(.t == ($b + 1500) * 1000) | .message) = ({message: "decided", observationId: "smoke-other-1"} | tojson)' \
    "committed no decision"
  sat_case "another run in the interval that did not complete fails" \
    '.events += [{t: (($b + 2400) * 1000), stream: "s2", message: "START RequestId: rx Version: $LATEST"}]' "did not complete: rx"
  sat_case "a missing heartbeat fails" 'del(.heartbeats[] | select(.t == $b + 2700))' "no TodoSweepRuns heartbeat"
  sat_case "an unreadable heartbeat fails" '.heartbeats = null' "TodoSweepRuns could not be read"
  sat_case "a worker below its reserved concurrency fails" '.concurrency |= map(.v = 1)' "never reached its reserved concurrency"
  sat_case "a checkpoint that did not advance past the first run fails" \
    '(.samples[] | select(.t > $b + 2700) | .lastRunAt) = ($b + 1790)' "does not fall inside that run"
  sat_case "a checkpoint not read after a run fails" '(.samples[] | select(.t > $b + 1800) | .lastRunAt) = null' "no checkpoint was read"
  sat_case "a backlog that never passed the cutoff fails" '.samples |= map(.oldest = .t)' "never reached the sweep"
  sat_case "a nonzero integrity counter fails" '.counters.Corruption = 2' "Corruption summed to 2"
  sat_case "unreadable integrity counters fail" '.counters = null' "integrity counters could not be read"
  sat_case "a qualifying run that crashed fails, even if later runs completed" \
    '.events += [{t: (($b + 3000) * 1000), stream: "s1", message: "START RequestId: r3 Version: $LATEST"},
                 {t: (($b + 3600) * 1000), stream: "s1", message: ({message: "to-do sweep finished", completed: true} | tojson)}]
     | del(.events[] | select(.t == ($b + 1800) * 1000))' "did not complete"
  sat_case "a run that started with no load to-do past its cutoff does not qualify" \
    '(.samples[] | select(.t >= $b + 1980 and .t <= $b + 2100) | .oldest) = ($b + 1900)' "fewer than two sweep runs started with a load to-do"
  sat_case "a run with no backlog sample just before it does not qualify" \
    'del(.samples[] | select(.t >= $b + 1900 and .t <= $b + 2100))' "fewer than two sweep runs started with a load to-do"
  # A run that starts with aged work between two samples, then crashes, still qualifies, so it
  # fails the test rather than dropping out (the first eligible sample comes after it).
  sat_case "a crashed run that started between samples with aged work fails" \
    '.samples |= map(.oldest = $b + 40)
     | .events += [{t: (($b + 950) * 1000), stream: "s3", message: "START RequestId: rc Version: $LATEST"}]' \
    "sweep run rc, one of the two qualifying runs, did not complete"
  exit $((fails > 0))
) || bad "saturation verdict: a case above failed"
(
  lib
  PREFIX=m ENVIRONMENT=dev beat='[{"t":60,"v":1}]'
  sat_metric() { [[ "$2" == ValidationFailures ]] && { echo '[{"t":60,"v":1},{"t":120,"v":2}]'; return 0; }; echo '[]'; }
  [[ $(sat_counters 0 600 "$beat") == '{"Corruption":0,"ValidationFailures":3,"ArchiveMismatches":0,"MissingMarkers":0}' ]] || exit 1
  sat_metric() { [[ "$2" == ArchiveMismatches ]] && return 1; echo '[]'; }
  ! sat_counters 0 600 "$beat" >/dev/null || exit 2
  # No data anywhere is a wrong query or a stopped job, not a clean run.
  sat_metric() { echo '[]'; }
  sat_counters 0 600 "$beat" >/dev/null || exit 3
  for none in '[]' null '' '[{"t":60,"v":0}]'; do ! sat_counters 0 600 "$none" >/dev/null || exit 4; done
) && ok "integrity counters: a missing datapoint is zero, the datapoints are summed, a failed read or no heartbeat fails" ||
  bad "sat_counters (case $?)"
(
  lib
  # A CloudWatch that, like the real one, answers only for a series' exact dimensions, each its
  # own argument. The two installations' counters differ, so reading the wrong one shows.
  REGION=example-region-1 ENVIRONMENT=dev
  aws() {
    local i dims=() v=''
    printf '%s\n' "$*" >> "$TMPD/dims.calls"
    for ((i = 1; i <= $#; i++)); do
      [[ ${!i} == --dimensions ]] || continue
      for ((i++; i <= $#; i++)); do [[ ${!i} == --* ]] && break; dims+=("${!i}"); done
      break
    done
    if [[ ${#dims[@]} -eq 2 && ${dims[1]} == Name=Environment,Value=dev ]]; then
      case ${dims[0]} in Name=Prefix,Value=other) v=7 ;; Name=Prefix,Value=muster) v=3 ;; esac
    fi
    [[ -n "$v" ]] && echo "{\"Datapoints\":[{\"Timestamp\":\"2026-12-24T00:00:00Z\",\"Sum\":$v}]}" || echo '{"Datapoints":[]}'
  }
  totals() { # totals PREFIX: its heartbeat, then its counters
    PREFIX=$1; local hb; hb=$(sat_metric Muster/Processing TodoSweepRuns "$(sat_dims)" Sum 0 600)
    echo "$(jq '.[0].v' <<<"$hb") $(sat_counters 0 600 "$hb")"
  }
  each() { echo "$1 {\"Corruption\":$1,\"ValidationFailures\":$1,\"ArchiveMismatches\":$1,\"MissingMarkers\":$1}"; }
  [[ $(totals other) == "$(each 7)" ]] || exit 1
  [[ $(totals muster) == "$(each 3)" ]] || exit 2
  [[ $(totals nobody) == "null " ]] || exit 3
  # The log queries follow the prefix too.
  : > "$TMPD/dims.calls"
  PREFIX=other; sat_sweep_events 0 "$TMPD/ev.json"; PREFIX=muster; sat_sweep_events 0 "$TMPD/ev.json"
  grep -q -- '--log-group-name /muster/other/dev/todosweep ' "$TMPD/dims.calls" &&
    grep -q -- '--log-group-name /muster/dev/todosweep ' "$TMPD/dims.calls"
) && ok "metric and log reads name this installation's prefix; another's data does not count" ||
  bad "installation series (case $?)"
(
  lib
  sleep() { :; }
  echo 0 > "$TMPD/metric.calls"
  sat_metric() {
    local n; n=$(($(cat "$TMPD/metric.calls") + 1)); echo "$n" > "$TMPD/metric.calls"
    ((n >= 3)) && echo '[{"t":600,"v":120000}]' || echo '[]'
  }
  [[ $(sat_metric_until ns m d Maximum 0 900 600 600 $(($(date +%s) + 600))) == '[{"t":600,"v":120000}]' ]] || exit 1
  [[ $(cat "$TMPD/metric.calls") == 3 ]] || exit 2
  echo 0 > "$TMPD/metric.calls"
  sat_metric() { echo '[]'; }
  [[ $(sat_metric_until ns m d Maximum 0 900 600 600 $(($(date +%s) - 1))) == '[]' ]] || exit 3
  sat_metric() { return 1; }
  ! sat_metric_until ns m d Maximum 0 900 600 600 $(($(date +%s) + 600)) >/dev/null || exit 4
  # An earlier minute published late is waited for too, not only the last one.
  echo 0 > "$TMPD/metric.calls"
  sat_metric() {
    local n; n=$(($(cat "$TMPD/metric.calls") + 1)); echo "$n" > "$TMPD/metric.calls"
    ((n >= 2)) && echo '[{"t":540,"v":1},{"t":600,"v":1},{"t":660,"v":1}]' || echo '[{"t":540,"v":1},{"t":660,"v":1}]'
  }
  [[ $(sat_metric_until ns m d Maximum 0 900 540 660 $(($(date +%s) + 600)) | jq length) == 3 && $(cat "$TMPD/metric.calls") == 2 ]]
) && ok "a late metric is read again until it arrives; one that never does is returned missing; a failed read fails" ||
  bad "sat_metric_until (case $?)"
(
  lib
  TMP="$TMPD/sat-round"; mkdir -p "$TMP"; SRC_A=smoke-test-a; RUN=R; SAT_ASSETS=250; SMOKE_EMAIL=o@example.com
  sat_batch() { case "$1" in *b1.json) echo "200 100 0 0" ;; *b2.json) echo "200 60 40 0" ;; *) echo "200 50 0 0" ;; esac; }
  [[ $(sat_round 3) == "250 250" ]] || exit 1
  jq -e -s 'add | length == 250 and (map(.observationId) | unique | length) == 250
    and .[0].observationId == "smoke-R-load-r3-0000" and .[249].identifiers["vm-id"] == "vm-smoke-load-0249"
    and all(.attributes.deviceName == "smoke-load-R-r3") and all(.sourceId == "smoke-test-a")' \
    "$TMP"/sat-r3/b1.json "$TMP"/sat-r3/b2.json "$TMP"/sat-r3/b3.json >/dev/null || exit 2
  sat_batch() { case "$1" in *b2.json) echo "200 99 0 1" ;; *) echo "200 100 0 0" ;; esac; }
  [[ $(sat_round 4) == "250 200" ]] || exit 3
  sat_batch() { case "$1" in *b3.json) echo "503 0 0 0" ;; *) echo "200 100 0 0" ;; esac; }
  [[ $(sat_round 5) == "250 200" ]]
) && ok "a load round sends every asset once, and a rejection or a refused batch is not counted as taken" ||
  bad "sat_round (case $?)"
(
  lib
  TMP="$TMPD"; API=https://api.example.com; TOKEN=t; sleep() { :; }
  echo 0 > "$TMPD/curl.calls"
  curl() {
    local n out; n=$(($(cat "$TMPD/curl.calls") + 1)); echo "$n" > "$TMPD/curl.calls"
    while [[ $# -gt 0 ]]; do [[ "$1" == -o ]] && out=$2; shift; done
    if ((n == 1)); then printf '%s' 429; else echo '{"accepted":60,"duplicate":40,"rejected":0}' > "$out"; printf '%s' 200; fi
  }
  echo '[]' > "$TMPD/b.json"
  [[ $(sat_batch "$TMPD/b.json") == "200 60 40 0" && $(cat "$TMPD/curl.calls") == 2 ]] || exit 1
  echo 0 > "$TMPD/curl.calls"
  curl() { echo 1 > "$TMPD/curl.calls"; printf '%s' 400; }
  [[ $(sat_batch "$TMPD/b.json") == "400 0 0 0" ]]
) && ok "a load batch is retried after a throttle, and a refusal is not retried" || bad "sat_batch (case $?)"
(
  lib
  PASS=0; FAIL=0
  sat_unavailable >/dev/null; [[ $FAIL -eq 0 ]] || exit 1
  SMOKE_SATURATION=1 sat_unavailable >/dev/null; [[ $FAIL -eq 1 ]] || exit 2
  awk '/skip processing: stack/ { s = 1 } s && /sat_unavailable/ { found = 1; exit } /^else$/ && s { exit } END { exit !found }' "$SMOKE" || exit 3
  # The token is renewed after the test, which outlasts its 15-minute lifetime.
  awk '/^    saturation_check$/ { s = 1; next } s && /TOKEN=\$\(token_for/ { found = 1 } s && /^  else$/ { exit } END { exit !found }' "$SMOKE"
) && ok "the saturation test fails when asked for without a processing stack, and renews the token after" ||
  bad "sat_unavailable (case $?)"
(
  lib
  TMP=$TMPD; REGION=example-region-1; PREFIX=muster; PROCESSING=muster-dev-processworker; sleep() { :; }
  : > "$TMPD/sat.calls"
  output() { case "$2" in TodoSweepFunctionName) echo muster-dev-todosweep ;; Paused) echo "${STUB_PAUSED:-false}" ;; esac; }
  aws() {
    echo "$*" >> "$TMPD/sat.calls"
    case "$*" in
      *list-event-source-mappings*) printf '%b\n' "${STUB_MAPPINGS:-u-5\tEnabled\tarn:stream}" ;;
      *get-function-concurrency*) echo "${STUB_RESERVED:-2}" ;;
    esac
    return 0
  }
  sat_open_shards() { echo "${STUB_SHARDS:-4}"; }
  sat_todos() { echo "${STUB_TODOS:-0 0}"; }
  sat_round() { echo "SENT" >> "$TMPD/sat.calls"; echo "0 0"; }
  ENVIRONMENT=prod; out=$(saturation_check 2>&1); [[ "$out" == *"SKIPPED"*"only in dev or test"* ]] || exit 1
  # A long-lived dev deployment is refused unless named, before anything is read.
  ENVIRONMENT=dev; : > "$TMPD/sat.calls"
  out=$(saturation_check 2>&1)
  [[ "$out" == *FAIL*"temporary deployment"* && "$out" == *"SMOKE_SATURATION_CONFIRM=muster-dev"* && ! -s "$TMPD/sat.calls" ]] || exit 9
  out=$(SMOKE_SATURATION_CONFIRM=muster-dev STUB_PAUSED=true saturation_check 2>&1); [[ "$out" == *FAIL*"paused true"* ]] || exit 10
  ENVIRONMENT=test
  out=$(STUB_PAUSED=true saturation_check 2>&1); [[ "$out" == *FAIL*"paused true"* ]] || exit 2
  out=$(STUB_MAPPINGS='u-5\tDisabled\tarn:stream' saturation_check 2>&1); [[ "$out" == *FAIL*"u-5 Disabled"* ]] || exit 3
  out=$(STUB_MAPPINGS='u-5\tEnabled\tarn:a\nu-6\tEnabled\tarn:b' saturation_check 2>&1); [[ "$out" == *FAIL*"u-6 Enabled"* ]] || exit 4
  out=$(STUB_RESERVED=None saturation_check 2>&1); [[ "$out" == *FAIL*"reserved concurrency"*"None"* ]] || exit 5
  out=$(STUB_SHARDS=2 saturation_check 2>&1); [[ "$out" == *FAIL*"more open shards"*"got 2"* ]] || exit 6
  out=$(STUB_TODOS="7 1000" saturation_check 2>&1); [[ "$out" == *FAIL*"no to-dos are outstanding"*"got 7"* ]] || exit 7
  out=$(SMOKE_LOAD_ASSETS='1+1' saturation_check 2>&1); [[ "$out" == *FAIL*"whole numbers"* ]] || exit 8
  ! grep -q "SENT" "$TMPD/sat.calls"
) && ok "the saturation test sends nothing outside dev and test, or when a precondition is missing" ||
  bad "saturation_check preconditions (case $?)"
(
  # Reaching the cap before two qualifying runs fails the test. A fake clock: sleep moves it on.
  lib
  TMP="$TMPD/sat-cap"; mkdir -p "$TMP"; REGION=example-region-1; PREFIX=muster; PROCESSING=muster-dev-processworker
  ENVIRONMENT=test RUN=R SRC_A=smoke-test-a PASS=0 FAIL=0
  FAKE=1000000000
  date() { if [[ "$*" == "+%s" ]]; then echo "$FAKE"; else command date "$@"; fi; }
  sleep() { FAKE=$((FAKE + ${1%%.*})); }
  output() { case "$2" in TodoSweepFunctionName) echo muster-dev-todosweep ;; Paused) echo false ;; esac; }
  aws() { case "$*" in *list-event-source-mappings*) printf 'u-5\tEnabled\tarn:stream\n' ;; *get-function-concurrency*) echo 2 ;; esac; return 0; }
  sat_open_shards() { echo 4; }
  sat_todos() { echo "0 0"; }
  echo 0 > "$TMP/rounds"; : > "$TMP/order"
  sat_round() { echo $(($(cat "$TMP/rounds") + 1)) > "$TMP/rounds"; echo round >> "$TMP/order"; echo "2000 2000"; }
  sat_sweep_events() { echo '[]' > "$2"; }
  sat_metric() { echo '[]'; }
  sweep_last_run() { :; }
  token_for() { echo token >> "$TMP/order"; echo token; }
  instance_of() { :; }
  out=$(SMOKE_LOAD_MAX_REPORTS=4000 SMOKE_METRIC_SETTLE_SECONDS=1 saturation_check 2>&1)
  [[ "$out" == *"FAIL the load stayed under SMOKE_LOAD_MAX_REPORTS (4000)"* &&
    "$out" == *"FAIL two qualifying sweep runs completed within 75 minutes"* &&
    "$out" == *"stopped: cap"* && $(cat "$TMP/rounds") == 2 ]] || { echo "$out" | head -40 >&2; exit 1; }
  # The load starts with a token fetched for it, not the one the smoke test was holding.
  [[ $(head -1 "$TMP/order") == token ]] || exit 2
  # No token for the load: nothing is sent.
  : > "$TMP/order"; token_for() { :; }
  out=$(saturation_check 2>&1)
  [[ "$out" == *"FAIL a fresh collector token for the load"* && ! -s "$TMP/order" ]] || exit 3
) && ok "the saturation test stops at the report cap and fails" || bad "saturation cap (case $?)"

(
  # A collector token that cannot be renewed stops the load; nothing is sent without one.
  lib
  TMP="$TMPD/sat-token"; mkdir -p "$TMP"; REGION=example-region-1; PREFIX=muster; PROCESSING=muster-test-processworker
  ENVIRONMENT=test RUN=R SRC_A=smoke-test-a PASS=0 FAIL=0
  FAKE=1000000000
  date() { if [[ "$*" == "+%s" ]]; then echo "$FAKE"; else command date "$@"; fi; }
  sleep() { FAKE=$((FAKE + ${1%%.*})); }
  output() { case "$2" in TodoSweepFunctionName) echo muster-test-todosweep ;; Paused) echo false ;; esac; }
  aws() { case "$*" in *list-event-source-mappings*) printf 'u-5\tEnabled\tarn:stream\n' ;; *get-function-concurrency*) echo 2 ;; esac; return 0; }
  sat_open_shards() { echo 4; }
  sat_todos() { echo "0 0"; }
  echo 0 > "$TMP/rounds"
  sat_round() { echo $(($(cat "$TMP/rounds") + 1)) > "$TMP/rounds"; echo "2000 2000"; }
  sat_sweep_events() { echo '[]' > "$2"; }
  sat_metric() { echo '[]'; }
  sweep_last_run() { :; }
  # One token for the load's start, then none: the renewal ten minutes in fails.
  echo 0 > "$TMP/tokens"
  token_for() { local n; n=$(($(cat "$TMP/tokens") + 1)); echo "$n" > "$TMP/tokens"; ((n == 1)) && echo token; return 0; }
  instance_of() { :; }
  out=$(SMOKE_METRIC_SETTLE_SECONDS=1 saturation_check 2>&1)
  [[ "$out" == *"FAIL every load batch was taken whole"*"the collector token could not be renewed"* &&
    "$out" == *"stopped: send-failed"* ]] || { echo "$out" | head -30 >&2; exit 1; }
) && ok "a collector token that cannot be renewed stops the saturation load" || bad "saturation token renewal (case $?)"
(
  lib
  AWS_ACCESS_KEY_ID=AKIDEXAMPLE AWS_SECRET_ACCESS_KEY=secretexample AWS_SESSION_TOKEN=sess
  export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
  out=$(curl_secrets bearer ""); rc=$?
  [[ $rc -ne 0 && -z "$out" ]] || exit 1
  [[ $(curl_secrets bearer tok) == 'header = "Authorization: Bearer tok"' ]] || exit 2
  out=$(curl_secrets iam); [[ "$out" == *'user = "AKIDEXAMPLE:secretexample"'* && "$out" == *"x-amz-security-token: sess"* ]] || exit 3
  # No key reaches an external command's arguments (visible to ps): a jq that logs its arguments.
  mkdir -p "$TMPD/argv-bin"; real_jq=$(command -v jq)
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "%s/argv.log"\nexec "%s" "$@"\n' "$TMPD" "$real_jq" > "$TMPD/argv-bin/jq"
  chmod +x "$TMPD/argv-bin/jq"; : > "$TMPD/argv.log"
  PATH="$TMPD/argv-bin:$PATH" curl_secrets iam >/dev/null
  [[ -s "$TMPD/argv.log" ]] && ! grep -q "secretexample\|sess" "$TMPD/argv.log" || exit 7
  out=$(curl_secrets); [[ $? -ne 0 && -z "$out" ]] || exit 4
  # A person call with no token sends no credentials at all.
  TMP=$TMPD; API=https://api.example.com; : > "$CURL_LOG"
  person GET /v1/assets "" >/dev/null
  ! grep -q "secretexample\|AKIDEXAMPLE" "$CURL_LOG"
) && ok "an empty bearer token sends no credentials, never the AWS keys" || bad "curl_secrets (case $?)"
(
  lib
  TMP="$TMPD"; API=https://api.example.com; TOKEN=""; sleep() { :; }
  echo 0 > "$TMPD/curl.calls"
  curl() { echo 1 > "$TMPD/curl.calls"; printf '%s' 200; }
  echo '[]' > "$TMPD/b.json"
  [[ $(sat_batch "$TMPD/b.json") == "no-token 0 0 0" && $(cat "$TMPD/curl.calls") == 0 ]] || exit 1
  # Numbers in a response are untrusted: anything but a whole number is unreadable, never run.
  TOKEN=t
  curl() {
    local out; while [[ $# -gt 0 ]]; do [[ "$1" == -o ]] && out=$2; shift; done
    printf '{"accepted":"x[$(touch %s/pwned)]","duplicate":0,"rejected":0}' "$TMPD" > "$out"; printf '%s' 200
  }
  [[ $(sat_batch "$TMPD/b.json") == "200 0 0 unreadable" ]] || exit 2
  curl() { local out; while [[ $# -gt 0 ]]; do [[ "$1" == -o ]] && out=$2; shift; done; echo '{"accepted":1.5}' > "$out"; printf '%s' 200; }
  [[ $(sat_batch "$TMPD/b.json") == "200 0 0 unreadable" ]] || exit 3
  TMP="$TMPD/sat-num"; mkdir -p "$TMP"; SRC_A=smoke-test-a; RUN=R; SAT_ASSETS=100; SMOKE_EMAIL=o@example.com
  sat_batch() { printf '200 x[$(touch %s/pwned)] 0 0\n' "$TMPD"; }
  [[ $(sat_round 1) == "100 0" ]] || exit 4
  [[ ! -e "$TMPD/pwned" ]]
) && ok "a load batch needs a token, and only whole numbers from a response are counted" || bad "sat_batch numbers (case $?)"
(
  lib
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
  TMP="$TMPD/creds"; mkdir -p "$TMP"; echo 0 > "$TMPD/export.calls"
  aws() {
    [[ "$*" == *export-credentials* ]] || return 0
    echo $(($(cat "$TMPD/export.calls") + 1)) > "$TMPD/export.calls"
    [[ -n "${STUB_EXPORT_FAILS:-}" ]] && return 255
    jq -cn --arg e "$(command date -u -d "@$(($(command date +%s) + ${STUB_LIFE:-3600}))" +%Y-%m-%dT%H:%M:%SZ)" \
      --arg k "AK$(cat "$TMPD/export.calls")" '{Version: 1, AccessKeyId: $k, SecretAccessKey: "sk", SessionToken: "st", Expiration: $e}'
  }
  [[ $(curl_secrets iam | head -1) == 'user = "AK1:sk"' ]] || exit 1
  [[ $(curl_secrets iam | head -1) == 'user = "AK1:sk"' && $(cat "$TMPD/export.calls") == 1 ]] || exit 2
  [[ $(stat -c %a "$TMP/iam-creds") == 600 ]] || exit 3
  # Within 10 minutes of expiry: renewed.
  rm -f "$TMP/iam-creds"; STUB_LIFE=300 curl_secrets iam >/dev/null
  [[ $(curl_secrets iam | head -1) == 'user = "AK3:sk"' ]] || exit 4
  # A renewal that fails keeps the old copy; with no copy at all, nothing is sent.
  rm -f "$TMP/iam-creds"; STUB_LIFE=300 curl_secrets iam >/dev/null
  [[ $(STUB_EXPORT_FAILS=1 curl_secrets iam | head -1) == 'user = "AK4:sk"' ]] || exit 5
  rm -f "$TMP/iam-creds"
  out=$(STUB_EXPORT_FAILS=1 curl_secrets iam); [[ $? -ne 0 && -z "$out" ]] || exit 6
  # The CLI is not handed a frozen copy: the main flow exports no AWS keys.
  ! grep -qE '^export AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)' "$SMOKE"
) && ok "curl's AWS credentials are renewed before they expire, kept private, and never frozen for the CLI" ||
  bad "iam_creds (case $?)"
(
  # A run's sweep log is far larger than one command-line argument may be (128 KiB on Linux).
  lib
  SAT_SAMPLES="$TMPD/big-samples.jsonl"; : > "$SAT_SAMPLES"; SAT_RESERVED=2; SAT_PREFIX=smoke-R-load-
  jq -cn '[range(0; 3000) | {t: (1000000000000 + .), stream: "s1", message: ({message: "decided", observationId: "smoke-R-load-r1-\(.)", padding: ("x" * 100)} | tojson)}]' > "$TMPD/big-events.json"
  (($(stat -c %s "$TMPD/big-events.json") > 300000)) || exit 1
  sat_input "$TMPD/big-events.json" '[]' '[]' '[]' '[]' '{}' | jq -e '.events | length == 3000' >/dev/null || exit 2
  # And a log that could not be read is "null" in the file, not an old copy.
  REGION=example-region-1; ENVIRONMENT=test
  aws() { return 254; }
  echo '[1]' > "$TMPD/stale-events.json"
  ! sat_sweep_events 0 "$TMPD/stale-events.json" && [[ $(cat "$TMPD/stale-events.json") == null ]]
) && ok "the sweep log goes to the verdict through a file, whatever its size" || bad "sat_input size (case $?)"

# Every S3 call the smoke makes is on the evidence bucket and names its owner, the configuration's
# account: a bucket of the same name in another account is never read. Checked on the text,
# because those reads are in the run itself, which needs a deployment.
calls=$(grep -c 'aws s3api\|aws s3 ' "$SMOKE")
[[ $calls -ge 4 ]] &&
  ! grep 'aws s3api\|aws s3 ' "$SMOKE" | grep -qv -- '--bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT"' &&
  grep -q '^ACCOUNT=$(jq -er .account "$CONFIG")' "$SMOKE" &&
  ok "every one of the smoke's $calls S3 calls names the evidence bucket's owner" ||
  bad "a smoke S3 call without its owner: $(grep 'aws s3api\|aws s3 ' "$SMOKE" | grep -v -m1 -- '--expected-bucket-owner "$ACCOUNT"')"

[[ $fails -eq 0 ]] || { echo "test-smoke-dev: $fails failure(s)"; exit 1; }
echo "test-smoke-dev: all passed"
