#!/usr/bin/env bash
# Smoke test a deployed Muster environment end to end, through the public API.
#
# NETWORK: yes. Calls the deployed API, Cognito, CloudFormation, STS, DynamoDB, and S3 with the
# AWS credentials in your environment. Administration calls go to the IAM-signed /iam/v1 routes,
# so the deployment must have adminApi.iamRoutes on. Run it after every deploy:
#
#   make smoke                                  # uses infrastructure/config/dev.json
#   scripts/smoke-dev.sh path/to/config.json    # another deployment configuration
#
# Safety:
#   - Runs only when the configuration's environment is "dev" or "test", unless you set
#     SMOKE_CONFIRM to the environment name (SMOKE_CONFIRM=staging). It writes permanent
#     observations, so think before pointing it at an environment people use.
#   - Refuses to run if your credentials are for a different account than the configuration's.
#   - Refuses to touch a smoke-test-* source it did not create (checked by its description).
#   - Run one copy at a time per environment; concurrent runs share the two smoke sources.
#   - Secrets never appear on a command line or in output; printed response bodies are redacted.
#
# Requires: a checkout with dependencies installed (make install), because the preflight runs the
# test's own observations through the platform validator against the live schema. That schema
# must accept a virtual-system observation with vm-id and hostname identifiers and the fields
# deviceName, hypervisor, cpuCount (2), memoryGiB (4), environment ("test") and
# pointOfContactEmail (a per-run example.com address), and must reject cpuCount 0 and environment
# "bogus". The field clearance checks need pointOfContactEmail to be confidential, searchable and
# exportable for virtual-system, and read each role's ceiling from the configuration's clearance
# setting. The example schema does all of this. Checked before any write.
#
# What it leaves behind, by design:
#   - Two sources, smoke-test-a and smoke-test-b, left DISABLED. There is no source delete
#     route; each run re-enables them.
#   - A handful of observations under those sources. Observations are immutable evidence
#     (INV-D1) and age out of DynamoDB retention.observationHotDays after receipt, once the
#     archiver has confirmed their S3 copy (ADR-0011).
#   - One processing to-do per accepted observation, when the processing worker is not deployed
#     (nothing consumes them; a few bytes each).
#   - With the worker deployed (processing.enabled): two new assets per run, an open review item
#     for the deliberately ambiguous observation, and the decisions that justify them. They are
#     evidence and projections of synthetic data; a rebuild or a fresh deployment clears them.
#     The run also invokes the re-merge pass once, which merges any asset computed under older
#     rules (ADR-0017 section 7), as its hourly schedule would.
# The run's collector is deleted on success, failure, and Ctrl-C. If cleanup cannot finish, the
# run fails and says what to delete by hand.
#
# People sign-in (ADR-0016): in dev and test the deployment must have adminApi.testSignIn on.
# The run creates one temporary user per role plus one in no group, enrolls each in TOTP MFA,
# signs them in through the test client, checks every administration route for every role, then,
# once the smoke asset is published, field clearance (ADR-0012) for each role: who sees, searches
# and exports the confidential pointOfContactEmail and who gets it masked or refused. It deletes
# the users on exit. Each user is a Cognito monthly active user (Plus plan, about
# $0.02 each), so a run costs about 12 cents. Your credentials need the cognito-idp Admin*
# actions on the people pool. Elsewhere (SMOKE_CONFIRM) the section is skipped and says so.
#
# Web interface: when the deployment has web.hosting on, the run also fetches the hosted page and
# config.json, checks the security headers, that the site bucket refuses direct reads, and that
# the API (CORS) and managed login accept the interface's address. Skipped, and says so, when the
# web stack is not deployed.
#
# The evidence copy (ADR-0020), when evidenceCopy is on: the run waits (up to SMOKE_COPY_SECONDS,
# default 900) for its occurrence archive's replication status to reach COMPLETED, invokes the
# copy checker once and wants it healthy, and wants the evidence-copy-failed alarm not firing.
# Needs lambda:InvokeFunction on the checker. The evidence-copy-stopped alarm is only checked for
# its wiring: it is in ALARM for up to two hours after the copy is first deployed, until the
# checker's first hourly runs.
#
# Alarm notifications (#93): every Muster alarm must send its ALARM and OK changes to
# alarms.topicArn and nowhere else, or, with the setting off, have no action. With it on, the topic
# must be encrypted with a customer managed key. In dev and test only (SMOKE_CONFIRM doesn't
# extend it), the run then forces one read alarm that is in OK into ALARM and checks CloudWatch
# published the change to the topic, so the topic's subscribers get an ALARM message and usually
# an OK one. It proves publication, not delivery: that depends on the subscriptions. Your
# credentials need cloudwatch:SetAlarmState and cloudwatch:DescribeAlarmHistory (they can be
# limited to the read-throttles and read-gateway-refusals alarms), sns:GetTopicAttributes on the
# topic, and kms:DescribeKey on its key. SMOKE_PROBE_SECONDS (default 120) bounds each wait.
#
# The to-do sweep (ADR-0017 section 12): with SMOKE_TODO_SWEEP=1 (make smoke-todo-sweep), in dev
# and test only (SMOKE_CONFIRM doesn't extend it), the run also proves a report the stream never
# delivered is decided by the sweep. It disables the processing worker's stream mapping, outside
# CloudFormation, waits a minute for its pollers to stop (they can go on delivering for a few
# seconds after it reports Disabled), submits one report (one more new asset; a second one, after
# a longer wait, if the stream still took the first), waits until the report is past the
# sweep's 15-minute cutoff, runs the sweep once, checks the decision, the asset and the sweep's
# log, then re-enables the mapping and checks the late stream record changes nothing. About 20
# extra minutes. Cleanup re-enables the mapping on success, failure and Ctrl-C; if it cannot, the
# run fails and prints the aws lambda update-event-source-mapping command to run. Your
# credentials need lambda:UpdateEventSourceMapping, lambda:InvokeFunction on the sweep, and
# logs:FilterLogEvents. SMOKE_MAPPING_SECONDS (default 300) bounds each wait for the mapping.
#
# The decision-archive and projection sweeps (ADR-0017 section 12): with SMOKE_UNFINISHED=1 (make
# smoke-unfinished), in dev and test only (SMOKE_CONFIRM doesn't extend it), the run also proves
# each sweep finishes work the stream left half done. It submits a report for a new asset and
# waits for it to read back, then attaches an inline deny-only policy to both resolver roles (the
# stream consumer's and the to-do sweep's), outside CloudFormation, refusing s3:PutObject under
# decisions/auto/ in the evidence bucket. A second report for the same asset is then decided but
# never copied to S3, so it is never projected either. The run waits until the report is past the
# decision-archive sweep's 5-minute cutoff and runs that sweep, checks the decision is copied and
# marked, and that the asset still shows the old value; then waits until the asset is past the
# projection sweep's 15-minute cutoff, runs it, and checks the sweep merged the asset (its log
# says "merged") and the API shows the new value. Finally it removes the denies and replays the
# report's stream record through the stream consumer, which must handle it without changing
# anything. About 20 extra minutes. Cleanup removes the denies on success, failure and Ctrl-C; if
# it cannot, the run fails and prints the aws iam delete-role-policy command for each role (the
# sweeps keep everything correct meanwhile, with their own roles); the deny also lapses by itself
# an hour after it was attached, even if the run was killed outright. Your credentials need
# iam:PutRolePolicy and iam:DeleteRolePolicy on the two roles, lambda:InvokeFunction on the
# stream consumer and both sweeps, and logs:FilterLogEvents. SMOKE_IAM_SETTLE_SECONDS (default
# 90) is the wait for IAM to apply the deny.
#
# A saturated stream consumer (ADR-0017 section 12): with SMOKE_SATURATION=1 (make
# smoke-saturation), in dev and test only, the run also holds a stream backlog deep enough that
# the processing worker stays at its reserved concurrency for over half an hour, and shows the
# to-do sweep's scheduled runs still completing, advancing their checkpoint and deciding reports.
# It sends tens of thousands of ordinary reports, so run it in a temporary deployment; about 90
# to 120 extra minutes. The details, settings and pass conditions are in
# scripts/smoke-saturation.sh.
#
# Not exercised here (unit-tested in backend/test/ingest.test.ts instead):
#   - 404 "source not registered": unreachable live, because a collector can only be scoped
#     to registered sources and sources cannot be deleted.
#   - 503 "no active schema": would require deactivating the environment's schema.
#   - PUT /v1/schema: every activation is a permanent new schema version. (The role checks send
#     an invalid schema, which an administrator gets 400 for and nothing is activated.)
#   - An expired people token: API Gateway checks expiry; waiting out the 15-minute lifetime
#     is too slow for a smoke test.
#
# Exit codes: 0 all checks passed and cleanup finished, 1 a check or cleanup failed,
# 2 usage, setup, or safety refusal (nothing was changed).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/log-names.sh
source "$ROOT/scripts/log-names.sh" || exit 2
SRC_A=smoke-test-a
SRC_B=smoke-test-b
MARKER="Created by scripts/smoke-dev.sh"
PASS=0
FAIL=0
# Seconds to keep retrying a check that follows a change (reads are eventually consistent).
SETTLE_SECONDS=${SMOKE_SETTLE_SECONDS:-20}
COLLECTOR_PENDING=0 # 1 from just before registration until deletion is confirmed
TMP=""

usage() {
  sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'
}

die() {
  echo "smoke: $*" >&2
  exit 2
}

# check NAME "EXPECTED CODES" ACTUAL [BODY]: record one result; print the body on failure.
check() {
  local name=$1 expected=$2 actual=$3 body=${4:-}
  local code
  for code in $expected; do
    if [[ "$actual" == "$code" ]]; then
      PASS=$((PASS + 1))
      printf 'ok   %-62s %s\n' "$name" "$actual"
      return 0
    fi
  done
  FAIL=$((FAIL + 1))
  printf 'FAIL %-62s got %s, want %s\n' "$name" "$actual" "$expected"
  # The detail may carry text from AWS, such as an alarm's reason: no control characters.
  [[ -n "$body" ]] && printf '     %s\n' "$(printf '%s' "${body:0:600}" | tr -d '\000-\011\013-\037\177')"
  return 1
}

# expect STATUS NAME [DETAIL]: record STATUS, the check's exit status (pass $?), as a pass or
# fail. It is an argument because a $(...) in DETAIL would overwrite $? before the call.
expect() {
  local status=$1 name=$2
  if [[ $status -eq 0 ]]; then check "$name" ok ok; else check "$name" ok failed "${3:-}"; fi
}

# redact: print a response body as one line of JSON with secret-looking values replaced
# (bodies are untrusted and may end up in logs). A body that is not JSON is never printed,
# since it cannot be redacted reliably; only its size is shown.
redact() {
  local raw out
  raw=$(cat)
  if out=$(jq -c 'walk(if type == "object" then with_entries(
             if (.key | test("secret|token|password"; "i")) then .value = "[redacted]" else . end)
           else . end)' <<<"$raw" 2>/dev/null) && [[ -n "$out" ]]; then
    printf '%s\n' "$out" | tr -d '\000-\011\013-\037\177'
  else
    printf '[response body is not JSON (%d bytes); not shown]\n' "${#raw}"
  fi
}

# HTTP helpers. Each writes the response body to $TMP/body and prints the status code.
# Credentials go to curl through a config file on a pipe, never on its command line.
# iam_creds: the AWS credentials curl signs with, as export-credentials JSON. Keys already in the
# environment are used as they are. Otherwise they live in $TMP/iam-creds (mode 600), renewed
# from the AWS CLI's credential chain once they are within 10 minutes of expiring, so a run longer
# than a session keeps working; a file is used because every caller runs in a subshell. Fails,
# printing nothing, when there are none.
iam_creds() {
  local f="${TMP:-}/iam-creds" exp
  if [[ -n "${AWS_ACCESS_KEY_ID:-}" ]]; then
    # Read from jq's environment, so no key is ever on a command line (visible to ps).
    AWS_ACCESS_KEY_ID=$AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY=${AWS_SECRET_ACCESS_KEY:-} \
      AWS_SESSION_TOKEN=${AWS_SESSION_TOKEN:-} jq -cn '{AccessKeyId: env.AWS_ACCESS_KEY_ID,
        SecretAccessKey: env.AWS_SECRET_ACCESS_KEY}
        + (if (env.AWS_SESSION_TOKEN // "") == "" then {} else {SessionToken: env.AWS_SESSION_TOKEN} end)'
    return 0
  fi
  [[ -n "${TMP:-}" ]] || return 1
  if [[ -s "$f" ]]; then
    exp=$(jq -r '.Expiration // empty' "$f" 2>/dev/null)
    if [[ -z "$exp" ]] || (($(date -u -d "$exp" +%s 2>/dev/null || echo 0) - $(date +%s) > 600)); then
      cat "$f"
      return 0
    fi
  fi
  if (umask 077 && aws configure export-credentials --format process > "$f.new" 2>/dev/null) &&
    jq -e '.AccessKeyId and .SecretAccessKey' "$f.new" >/dev/null 2>&1; then
    mv "$f.new" "$f"
  else
    rm -f "$f.new"
    [[ -s "$f" ]] || return 1 # nothing newer: the old copy may still have minutes left
  fi
  cat "$f"
}

# curl_secrets iam | bearer TOKEN: curl config lines for one kind of credential. "iam" is for a
# request curl signs (--aws-sigv4); "bearer" with an empty token prints nothing and fails, so a
# missing token sends no credentials at all, never the AWS keys (which an unsigned request would
# carry as plain Basic authentication).
curl_secrets() {
  local creds
  case "${1:-}" in
    iam)
      creds=$(iam_creds) || return 1
      jq -r '"user = \"\(.AccessKeyId):\(.SecretAccessKey)\"",
        (.SessionToken // empty | "header = \"x-amz-security-token: \(.)\"")' <<<"$creds"
      ;;
    bearer)
      [[ -n "${2:-}" ]] || return 1
      printf 'header = "Authorization: Bearer %s"\n' "$2"
      ;;
    *) return 1 ;;
  esac
}
admin() { # admin METHOD PATH [JSON]: IAM-signed, on the /iam prefix (ADR-0016)
  local args=(-sS --proto =https -o "$TMP/body" -w '%{http_code}' -X "$1" "$API/iam$2"
    --aws-sigv4 "aws:amz:$REGION:execute-api" -H 'Content-Type: application/json')
  [[ $# -ge 3 ]] && args+=(--data "$3")
  curl -K <(curl_secrets iam) "${args[@]}"
}
person() { # person METHOD PATH TOKEN [JSON]: a call with a people-pool token
  local args=(-sS --proto =https -o "$TMP/body" -w '%{http_code}' -X "$1" "$API$2"
    -H 'Content-Type: application/json')
  [[ $# -ge 4 ]] && args+=(--data "$4")
  curl -K <(curl_secrets bearer "$3") "${args[@]}"
}
ingest() { # ingest PATH BODY-FILE [TOKEN]
  local args=(-sS --proto =https -o "$TMP/body" -w '%{http_code}' -X POST "$API$1"
    -H 'Content-Type: application/json' --data-binary "@$2")
  if [[ -n "${3:-}" ]]; then
    curl -K <(curl_secrets bearer "$3") "${args[@]}"
  else
    curl "${args[@]}"
  fi
}
export_csv() { # export_csv QUERY: the CSV export, IAM-signed, compressed; file and headers in $TMP
  curl -K <(curl_secrets iam) -sS --proto =https --compressed -D "$TMP/export.h" -o "$TMP/export.csv" \
    -w '%{http_code}' "$API/iam/v1/assets.csv?$1" --aws-sigv4 "aws:amz:$REGION:execute-api"
}
person_csv() { # person_csv QUERY TOKEN: the CSV export with a people token, as export_csv
  curl -K <(curl_secrets bearer "$2") -sS --proto =https --compressed -D "$TMP/export.h" -o "$TMP/export.csv" \
    -w '%{http_code}' "$API/v1/assets.csv?$1"
}
body() { [[ -f "$TMP/body" ]] && redact < "$TMP/body"; }
error_is() { jq -e --arg p "$1" '(.error // .message // "") | test($p)' "$TMP/body" >/dev/null 2>&1; }
token_request() { # token_request CLIENT-ID CLIENT-SECRET: body to $TMP/token, status code to stdout
  curl -sS --proto =https -o "$TMP/token" -w '%{http_code}' -K <(printf 'user = "%s:%s"\n' "$1" "$2") \
    -d "grant_type=client_credentials&scope=$SCOPE" "$TOKEN_URL" 2>/dev/null || echo "transport-error"
}
token_for() { # token_for CLIENT-ID CLIENT-SECRET: print an access token, or nothing
  [[ "$(token_request "$1" "$2")" == 200 ]] && jq -r '.access_token // empty' "$TMP/token" 2>/dev/null
  rm -f "$TMP/token"
}
# token_refused: prints "refused" only when Cognito rejects the credentials with an OAuth error
# (HTTP 400, invalid_client or invalid_grant; Cognito answers invalid_grant for an app client
# that was just deleted), so a network error or service failure can never pass for a revocation.
token_refused() {
  local code
  code=$(token_request "$CLIENT_ID" "$CLIENT_SECRET")
  if [[ "$code" == 400 ]] && jq -e '.error == "invalid_client" or .error == "invalid_grant"' "$TMP/token" >/dev/null 2>&1; then
    code=refused
  elif [[ "$code" == 200 ]]; then
    code=token-issued
  fi
  rm -f "$TMP/token"
  echo "$code"
}

# settle NAME "EXPECTED" [PATTERN] -- COMMAND...: retry COMMAND (which prints a status code)
# until it returns an expected code and, if PATTERN is given, the error matches it; then
# record one result. Used after a change, because reads are eventually consistent.
settle() {
  local name=$1 expected=$2 pattern=${3:-} code="" deadline=$((SECONDS + SETTLE_SECONDS))
  shift 3
  [[ "${1:-}" == -- ]] && shift
  while :; do
    code=$("$@")
    if [[ " $expected " == *" $code "* ]] && { [[ -z "$pattern" ]] || error_is "$pattern"; }; then
      break
    fi
    ((SECONDS >= deadline)) && break
    sleep 2
  done
  if [[ -n "$pattern" && " $expected " == *" $code "* ]] && ! error_is "$pattern"; then
    check "$name" "$expected (error ~ $pattern)" "$code (other reason)" "$(body)"
    return
  fi
  check "$name" "$expected" "$code" "$(body)"
}

# cleanup: delete this run's collector if it may exist, and disable the smoke sources.
# Returns non-zero, with instructions, if anything could not be cleaned up.
cleanup() {
  local ok=0 code="" try user
  restore_stream || ok=1
  allow_copies || ok=1
  for user in "${PEOPLE_USERS[@]}"; do
    for try in 1 2 3; do
      code=$(delete_person "$user")
      [[ "$code" == deleted || "$code" == absent ]] && break
      sleep 2
    done
    if [[ "$code" != deleted && "$code" != absent ]]; then
      echo "smoke: CLEANUP FAILED: test user $user may still exist in the people pool. Delete it: aws cognito-idp admin-delete-user --user-pool-id $PEOPLE_POOL --username $user" >&2
      ok=1
    fi
  done
  PEOPLE_USERS=()
  if [[ $COLLECTOR_PENDING -eq 1 ]]; then
    for try in 1 2 3; do
      code=$(admin DELETE "/v1/collectors/$COLLECTOR")
      [[ "$code" == 204 || "$code" == 404 ]] && break
      sleep 2
    done
    if [[ "$code" == 204 || "$code" == 404 ]]; then
      COLLECTOR_PENDING=0
    else
      echo "smoke: CLEANUP FAILED: collector $COLLECTOR may still exist (HTTP $code). Delete it: DELETE /v1/collectors/$COLLECTOR" >&2
      ok=1
    fi
  fi
  if [[ "${SOURCES_TOUCHED:-0}" -eq 1 ]]; then
    local src
    for src in "$SRC_A" "$SRC_B"; do
      for try in 1 2 3; do
        code=$(admin PUT "/v1/sources/$src" "$(source_json "$src" false)")
        [[ "$code" == 200 || "$code" == 201 ]] && break
        sleep 2
      done
      if [[ "$code" != 200 && "$code" != 201 ]]; then
        echo "smoke: CLEANUP FAILED: source $src may still be enabled (HTTP $code). Disable it: PUT /v1/sources/$src with enabled false" >&2
        ok=1
      fi
    done
  fi
  return $ok
}

on_exit() {
  local rc=$?
  # A second Ctrl-C must not cut cleanup short: putting the stream mapping back can take minutes.
  trap '' INT TERM HUP
  trap - EXIT
  if ! cleanup; then
    [[ $rc -eq 0 ]] && rc=1
  fi
  [[ -n "$TMP" ]] && rm -rf "$TMP"
  exit $rc
}

source_json() { # source_json ID ENABLED
  jq -cn --arg id "$1" --arg marker "$MARKER" --argjson enabled "$2" '{
    displayName: ("Smoke test source " + $id), description: $marker,
    enabled: $enabled, defaultObservationMode: "snapshot", allowedAssetTypes: ["virtual-system"],
    allowedFields: ["deviceName", "hypervisor", "cpuCount", "memoryGiB", "environment",
                    "pointOfContactEmail"]}'
}

observation() { # observation SOURCE OBSERVATION-ID [jq-edit]
  jq -cn --arg s "$1" --arg o "$2" --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg e "$SMOKE_EMAIL" '{
    sourceId: $s, observationId: $o, observedAt: $t, assetType: "virtual-system",
    identifiers: { "vm-id": "vm-smoke-0001", hostname: "smoke-vm01.example.com" },
    attributes: { deviceName: "smoke-vm01", hypervisor: "example-hv", cpuCount: 2,
                  memoryGiB: 4, environment: "test", pointOfContactEmail: $e }}' | jq -c "${3:-.}"
}

# per_item_batch SOURCE ID-PREFIX: a batch of three. A valid observation; one observed an hour
# from now (the API allows 5 minutes ahead of when it receives the request); and one whose
# memoryGiB is 2^53, which DynamoDB cannot keep exactly. Only the first may be stored.
per_item_batch() {
  jq -cs . <(observation "$1" "$2-ok") \
    <(observation "$1" "$2-ahead" '.observedAt = (now + 3600 | floor | todate)') \
    <(observation "$1" "$2-inexact" '.attributes.memoryGiB = 9007199254740992')
}

# per_item_verdict BODY-FILE: "ok" when the batch's response refused each of the last two on its
# own, naming the rule that refused it, and accepted the first; otherwise what went wrong.
per_item_verdict() {
  jq -r 'def one(p; m): (.problems // []) | length == 1 and .[0].path == p and (.[0].message | test(m));
    if .accepted != 1 or .rejected != 2 then "accepted \(.accepted), rejected \(.rejected)"
    elif .results[0].status != "accepted" then "the valid observation was not accepted"
    elif (.results[1] | .status != "rejected" or (one("observedAt"; "5 minutes after") | not))
    then "the observation from the future was not refused for its time"
    elif (.results[2] | .status != "rejected" or (one("attributes.memoryGiB"; "cannot be stored exactly") | not))
    then "the inexact number was not refused as one"
    else "ok" end' "$1" 2>/dev/null || echo "not a batch response"
}

# tamper JWT: same structure, one signature character changed, so the token is well formed
# and fresh but its signature cannot verify.
tamper() {
  local jwt=$1 i c
  i=$((${#jwt} - 12))
  c=${jwt:i:1}
  [[ "$c" == A ]] && c=B || c=A
  printf '%s' "${jwt:0:i}$c${jwt:i+1}"
}

listed() { # prints 200 when the list includes $COLLECTOR, "missing" when a well-formed list does not
  local code
  code=$(admin GET /v1/collectors)
  if [[ "$code" == 200 ]]; then
    if ! jq -e '.collectors | type == "array" and all(type == "object" and (.collectorId | type == "string"))' \
      "$TMP/body" >/dev/null 2>&1; then
      code=malformed-list
    elif ! jq -e --arg c "$COLLECTOR" '.collectors | any(.collectorId == $c)' "$TMP/body" >/dev/null 2>&1; then
      code=missing
    fi
  fi
  echo "$code"
}
absent() { local code; code=$(listed); [[ "$code" == missing ]] && echo gone || echo "$code"; }

# next_obs SOURCE: submit a new observation (unique id per call; settle runs it in a subshell,
# so no counter would survive). Prints the status code, or "202-not-accepted" if a 202 was not
# a fresh acceptance, so a duplicate can never pass for an accepted observation.
next_obs() {
  local code
  observation "$1" "smoke-$RUN-$(date +%s%N)" > "$TMP/next.json"
  code=$(ingest /v1/observations "$TMP/next.json" "$TOKEN")
  [[ "$code" == 202 ]] && ! jq -e '.accepted == 1' "$TMP/body" >/dev/null 2>&1 && code=202-not-accepted
  echo "$code"
}

# ingest_latency N: the median time, in seconds, of N resubmissions of $TMP/obs.json, as this
# machine sees it; or why it could not be measured. Each is a duplicate, so no new occurrence or
# processing work is made, but each request is still stored: its raw evidence object and its
# batch receipt are written as for any other. Every request reads the collector, its sources and
# the schema pointer strongly, and has its token checked, so this is what a collector waits.
ingest_latency() {
  local i out times=()
  for ((i = 0; i < $1; i++)); do
    out=$(curl -K <(curl_secrets bearer "$TOKEN") -sS --proto =https -o /dev/null \
      -w '%{http_code} %{time_total}' -X POST "$API/v1/observations" \
      -H 'Content-Type: application/json' --data-binary "@$TMP/obs.json") || { echo transport-error; return; }
    [[ "${out%% *}" == 202 ]] || { echo "status ${out%% *}"; return; }
    times+=("${out#* }")
  done
  printf '%s\n' "${times[@]}" | sort -n |
    awk '{ t[NR] = $1 } END { if (NR % 2) print t[(NR + 1) / 2]; else printf "%.6f\n", (t[NR / 2] + t[NR / 2 + 1]) / 2 }'
}

# ---- Processing helpers (ADR-0017).
ABSENT_ASSET=01ZZZZZZZZZZZZZZZZZZZZZZZZ
# A well-formed review item id that cannot exist (before any schema), colons encoded as a browser
# sends them: the read role's review-item read answers 404, not a refusal.
ABSENT_REVIEW="2000-01-01T00%3A00%3A00.000Z~R$(printf '0%.0s' {1..32})"
review_listed() { # review_listed ITEM-ID: 200 when the queue's first page opens with that item
  local code
  code=$(admin GET /v1/review)
  [[ "$code" == 200 ]] && ! jq -e --arg i "$1" '.items[0].itemId == $i' "$TMP/body" >/dev/null 2>&1 &&
    code=200-not-first
  echo "$code"
}
instance_of() { # instance_of SOURCE OBSERVATION-ID: the stored occurrence's instance
  aws dynamodb get-item --region "$REGION" --table-name "$OBS_TABLE" --consistent-read \
    --key "{\"pk\":{\"S\":\"SRC#$1\"},\"sk\":{\"S\":\"OBS#$2\"}}" --projection-expression 'instance' \
    --output json 2>/dev/null | jq -r '.Item.instance.S // empty'
}
decision_of() { # decision_of SOURCE OBSERVATION-ID INSTANCE: wait for the worker's decision, print it
  local deadline=$((SECONDS + ${SMOKE_PROCESS_SECONDS:-90})) d
  while :; do
    d=$(aws dynamodb get-item --region "$REGION" --table-name "$OBS_TABLE" --consistent-read \
      --key "{\"pk\":{\"S\":\"DECAUTO#$1#$2\"},\"sk\":{\"S\":\"$3\"}}" --output json 2>/dev/null |
      jq -c '.Item.decision.M // empty')
    [[ -n "$d" ]] && { jq -c 'with_entries(.value |= (.S // .N // .BOOL // .))' <<<"$d"; return 0; }
    ((SECONDS >= deadline)) && return 1
    sleep 2
  done
}
index_entry() { # index_entry PK SK: "found" when the field-index entry exists, for the asset it names
  aws dynamodb get-item --region "$REGION" --table-name "$INVENTORY_TABLE" --consistent-read \
    --key "$(jq -cn --arg p "$1" --arg s "$2" '{pk: {S: $p}, sk: {S: $s}}')" --output json 2>/dev/null |
    jq -e --arg a "$ASSET_A" '.Item.assetId.S == $a' >/dev/null && echo found || echo missing
}
remerge_run() { # remerge_run: one run of the re-merge pass, waiting out a scheduled one; prints its report
  local deadline=$((SECONDS + 900))
  while :; do
    if aws lambda invoke --region "$REGION" --function-name "$REMERGE" --cli-read-timeout 960 \
      --cli-binary-format raw-in-base64-out --payload '{"kind":"smoke"}' --output json \
      "$TMP/remerge.json" >"$TMP/remerge.meta" 2>"$TMP/remerge.err"; then
      jq -e '.FunctionError | not' "$TMP/remerge.meta" >/dev/null || return 1
      cat "$TMP/remerge.json"
      return 0
    fi
    grep -q TooManyRequestsException "$TMP/remerge.err" && ((SECONDS < deadline)) || return 1
    sleep 15
  done
}
index_status() { # index_status: the byHead index's status, ACTIVE once built
  aws dynamodb describe-table --region "$REGION" --table-name "$INVENTORY_TABLE" \
    --query "Table.GlobalSecondaryIndexes[?IndexName=='byHead'].IndexStatus | [0]" --output text 2>/dev/null ||
    echo unknown
}
head_indexed() { # head_indexed ASSET-ID: "found" when the asset's head is in the byHead index
  local shard
  shard=$(printf 'H%02d' $((16#$(printf '"%s"' "$1" | sha256sum | cut -c1-2) % 16)))
  aws dynamodb query --region "$REGION" --table-name "$INVENTORY_TABLE" --index-name byHead \
    --key-condition-expression 'headShard = :s AND assetId = :a' \
    --expression-attribute-values "$(jq -cn --arg s "$shard" --arg a "$1" '{":s": {S: $s}, ":a": {S: $a}}')" \
    --output json 2>/dev/null | jq -e '.Count == 1' >/dev/null && echo found || echo missing
}
asset_where() { # asset_where ASSET-ID JQ-TEST: wait until the asset read satisfies the test; prints the code
  local deadline=$((SECONDS + ${SMOKE_PROCESS_SECONDS:-90})) code
  while :; do
    code=$(admin GET "/v1/assets/$1")
    [[ "$code" == 200 ]] && jq -e "$2" "$TMP/body" >/dev/null 2>&1 && { echo ok; return 0; }
    ((SECONDS >= deadline)) && { echo "$code"; return 1; }
    sleep 2
  done
}
changes_where() { # changes_where ASSET-ID JQ-TEST: wait until the asset's history satisfies the test
  local deadline=$((SECONDS + ${SMOKE_PROCESS_SECONDS:-90})) code
  while :; do
    code=$(admin GET "/v1/assets/$1/changes")
    [[ "$code" == 200 ]] && jq -e "$2" "$TMP/body" >/dev/null 2>&1 && { echo ok; return 0; }
    ((SECONDS >= deadline)) && { echo "$code"; return 1; }
    sleep 2
  done
}
submit() { # submit OBSERVATION-ID [jq-edit]: one observation for SRC_A; prints its instance
  observation "$SRC_A" "$1" "${2:-.}" > "$TMP/p.json"
  [[ "$(ingest /v1/observations "$TMP/p.json" "$TOKEN")" == 202 ]] || return 1
  instance_of "$SRC_A" "$1"
}

# ---- The to-do sweep's live test (ADR-0017 section 12; make smoke-todo-sweep). It stalls the
# stream consumer by disabling its event source mapping, outside CloudFormation, so the mapping
# must always be put back: cleanup re-enables a mapping this run disabled, on success, failure
# and Ctrl-C, and says how to do it by hand if it cannot.
MAPPING_UUID="" # set just before this run disables the mapping; cleared once it is enabled again
mapping_state() { # mapping_state UUID: Enabled, Disabled, Enabling, Disabling, ..., or unknown
  aws lambda get-event-source-mapping --region "$REGION" --uuid "$1" --query State --output text 2>/dev/null ||
    echo unknown
}
wait_mapping() { # wait_mapping UUID STATE: 0 once it reports STATE; 1 after SMOKE_MAPPING_SECONDS (300)
  local deadline=$((SECONDS + ${SMOKE_MAPPING_SECONDS:-300}))
  until [[ "$(mapping_state "$1")" == "$2" ]]; do
    ((SECONDS >= deadline)) && return 1
    sleep 5
  done
}
stall_stream() { # stall_stream UUID: disable the stream consumer's mapping; 0 once it is Disabled
  MAPPING_UUID=$1 # registered before the change, so cleanup puts it back from here on
  aws lambda update-event-source-mapping --region "$REGION" --uuid "$1" --no-enabled --output json \
    >/dev/null 2>"$TMP/esm.err" || return 1
  wait_mapping "$1" Disabled
}
restore_stream() { # restore_stream: re-enable a mapping this run disabled; 1, with the command, if it cannot
  [[ -z "$MAPPING_UUID" ]] && return 0
  local try
  for try in 1 2 3; do
    if aws lambda update-event-source-mapping --region "$REGION" --uuid "$MAPPING_UUID" --enabled --output json \
      >/dev/null 2>&1 && wait_mapping "$MAPPING_UUID" Enabled; then
      MAPPING_UUID=""
      return 0
    fi
    sleep 5
  done
  echo "smoke: CLEANUP FAILED: the processing worker's stream mapping may still be disabled, so new reports wait for the to-do sweep. Enable it: aws lambda update-event-source-mapping --region $REGION --uuid $MAPPING_UUID --enabled" >&2
  return 1
}
handled_in() { # handled_in TRIGGER OBSERVATION-ID OUTCOME < filter-log-events JSON: found or missing
  jq -e --arg t "$1" --arg o "$2" --arg out "$3" '[.events[]?.message | fromjson? | objects
    | select(.message == "to-do handled" and .trigger == $t and .observationId == $o and .outcome == $out)]
    | length > 0' >/dev/null 2>&1 && echo found || echo missing
}
handled() { # handled LOG-GROUP TRIGGER OBSERVATION-ID OUTCOME SINCE-MS: whether a function logged it
  # JSON output: the CLI merges every page (text output with --query would print None per page).
  aws logs filter-log-events --region "$REGION" --log-group-name "$1" --start-time "$5" \
    --filter-pattern "\"to-do handled\" \"$3\"" --output json 2>/dev/null | handled_in "$2" "$3" "$4"
}
sweep_run() { # sweep_run FUNCTION: one to-do sweep run, waiting out a scheduled one; prints its report
  local deadline=$((SECONDS + 900))
  while :; do
    if aws lambda invoke --region "$REGION" --function-name "$1" --cli-read-timeout 960 \
      --cli-binary-format raw-in-base64-out --payload '{"kind":"smoke"}' --output json \
      "$TMP/sweep.json" >"$TMP/sweep.meta" 2>"$TMP/sweep.err"; then
      jq -e '.FunctionError | not' "$TMP/sweep.meta" >/dev/null || return 1
      cat "$TMP/sweep.json"
      return 0
    fi
    # Reserved concurrency 1: a scheduled run holds the slot until it ends.
    grep -q TooManyRequestsException "$TMP/sweep.err" && ((SECONDS < deadline)) || return 1
    sleep 15
  done
}
todo_state() { # todo_state SOURCE OBSERVATION-ID INSTANCE: the to-do's receivedAt, "absent", or "error"
  local r
  # A missing item is a successful read with no output; a failed read is never taken for one.
  r=$(aws dynamodb get-item --region "$REGION" --table-name "$OBS_TABLE" --consistent-read \
    --key "$(jq -cn --arg p "TODO#$1#$2" --arg s "$3" '{pk: {S: $p}, sk: {S: $s}}')" --output json 2>/dev/null) ||
    { echo error; return 0; }
  [[ -z "$r" ]] && { echo absent; return 0; }
  jq -er 'if has("Item") then .Item.receivedAt.S else "absent" end' <<<"$r" 2>/dev/null || echo error
}
sweep_last_run() { # sweep_last_run: the latest lastRunAt in the to-do sweep's checkpoints
  aws dynamodb query --region "$REGION" --table-name "$CONTROL_TABLE" --consistent-read \
    --key-condition-expression 'pk = :p' --expression-attribute-values '{":p":{"S":"SWEEP#process-todo"}}' \
    --output json 2>/dev/null | jq -r '[.Items[].checkpoint.M.lastRunAt.S // empty] | max // empty'
}
# todo_sweep_unavailable: asked for by name (make smoke-todo-sweep) where there is no processing
# stack, the to-do sweep test is a failure, not a quiet pass.
todo_sweep_unavailable() {
  [[ "${SMOKE_TODO_SWEEP:-}" == 1 ]] || return 0
  check "the to-do sweep test (SMOKE_TODO_SWEEP=1) has a processing stack to test" deployed "not deployed"
}
# todo_sweep_check: stall the stream, submit one report, and show the sweep deciding it once it is
# past the sweep's 15-minute cutoff; then let the stream deliver the old record and show that it
# changes nothing. About 20 minutes.
todo_sweep_check() {
  local sweep paused mappings uuid state oid i received since due now r d decided d2 last code i_asset
  local settle attempt stalled reenabled
  echo "--- the to-do sweep decides a report the stream never delivered (ADR-0017 section 12)"
  if ! probe_allowed "$ENVIRONMENT"; then
    echo "SKIPPED: the to-do sweep test stalls the stream, so it runs only in dev or test"
    return 0
  fi
  sweep=$(output processing TodoSweepFunctionName 2>/dev/null || true)
  paused=$(output processing Paused 2>/dev/null || true)
  mappings=$(aws lambda list-event-source-mappings --region "$REGION" --function-name "$PROCESSING" \
    --query 'EventSourceMappings[].[UUID, State]' --output text 2>/dev/null) || mappings=""
  read -r uuid state <<<"$mappings"
  if [[ -z "$sweep" || "$sweep" == None || "$paused" != false || $(grep -c . <<<"$mappings") -ne 1 || "$state" != Enabled ]]; then
    check "the to-do sweep is deployed, the pipeline is not paused, and the worker's one mapping is enabled" \
      "sweep, paused false, one Enabled mapping" \
      "sweep ${sweep:-none}, paused ${paused:-unknown}, mappings [$(tr '\t' ' ' <<<"$mappings" | paste -sd ';' -)]"
    return 0
  fi
  since=$(($(date +%s) * 1000 - 60000))
  # On screen before anything can go wrong, so it is there even if this run is killed outright.
  echo "     (stalling the stream; if this run is killed, re-enable it: aws lambda update-event-source-mapping --region $REGION --uuid $uuid --enabled)"
  stall_stream "$uuid"
  expect $? "the stream consumer's mapping is disabled" "$(mapping_state "$uuid") $(head -c 300 "$TMP/esm.err" 2>/dev/null)"
  [[ "$(mapping_state "$uuid")" == Disabled ]] || { restore_stream; return 0; }

  # Lambda's pollers can go on delivering for a while after the mapping reports Disabled (in dev on
  # 2026-10-31 a report sent 2 seconds after it was handled 1 second later), and AWS does not say
  # for how long. So the run waits before submitting, checks a minute later that the stream did not
  # take it, and tries once more with a longer wait if it did.
  stalled=0
  for attempt in 1 2; do
    settle=$((attempt == 1 ? ${SMOKE_STALL_SETTLE_SECONDS:-60} : 3 * ${SMOKE_STALL_SETTLE_SECONDS:-60}))
    echo "     waiting ${settle}s for the stream's pollers to stop"
    sleep "$settle"
    oid="smoke-$RUN-todo-$attempt"
    i=$(submit "$oid" ".identifiers[\"vm-id\"] = \"vm-smoke-$RUN-todo-$attempt\" | .attributes.deviceName = \"smoke-todo\"") || i=""
    received=$([[ -n "$i" ]] && todo_state "$SRC_A" "$oid" "$i")
    [[ "$received" =~ ^[0-9]{4}- ]]
    expect $? "a report is accepted while the stream is stalled, with its to-do" "instance ${i:-none}"
    [[ "$received" =~ ^[0-9]{4}- ]] || { restore_stream; return 0; }
    sleep 60
    d=$(SMOKE_PROCESS_SECONDS=0 decision_of "$SRC_A" "$oid" "$i") || d=""
    if [[ -z "$d" && "$(todo_state "$SRC_A" "$oid" "$i")" == "$received" ]] &&
      [[ "$(handled "$(log_group processworker)" stream "$oid" done "$since")" == missing ]]; then
      stalled=1
      break
    fi
    echo "     the stream still took report $attempt ${settle}s after its mapping reported Disabled${d:+ (decided)}"
  done
  ((stalled == 1))
  expect $? "a minute later the stream has not decided it: no decision, the to-do is there" \
    "the stream kept delivering after its mapping reported Disabled; ${d:0:200}"
  ((stalled == 1)) || { restore_stream; return 0; }

  due=$(($(date -u -d "$received" +%s) + 930))
  now=$(date -u +%s)
  if ((due > now)); then
    echo "     waiting $(((due - now + 59) / 60)) minutes for the report to pass the sweep's 15-minute cutoff"
    sleep $((due - now))
  fi
  r=$(sweep_run "$sweep") || r=""
  [[ -n "$r" ]] && echo "     to-do sweep: $(jq -c '{completed, attempted, outcomes, walkFailures}' <<<"$r" 2>/dev/null)"
  jq -e '.completed == true and .walkFailures == 0' <<<"${r:-null}" >/dev/null 2>&1
  expect $? "a to-do sweep run completes" "${r:0:300}$(head -c 300 "$TMP/sweep.err" 2>/dev/null)"
  d=$(SMOKE_PROCESS_SECONDS=120 decision_of "$SRC_A" "$oid" "$i") || d=""
  jq -e '.kind == "assigned" and .created == true' <<<"${d:-null}" >/dev/null 2>&1
  expect $? "the sweep decided it: a new asset" "${d:0:300}"
  decided=$(jq -r '.decidedAt // empty' <<<"${d:-null}" 2>/dev/null)
  [[ "$(todo_state "$SRC_A" "$oid" "$i")" == absent ]]
  expect $? "its to-do is gone"
  settle "the sweep's log has it, done" found "" -- handled "$(log_group todosweep)" sweep "$oid" done "$since"
  i_asset=$(jq -r '.assetId // empty' <<<"${d:-null}" 2>/dev/null)
  check "the asset reads back with the report's values" ok \
    "$(asset_where "${i_asset:-none}" '.asset.attributes.deviceName.value == "smoke-todo"')" "$(body)"
  last=$(sweep_last_run)
  [[ -n "$last" && "$last" > "$received" ]]
  expect $? "the sweep's checkpoint was written after the report arrived" "lastRunAt ${last:-none}, received $received"

  # The stream catches up: it delivers the old record, which finds the decision and changes nothing.
  # Only a line written after the mapping is enabled again counts as that late delivery.
  reenabled=$(($(date +%s) * 1000))
  restore_stream
  expect $? "the stream consumer's mapping is enabled again" "$(mapping_state "$uuid")"
  code=missing
  for _ in $(seq 1 30); do
    code=$(handled "$(log_group processworker)" stream "$oid" done "$reenabled")
    [[ "$code" == found ]] && break
    sleep 10
  done
  check "the stream delivered the old record late, and it was handled" found "$code"
  d2=$(SMOKE_PROCESS_SECONDS=0 decision_of "$SRC_A" "$oid" "$i") || d2=""
  [[ -n "$decided" && "$(jq -r '.decidedAt // empty' <<<"${d2:-null}" 2>/dev/null)" == "$decided" &&
    "$(todo_state "$SRC_A" "$oid" "$i")" == absent ]]
  expect $? "the late record changed nothing: same decision, no to-do" "${d2:0:200}"
}

# ---- The decision-archive and projection sweeps' live test (ADR-0017 section 12; make
# smoke-unfinished). It denies the two resolver roles their decision copies to S3, outside
# CloudFormation, so the denies must always come off: cleanup removes each one this run attached,
# on success, failure and Ctrl-C, and says how to do it by hand if it cannot.
DENY_POLICY=muster-smoke-deny-decision-copies
DENIED_ROLES=() # each role is registered just before its deny is attached; removed ones leave
# deny_document PARTITION BUCKET UNTIL: refuse only decision copies, and nothing else, until the
# UTC time UNTIL. Cleanup removes it; the expiry turns it off even if this run is killed outright.
deny_document() {
  jq -cn --arg r "arn:$1:s3:::$2/decisions/auto/*" --arg until "$3" \
    '{Version: "2012-10-17", Statement: [{Sid: "SmokeDenyDecisionCopies", Effect: "Deny", Action: "s3:PutObject",
      Resource: $r, Condition: {DateLessThan: {"aws:CurrentTime": $until}}}]}'
}
deny_copies() { # deny_copies ROLE DOCUMENT: attach the deny; registered first, so cleanup removes it
  DENIED_ROLES+=("$1")
  aws iam put-role-policy --role-name "$1" --policy-name "$DENY_POLICY" --policy-document "$2" \
    >/dev/null 2>"$TMP/iam.err"
}
allow_copies() { # allow_copies: remove every deny this run attached; 1, with the commands, if it cannot
  local role try left=()
  for role in "${DENIED_ROLES[@]}"; do
    for try in 1 2 3; do
      aws iam delete-role-policy --role-name "$role" --policy-name "$DENY_POLICY" >/dev/null 2>"$TMP/iam.err" &&
        continue 2
      grep -q NoSuchEntity "$TMP/iam.err" 2>/dev/null && continue 2 # never attached, or already gone
      sleep 5
    done
    left+=("$role")
  done
  DENIED_ROLES=("${left[@]}")
  ((${#left[@]} == 0)) && return 0
  for role in "${left[@]}"; do
    echo "smoke: CLEANUP FAILED: role $role may still be denied its decision copies to S3 (the decision-archive sweep copies them meanwhile). Remove the deny: aws iam delete-role-policy --role-name $role --policy-name $DENY_POLICY" >&2
  done
  return 1
}
logged_in() { # logged_in MESSAGE FIELD VALUE KEY WANT < filter-log-events JSON: found or missing
  jq -e --arg m "$1" --arg f "$2" --arg v "$3" --arg k "$4" --arg w "$5" '[.events[]?.message | fromjson? | objects
    | select(.message == $m and .[$f] == $v and .[$k] == $w)] | length > 0' >/dev/null 2>&1 && echo found || echo missing
}
logged() { # logged LOG-GROUP MESSAGE FIELD VALUE KEY WANT SINCE-MS: whether a function logged it
  aws logs filter-log-events --region "$REGION" --log-group-name "$1" --start-time "$7" \
    --filter-pattern "\"$2\" \"$4\"" --output json 2>/dev/null | logged_in "$2" "$3" "$4" "$5" "$6"
}
plain_item() { # plain_item < get-item JSON: the item as plain JSON, "absent" or "error"
  jq -c 'def plain: if type != "object" then .
      elif has("S") then .S elif has("N") then (.N | tonumber) elif has("BOOL") then .BOOL
      elif has("NULL") then null elif has("M") then (.M | map_values(plain)) elif has("L") then (.L | map(plain))
      elif has("SS") then .SS elif has("NS") then (.NS | map(tonumber)) else . end;
    if has("Item") then .Item | map_values(plain) else "absent" end' 2>/dev/null || echo error
}
get_plain() { # get_plain TABLE PK SK: the item as plain JSON, "absent" or "error"
  local r
  r=$(aws dynamodb get-item --region "$REGION" --table-name "$1" --consistent-read \
    --key "$(jq -cn --arg p "$2" --arg s "$3" '{pk: {S: $p}, sk: {S: $s}}')" --output json 2>/dev/null) ||
    { echo error; return 0; }
  [[ -z "$r" ]] && { echo absent; return 0; }
  plain_item <<<"$r"
}
replay_record() { # replay_record TODO-PK TODO-SK: one stream INSERT of a to-do, as the stream delivers it
  jq -cn --arg p "$1" --arg s "$2" \
    '{Records: [{eventName: "INSERT", eventSource: "aws:dynamodb", dynamodb: {Keys: {pk: {S: $p}, sk: {S: $s}}, SequenceNumber: "smoke-replay"}}]}'
}
# unfinished_unavailable: asked for by name (make smoke-unfinished) where there is no processing
# stack, the test is a failure, not a quiet pass.
unfinished_unavailable() {
  [[ "${SMOKE_UNFINISHED:-}" == 1 ]] || return 0
  check "the unfinished-work test (SMOKE_UNFINISHED=1) has a processing stack to test" deployed "not deployed"
}
# unfinished_check: a decision committed but never copied, and so never projected; each sweep
# finishes its half; a late stream record changes nothing. About 20 minutes.
unfinished_check() {
  local archive projection paused worker_role todo_role partition doc vm oid1 oid2 i1 i2 d1 asset h0 h r
  local received pending_at due now item obj since replayed meta code archived_at merge_gen _
  echo "--- the decision-archive and projection sweeps finish what the stream left (ADR-0017 section 12)"
  if ! probe_allowed "$ENVIRONMENT"; then
    echo "SKIPPED: the unfinished-work test changes the resolver roles, so it runs only in dev or test"
    return 0
  fi
  archive=$(output processing DecisionArchiveFunctionName 2>/dev/null || true)
  projection=$(output processing ProjectionSweepFunctionName 2>/dev/null || true)
  worker_role=$(output processing WorkerRoleName 2>/dev/null || true)
  todo_role=$(output processing TodoSweepRoleName 2>/dev/null || true)
  paused=$(output processing Paused 2>/dev/null || true)
  if [[ -z "$archive" || "$archive" == None || -z "$projection" || "$projection" == None ||
    -z "$worker_role" || "$worker_role" == None || -z "$todo_role" || "$todo_role" == None || "$paused" != false ]]; then
    check "both sweeps and both resolver roles are deployed, and the pipeline is not paused" \
      "deployed, paused false" \
      "decision archive ${archive:-none}, projection ${projection:-none}, roles ${worker_role:-none} ${todo_role:-none}, paused ${paused:-unknown}"
    return 0
  fi
  since=$(($(date +%s) * 1000 - 60000))
  vm="vm-smoke-$RUN-unfinished"

  # A new asset, merged the normal way. The re-merge pass never touches an asset already merged
  # under the active rules, so only the projection sweep can merge the second report below.
  oid1="smoke-$RUN-unfinished-1"
  i1=$(submit "$oid1" ".identifiers[\"vm-id\"] = \"$vm\" | .attributes.deviceName = \"smoke-unfinished-1\"") || i1=""
  d1=$([[ -n "$i1" ]] && SMOKE_PROCESS_SECONDS=120 decision_of "$SRC_A" "$oid1" "$i1") || d1=""
  asset=$(jq -r 'select(.kind == "assigned") | .assetId' <<<"${d1:-null}" 2>/dev/null)
  check "a first report makes a new asset, which reads back" ok \
    "$(asset_where "${asset:-none}" '.asset.attributes.deviceName.value == "smoke-unfinished-1"')" "$(body)"
  h0=$(get_plain "$INVENTORY_TABLE" "ASSET#${asset:-none}" HEAD)
  jq -e 'type == "object" and (has("projectPendingAt") | not)' <<<"$h0" >/dev/null 2>&1
  expect $? "its head is merged, with nothing pending" "${h0:0:200}"
  [[ -n "$asset" ]] && jq -e 'type == "object"' <<<"$h0" >/dev/null 2>&1 || return 0

  partition=$(aws sts get-caller-identity --region "$REGION" --query Arn --output text 2>/dev/null | cut -d: -f2)
  # The test needs about 20 minutes; an hour leaves room, and bounds a deny cleanup never removed.
  doc=$(deny_document "${partition:-unknown}" "$BUCKET" "$(date -u -d '+60 minutes' +%Y-%m-%dT%H:%M:%SZ)")
  # On screen before anything can go wrong, so it is there even if this run is killed outright.
  echo "     (denying decision copies; if this run is killed, remove the denies: aws iam delete-role-policy --role-name $worker_role --policy-name $DENY_POLICY; and the same with --role-name $todo_role)"
  deny_copies "$worker_role" "$doc" && deny_copies "$todo_role" "$doc"
  expect $? "both resolver roles are denied their decision copies to S3" "$(head -c 300 "$TMP/iam.err" 2>/dev/null)"
  ((${#DENIED_ROLES[@]} == 2)) && [[ -n "$partition" ]] || { allow_copies; return 0; }
  echo "     waiting ${SMOKE_IAM_SETTLE_SECONDS:-90}s for IAM to apply the deny"
  sleep "${SMOKE_IAM_SETTLE_SECONDS:-90}"

  # The second report is decided, but its copy is refused, so the stream never projects it.
  oid2="smoke-$RUN-unfinished-2"
  i2=$(submit "$oid2" ".identifiers[\"vm-id\"] = \"$vm\" | .attributes.deviceName = \"smoke-unfinished-2\"") || i2=""
  r=$([[ -n "$i2" ]] && SMOKE_PROCESS_SECONDS=120 decision_of "$SRC_A" "$oid2" "$i2") || r=""
  jq -e --arg a "$asset" '.kind == "assigned" and .assetId == $a' <<<"${r:-null}" >/dev/null 2>&1
  expect $? "the second report is decided for the same asset" "${r:0:300}"
  item=$(get_plain "$OBS_TABLE" "DECAUTO#$SRC_A#$oid2" "${i2:-none}")
  if jq -e 'has("archivedAt")' <<<"$item" >/dev/null 2>&1; then
    check "the stream could not copy the decision" "not copied" "copied (the deny was not in effect yet; run again, or raise SMOKE_IAM_SETTLE_SECONDS)"
    allow_copies
    return 0
  fi
  jq -e 'has("archivePending") and (has("archivedAt") | not)' <<<"$item" >/dev/null 2>&1
  expect $? "the stream could not copy the decision: it is still waiting in its archive shard" "${item:0:200}"
  settle "the stream consumer logged it as unfinished" found "" -- handled "$(log_group processworker)" stream "$oid2" unfinished "$since"
  h=$(get_plain "$INVENTORY_TABLE" "ASSET#$asset" HEAD)
  pending_at=$(jq -r '.projectPendingAt // empty' <<<"$h" 2>/dev/null)
  [[ -n "$pending_at" ]]
  expect $? "so the asset was not projected: its head is pending" "${h:0:200}"
  check "the API still shows the first report's value" ok \
    "$(SMOKE_PROCESS_SECONDS=0 asset_where "$asset" '.asset.attributes.deviceName.value == "smoke-unfinished-1"')" "$(body)"

  # The decision-archive sweep copies it once it is past the 5-minute cutoff (against arrival).
  received=$(jq -r '.receivedAt // empty' <<<"$item" 2>/dev/null)
  due=$(($(date -u -d "${received:-now}" +%s) + 330))
  now=$(date -u +%s)
  if ((due > now)); then
    echo "     waiting $(((due - now + 59) / 60)) minutes for the report to pass the decision-archive sweep's 5-minute cutoff"
    sleep $((due - now))
  fi
  r=$(sweep_run "$archive") || r=""
  [[ -n "$r" ]] && echo "     decision-archive sweep: $(jq -c '{completed, attempted, outcomes, walkFailures}' <<<"$r" 2>/dev/null)"
  jq -e '.completed == true and .walkFailures == 0' <<<"${r:-null}" >/dev/null 2>&1
  expect $? "a decision-archive sweep run completes" "${r:0:300}$(head -c 300 "$TMP/sweep.err" 2>/dev/null)"
  settle "the decision-archive sweep's log has it, done" found "" -- \
    logged "$(log_group decisionarchive)" "decision handled" observationId "$oid2" outcome done "$since"
  item=$(get_plain "$OBS_TABLE" "DECAUTO#$SRC_A#$oid2" "$i2")
  archived_at=$(jq -r '.archivedAt // empty' <<<"$item" 2>/dev/null)
  jq -e 'has("archivedAt") and (has("archivePending") | not) and .ttl == .decision.hotUntil' <<<"$item" >/dev/null 2>&1
  expect $? "the decision is marked archived, expiring at its hotUntil" "${item:0:300}"
  obj=""
  aws s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" \
    --key "decisions/auto/$SRC_A/$oid2/$i2.json" "$TMP/decision.json" >/dev/null 2>&1 && obj=$(<"$TMP/decision.json")
  jq -n --argjson a "${obj:-null}" --argjson b "$(jq -c '.decision' <<<"$item" 2>/dev/null || echo null)" -e '$a != null and $a == $b' >/dev/null 2>&1
  expect $? "its S3 copy is the decision" "${obj:0:200}"
  check "the copy alone does not project: the API still shows the first value" ok \
    "$(SMOKE_PROCESS_SECONDS=0 asset_where "$asset" '.asset.attributes.deviceName.value == "smoke-unfinished-1"')" "$(body)"

  # The projection sweep merges the asset once it is past the 15-minute cutoff.
  due=$(($(date -u -d "$pending_at" +%s) + 930))
  now=$(date -u +%s)
  if ((due > now)); then
    echo "     waiting $(((due - now + 59) / 60)) minutes for the asset to pass the projection sweep's 15-minute cutoff"
    sleep $((due - now))
  fi
  r=$(sweep_run "$projection") || r=""
  [[ -n "$r" ]] && echo "     projection sweep: $(jq -c '{completed, attempted, outcomes, walkFailures}' <<<"$r" 2>/dev/null)"
  jq -e '.completed == true and .walkFailures == 0' <<<"${r:-null}" >/dev/null 2>&1
  expect $? "a projection sweep run completes" "${r:0:300}$(head -c 300 "$TMP/sweep.err" 2>/dev/null)"
  settle "the projection sweep merged it (its log says merged, not current)" found "" -- \
    logged "$(log_group projectionsweep)" "asset projected" assetId "$asset" result merged "$since"
  h=$(get_plain "$INVENTORY_TABLE" "ASSET#$asset" HEAD)
  jq -e --argjson o "$h0" '(has("projectPendingAt") | not) and (has("projectPendingShard") | not)
    and .foldedGen > $o.foldedGen and .mergeGen > $o.mergeGen' <<<"$h" >/dev/null 2>&1
  expect $? "its head is merged again, nothing pending" "${h:0:300}"
  merge_gen=$(jq -r '.mergeGen // empty' <<<"$h" 2>/dev/null)
  check "the API shows the second report's value" ok \
    "$(asset_where "$asset" '.asset.attributes.deviceName.value == "smoke-unfinished-2"')" "$(body)"

  # The denies come off; then the stream's late record, replayed exactly, changes nothing.
  allow_copies
  expect $? "the denies are removed"
  replayed=$(($(date +%s) * 1000 - 5000))
  code=failed
  for _ in $(seq 1 12); do
    if aws lambda invoke --region "$REGION" --function-name "$PROCESSING" --cli-binary-format raw-in-base64-out \
      --payload "$(replay_record "TODO#$SRC_A#$oid2" "$i2")" --output json "$TMP/replay.json" >"$TMP/replay.meta" 2>/dev/null &&
      jq -e '.FunctionError | not' "$TMP/replay.meta" >/dev/null 2>&1 &&
      jq -e '.batchItemFailures == []' "$TMP/replay.json" >/dev/null 2>&1; then
      code=ok
      break
    fi
    sleep 15 # IAM may still be applying the removal
  done
  check "the stream consumer handles a replay of the report's stream record" ok "$code" "$(head -c 300 "$TMP/replay.json" 2>/dev/null)"
  settle "it logged the replay as done" found "" -- handled "$(log_group processworker)" stream "$oid2" done "$replayed"
  item=$(get_plain "$OBS_TABLE" "DECAUTO#$SRC_A#$oid2" "$i2")
  h=$(get_plain "$INVENTORY_TABLE" "ASSET#$asset" HEAD)
  [[ -n "$archived_at" && "$(jq -r '.archivedAt // empty' <<<"$item" 2>/dev/null)" == "$archived_at" &&
    "$(jq -r '.mergeGen // empty' <<<"$h" 2>/dev/null)" == "$merge_gen" ]]
  expect $? "the replay changed nothing: same archive time, same merge" "${item:0:150} ${h:0:150}"
}

# ---- People sign-in helpers (ADR-0016).
PEOPLE_USERS=()
# idp OPERATION JSON: one cognito-idp call whose input (which may hold a password, session, or
# code) goes through a private file, never a command line. Prints the JSON response.
idp() {
  local f rc
  f=$(mktemp "$TMP/idp.XXXXXX") || return 1
  printf '%s' "$2" > "$f"
  aws cognito-idp "$1" --region "$REGION" --cli-input-json "file://$f" --output json 2>"$f.err"
  rc=$?
  rm -f "$f"
  [[ $rc -ne 0 ]] && grep -o '([A-Za-z]*Exception)' "$f.err" | head -1 >&2
  rm -f "$f.err"
  return $rc
}
delete_person() { # prints deleted, absent, or failed
  local err
  if err=$(idp admin-delete-user "$(jq -cn --arg p "$PEOPLE_POOL" --arg u "$1" '{UserPoolId: $p, Username: $u}')" 2>&1 >/dev/null); then
    echo deleted
  elif [[ "$err" == *UserNotFoundException* ]]; then
    echo absent
  else
    echo failed
  fi
}
# new_person USERNAME [GROUP]: create a user (in GROUP if given), enroll TOTP, sign in through
# the test client, and leave the tokens in $TMP/tokens-USERNAME.json. Returns non-zero, with a
# reason on stderr, if any step fails. Call it directly, never in $(...): it records the user
# for cleanup, and a subshell would lose that record.
new_person() {
  local user=$1 group=${2:-} pw r session secret code
  pw="$(head -c 24 /dev/urandom | base64 | tr -d '/+=\n')Aa1!"
  # The user carries this run's marker, so after an uncertain answer the run can prove whether
  # the user is its own before it ever deletes it.
  local marker="muster-smoke ${RUN:-}" found
  if ! idp admin-create-user "$(jq -cn --arg p "$PEOPLE_POOL" --arg u "$user" --arg m "$marker" \
    '{UserPoolId: $p, Username: $u, MessageAction: "SUPPRESS", UserAttributes: [{Name: "nickname", Value: $m}]}')" \
    >/dev/null 2>"$TMP/create-$user.err"; then
    # Recorded for cleanup only on proof: the user exists and carries this run's marker. A name
    # that already exists, a call that never reached Cognito, or a user that cannot be read is
    # never recorded, so cleanup can never delete someone else's user.
    if ! grep -q UsernameExistsException "$TMP/create-$user.err" &&
      found=$(idp admin-get-user "$(jq -cn --arg p "$PEOPLE_POOL" --arg u "$user" '{UserPoolId: $p, Username: $u}')" 2>/dev/null) &&
      [[ "$(jq -r '.UserAttributes[]? | select(.Name == "nickname") | .Value' <<<"$found" 2>/dev/null)" == "$marker" ]]; then
      PEOPLE_USERS+=("$user")
    fi
    echo "create failed: $(cat "$TMP/create-$user.err")" >&2
    return 1
  fi
  PEOPLE_USERS+=("$user") # from here on, cleanup deletes it
  idp admin-set-user-password "$(PW=$pw jq -cn --arg p "$PEOPLE_POOL" --arg u "$user" \
    '{UserPoolId: $p, Username: $u, Password: env.PW, Permanent: true}')" >/dev/null || { echo "set password failed" >&2; return 1; }
  if [[ -n "$group" ]]; then
    idp admin-add-user-to-group "$(jq -cn --arg p "$PEOPLE_POOL" --arg u "$user" --arg g "$group" \
      '{UserPoolId: $p, Username: $u, GroupName: $g}')" >/dev/null || { echo "add to $group failed" >&2; return 1; }
  fi
  r=$(idp admin-initiate-auth "$(PW=$pw jq -cn --arg p "$PEOPLE_POOL" --arg c "$TEST_CLIENT" --arg u "$user" \
    '{UserPoolId: $p, ClientId: $c, AuthFlow: "ADMIN_USER_PASSWORD_AUTH", AuthParameters: {USERNAME: $u, PASSWORD: env.PW}}')") || { echo "sign-in failed" >&2; return 1; }
  [[ $(jq -r .ChallengeName <<<"$r") == MFA_SETUP ]] || { echo "expected an MFA_SETUP challenge, got $(jq -r '.ChallengeName // "tokens"' <<<"$r")" >&2; return 1; }
  session=$(jq -r .Session <<<"$r")
  r=$(idp associate-software-token "$(S=$session jq -cn '{Session: env.S}')") || { echo "associate failed" >&2; return 1; }
  secret=$(jq -r .SecretCode <<<"$r")
  session=$(jq -r .Session <<<"$r")
  code=$(printf '%s' "$secret" | node "$ROOT/scripts/totp.mjs") || { echo "totp failed" >&2; return 1; }
  r=$(idp verify-software-token "$(S=$session C=$code jq -cn '{Session: env.S, UserCode: env.C, FriendlyDeviceName: "smoke"}')") || { echo "verify failed" >&2; return 1; }
  [[ $(jq -r .Status <<<"$r") == SUCCESS ]] || { echo "TOTP verification did not succeed" >&2; return 1; }
  session=$(jq -r .Session <<<"$r")
  r=$(idp admin-respond-to-auth-challenge "$(S=$session jq -cn --arg p "$PEOPLE_POOL" --arg c "$TEST_CLIENT" --arg u "$user" \
    '{UserPoolId: $p, ClientId: $c, ChallengeName: "MFA_SETUP", ChallengeResponses: {USERNAME: $u}, Session: env.S}')") || { echo "MFA setup response failed" >&2; return 1; }
  (umask 077; jq '.AuthenticationResult' <<<"$r" > "$TMP/tokens-$user.json"; printf '%s' "$pw" > "$TMP/pw-$user")
  jq -e '.AccessToken and .IdToken' "$TMP/tokens-$user.json" >/dev/null || { echo "no tokens issued" >&2; return 1; }
}
# reenrollment_required USERNAME: the lost-authenticator procedure in docs/operations/deployment.md.
# Removes the user's authenticator, then prints the challenge their next sign-in gets.
reenrollment_required() {
  idp admin-delete-software-token "$(jq -cn --arg p "$PEOPLE_POOL" --arg u "$1" '{UserPoolId: $p, Username: $u}')" >/dev/null ||
    { echo delete-failed; return; }
  idp admin-initiate-auth "$(PW=$(cat "$TMP/pw-$1") jq -cn --arg p "$PEOPLE_POOL" --arg c "$TEST_CLIENT" --arg u "$1" \
    '{UserPoolId: $p, ClientId: $c, AuthFlow: "ADMIN_USER_PASSWORD_AUTH", AuthParameters: {USERNAME: $u, PASSWORD: env.PW}}')" 2>/dev/null |
    jq -r '.ChallengeName // "no-challenge"' 2>/dev/null || echo sign-in-failed
}
# direct_sign_in FLOW: try a public (unauthenticated) sign-in API flow on the web client with a
# user that does not exist. Prints "refused" only when Cognito says the flow is not enabled.
direct_sign_in() {
  local err
  err=$(aws cognito-idp initiate-auth --region "$REGION" --client-id "$WEB_CLIENT" --auth-flow "$1" \
    --auth-parameters "USERNAME=smoke-no-such-user,PASSWORD=x,SRP_A=$(printf 'a%.0s' {1..256})" 2>&1 >/dev/null)
  if [[ "$err" == *InvalidParameterException*"not enabled"* || "$err" == *InvalidParameterException*"flow not"* ]]; then
    echo refused
  else
    printf '%s' "${err:-sign-in-flow-open}" | grep -o '([A-Za-z]*Exception)' | head -1 || echo sign-in-flow-open
  fi
}
token_of() { jq -r ".$2" "$TMP/tokens-$1.json"; } # token_of USERNAME AccessToken|IdToken
# refresh_person USERNAME: fresh tokens from the user's refresh token, since access tokens last 15
# minutes and a run takes longer. The test client rotates refresh tokens, which rules out the
# REFRESH_TOKEN_AUTH flow, so this is GetTokensFromRefreshToken; it returns a new refresh token.
refresh_person() {
  local r
  r=$(idp get-tokens-from-refresh-token "$(R=$(token_of "$1" RefreshToken) jq -cn --arg c "$TEST_CLIENT" \
    '{RefreshToken: env.R, ClientId: $c}')") || { echo "token refresh failed" >&2; return 1; }
  (umask 077; jq '.AuthenticationResult' <<<"$r" > "$TMP/tokens-$1.json")
  jq -e '.AccessToken and .RefreshToken' "$TMP/tokens-$1.json" >/dev/null || { echo "no tokens issued" >&2; return 1; }
}

# ceiling_of ROLE: the role's ceiling in this deployment's configuration ($CONFIG), or its
# default when the configuration leaves it out (ADR-0012).
ceiling_of() {
  local fallback
  case $1 in
    administrator | auditor) fallback=restricted ;;
    steward) fallback=confidential ;;
    *) fallback=internal ;;
  esac
  jq -r --arg r "$1" --arg d "$fallback" '.clearance[$r] // $d' "$CONFIG"
}

# clearance_check: field clearance (ADR-0012) for each role, on the published smoke asset, whose
# pointOfContactEmail ($SMOKE_EMAIL) is confidential. A role whose ceiling (ceiling_of) is
# confidential or restricted sees it with its provenance, in history, finds the asset by it and
# exports it; one whose ceiling is internal sees it masked and is refused the search, the sort
# and the export column (403). With the defaults: administrator, auditor and steward see it.
clearance_check() {
  local role tok want sees code pages next query
  for role in administrator auditor steward operator reader; do
    want=$(ceiling_of "$role")
    sees=0
    [[ $want == confidential || $want == restricted ]] && sees=1
    if ! refresh_person "smoke-$RUN-$role" 2>"$TMP/why"; then
      check "$role: fresh tokens for the clearance checks" ok failed "$(cat "$TMP/why")"
      continue
    fi
    tok=$(token_of "smoke-$RUN-$role" AccessToken)
    code=$(person GET /v1/schema "$tok")
    check "$role: GET /v1/schema reports clearance $want" "200:$want" \
      "$code:$(jq -r '.clearance // "none"' "$TMP/body" 2>/dev/null)" "$(body)"
    check "$role: the smoke asset's page answers" 200 "$(person GET "/v1/assets/$ASSET_A" "$tok")" "$(body)"
    if ((sees)); then
      jq -e --arg e "$SMOKE_EMAIL" '.asset.attributes.pointOfContactEmail
        | .value == $e and (.provenance | type == "object")' "$TMP/body" >/dev/null
      expect $? "$role: it shows pointOfContactEmail with its provenance" "$(body)"
    else
      # Exactly the masked marker and why: no value, no provenance, nothing else.
      jq -e '.asset.attributes.pointOfContactEmail == {masked: true, reason: "clearance"}' \
        "$TMP/body" >/dev/null &&
        ! grep -qF "$SMOKE_EMAIL" "$TMP/body"
      expect $? "$role: it shows pointOfContactEmail masked for clearance, with no value or provenance" "$(body)"
    fi
    # History, newest first: this run's first merge set the value. Page back until the entry.
    query="/v1/assets/$ASSET_A/changes?limit=50"
    code=$(person GET "$query" "$tok")
    pages=1
    while [[ "$code" == 200 ]] &&
      ! jq -e '[.changes[].fields[] | select(.field == "pointOfContactEmail")] | length > 0' "$TMP/body" >/dev/null &&
      ((pages < 5)); do
      next=$(jq -r '.nextCursor // empty' "$TMP/body")
      [[ -n "$next" ]] || break
      code=$(person GET "$query&cursor=$(jq -rn --arg c "$next" '$c | @uri')" "$tok")
      pages=$((pages + 1))
    done
    if ((sees)); then
      [[ "$code" == 200 ]] && jq -e --arg e "$SMOKE_EMAIL" '[.changes[].fields[]
        | select(.field == "pointOfContactEmail" and .after.value == $e and (.masked | not))] | length > 0' \
        "$TMP/body" >/dev/null
      expect $? "$role: history shows the pointOfContactEmail change ($pages page(s))" "$(head -c 400 "$TMP/body")"
    else
      [[ "$code" == 200 ]] && jq -e '[.changes[].fields[] | select(.field == "pointOfContactEmail")]
        | length > 0 and all(. == {field: "pointOfContactEmail", masked: true, reason: "clearance"})' \
        "$TMP/body" >/dev/null &&
        ! grep -qF "$SMOKE_EMAIL" "$TMP/body"
      expect $? "$role: history shows the pointOfContactEmail change masked ($pages page(s))" "$(head -c 400 "$TMP/body")"
    fi
    query="/v1/assets?type=virtual-system&where=pointOfContactEmail:equals:$(jq -rn --arg e "$SMOKE_EMAIL" '$e | @uri')"
    if ((sees)); then
      # The index is read eventually consistent: a 200 alone is not a pass, the asset must turn up.
      settle "$role: a search on pointOfContactEmail finds the smoke asset" found "" -- person_found "$query" "$tok"
      sleep 1 # the export route allows 1 request a second
      check "$role: the export of pointOfContactEmail downloads" 200 \
        "$(person_csv 'type=virtual-system&columns=deviceName,pointOfContactEmail&header=name' "$tok")" \
        "$(redact < "$TMP/export.csv")"
      grep -qF "\"$ASSET_A\",\"virtual-system\",\"smoke-vm01\",\"$SMOKE_EMAIL\"" "$TMP/export.csv"
      expect $? "$role: it holds the smoke asset's pointOfContactEmail" \
        "$(grep -F "$ASSET_A" "$TMP/export.csv" | head -1 | tr -d '\000-\011\013-\037\177')"
    else
      check "$role: a search on pointOfContactEmail is refused" 403 "$(person GET "$query" "$tok")" "$(body)"
      check "$role: a sort on pointOfContactEmail is refused" 403 \
        "$(person GET '/v1/assets?type=virtual-system&sort=pointOfContactEmail' "$tok")" "$(body)"
      sleep 1
      check "$role: the export refuses the pointOfContactEmail column" 403 \
        "$(person_csv 'type=virtual-system&columns=deviceName,pointOfContactEmail' "$tok")" \
        "$(redact < "$TMP/export.csv")"
    fi
  done
}
# admin_found QUERY: "found" when the IAM-signed search answers and lists the smoke asset, else the code.
admin_found() {
  local code
  code=$(admin GET "$1")
  [[ "$code" == 200 ]] && jq -e --arg a "$ASSET_A" '[.assets[].assetId] | index($a) != null' "$TMP/body" >/dev/null &&
    { echo found; return; }
  echo "$code"
}
# person_found QUERY TOKEN: "found" when the search answers and lists the smoke asset, else the code.
person_found() {
  local code
  code=$(person GET "$1" "$2")
  [[ "$code" == 200 ]] && jq -e --arg a "$ASSET_A" '[.assets[].assetId] | index($a) != null' "$TMP/body" >/dev/null &&
    { echo found; return; }
  echo "$code"
}

# The permission table as the smoke test checks it (ADR-0016 decision 3), independent of the
# code: METHOD|PATH|BODY|ROLES ALLOWED|STATUS FOR AN ALLOWED ROLE. Everyone else gets 403.
# Writes are harmless: an administrator's bodies are either the current state or invalid, and
# the collector writes name $ABSENT_COLLECTOR, a per-run id checked absent before the matrix.
role_matrix() {
  local viewers="administrator operator auditor" reviewers="administrator steward auditor"
  cat <<ROWS
GET|/v1/schema||administrator steward operator auditor reader|200
GET|/v1/sources||$viewers|200
GET|/v1/sources/$SRC_A||$viewers|200
GET|/v1/collectors||$viewers|200
PUT|/v1/sources/$SRC_A|$(source_json "$SRC_A" true)|administrator|200
POST|/v1/collectors|{}|administrator|400
PUT|/v1/collectors/$ABSENT_COLLECTOR|{"enabled":false}|administrator|404
DELETE|/v1/collectors/$ABSENT_COLLECTOR||administrator|404
PUT|/v1/schema|{}|administrator|400
GET|/v1/assets?type=virtual-system||administrator steward operator auditor reader|200
GET|/v1/assets/$ABSENT_ASSET||administrator steward operator auditor reader|404
GET|/v1/assets/$ABSENT_ASSET/changes||administrator steward operator auditor reader|404
GET|/v1/assets.csv?type=virtual-system&columns=||administrator steward operator auditor reader|200
GET|/v1/review||$reviewers|200
GET|/v1/review/$ABSENT_REVIEW||$reviewers|404
ROWS
}

# read_alarms_ok PREFIX ENVIRONMENT FUNCTION TABLE ALARMS-JSON: the three read alarms exist and
# watch this read function, this installation's gateway refusals, and this inventory table. An
# alarm left on a retired table generation would never fire.
read_alarms_ok() {
  local prefix=$1 env=$2 fn=$3 table=$4 file=$5
  [[ -n "$prefix" && -n "$env" && -n "$fn" && "$fn" != None && -n "$table" && "$table" != None ]] || return 1
  jq -e --arg p "$prefix-$env" --arg prefix "$prefix" --arg env "$env" --arg fn "$fn" --arg t "$table" '
    any(.MetricAlarms[]; .AlarmName == $p + "-read-throttles"
      and .Namespace == "AWS/Lambda" and .MetricName == "Throttles"
      and .Dimensions == [{Name: "FunctionName", Value: $fn}])
    and any(.MetricAlarms[]; .AlarmName == $p + "-read-gateway-refusals"
      and .Namespace == "Muster/Read" and .MetricName == "GatewayRefusals"
      and (.Dimensions | sort_by(.Name)) == [{Name: "Environment", Value: $env}, {Name: "Prefix", Value: $prefix}])
    and any(.MetricAlarms[]; .AlarmName == $p + "-read-inventory-units"
      and .Namespace == "AWS/DynamoDB" and .MetricName == "ConsumedReadCapacityUnits"
      and .Dimensions == [{Name: "TableName", Value: $t}])' "$file" >/dev/null
}

# request_id_ok ID: the gateway's request id, in the shape the backend accepts (backend/src/http.ts),
# so it can go inside a CloudWatch Logs filter pattern.
request_id_ok() { [[ "$1" =~ ^[A-Za-z0-9._:=-]{1,128}$ ]]; }

# access_line_names REQUEST-ID FIELD EXPECTED FILE: FILE holds exactly one access log line, the one
# for REQUEST-ID, and its FIELD (personId or iamCaller) is EXPECTED (#94). Identities are opaque:
# compared whole, never checked for shape.
access_line_names() {
  local id=$1 field=$2 want=$3 file=$4
  [[ -n "$id" && -n "$want" && "$want" != - && ("$field" == personId || "$field" == iamCaller) ]] || return 1
  jq -e -s --arg id "$id" --arg field "$field" --arg want "$want" \
    'length == 1 and (.[0] | .requestId == $id and .[$field] == $want)' "$file" >/dev/null 2>&1
}

# Muster's alarms (#93): the archive and read ones always exist, the processing ones with its stack.
ALWAYS_ALARMS=(archive-backlog-age archive-content-mismatch archive-heartbeat archive-incomplete-pass
  read-gateway-refusals read-inventory-units read-throttles)
# The evidence copy's (ADR-0020), when evidenceCopy is on.
COPY_ALARMS=(evidence-copy-failed evidence-copy-stopped)
PROCESSING_ALARMS=(processing-archive-mismatches processing-corruption
  processing-decision-archive-age processing-decision-archive-heartbeat processing-failures
  processing-missing-markers processing-projection-age processing-projection-heartbeat
  processing-remerge-heartbeat processing-remerge-incomplete
  processing-todo-age processing-todo-heartbeat processing-validation-failures)

output() { # output STACK-SUFFIX OUTPUT-KEY
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text
}
# remerge_function: the deployed processing stack's re-merge function. A failed lookup stops the
# run (exit 2), so its checks are never skipped on a throttled call; a missing name prints nothing,
# and the caller's check fails.
remerge_function() {
  local name
  name=$(output processing RemergeFunctionName) ||
    die "cannot read RemergeFunctionName from stack $PREFIX-$ENVIRONMENT-processing"
  [[ "$name" == None ]] && name=""
  printf '%s' "$name"
}
# stack_state STACK-SUFFIX: deployed, absent, or failed. Only CloudFormation's own "does not
# exist" answer means absent; any other error is a failure, never read as "not deployed".
stack_state() {
  if aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-$1" \
    --query 'Stacks[0].StackStatus' --output text >/dev/null 2>"$TMP/stack-why"; then
    echo deployed
  elif grep -q 'does not exist' "$TMP/stack-why"; then
    echo absent
  else
    echo failed
  fi
}
# configured_stack SUFFIX JQ-FLAG OUTPUT-KEY: the output when the stack is deployed, nothing when it
# is absent and the configuration agrees. A stack that cannot be inspected, or one the configuration
# turns on but that is not there, stops the run: its checks are never skipped on a failed lookup.
configured_stack() {
  local state want value
  state=$(stack_state "$1")
  want=$(jq -r "$2 // false" "$CONFIG")
  case "$state" in
    deployed)
      value=$(output "$1" "$3") || die "cannot read $3 from stack $PREFIX-$ENVIRONMENT-$1"
      [[ -n "$value" && "$value" != None ]] || die "stack $PREFIX-$ENVIRONMENT-$1 has no $3 output"
      printf '%s' "$value" ;;
    absent)
      [[ "$want" != true ]] || die "$CONFIG sets $2, but stack $PREFIX-$ENVIRONMENT-$1 is not deployed" ;;
    *) die "cannot inspect stack $PREFIX-$ENVIRONMENT-$1: $(head -c 200 "$TMP/stack-why")" ;;
  esac
}

# alarms_wired PREFIX-ENV TOPIC PROCESSING-STATE ALARMS-JSON: every Muster alarm that exists sends
# its ALARM and OK changes to TOPIC and nowhere else, with actions enabled; with no TOPIC, none has
# an action of any kind. The archive and read alarms must exist, and the processing ones when its stack is
# deployed; one left behind by an undeployed stack is checked all the same. Prints what is wrong.
alarms_wired() {
  local p=$1 topic=$2 processing=$3 file=$4
  [[ "$processing" == deployed || "$processing" == absent ]] ||
    { echo "cannot tell whether the processing stack is deployed: $(head -c 200 "$TMP/stack-why" 2>/dev/null)"; return 1; }
  local required=("${ALWAYS_ALARMS[@]}") problems
  [[ "$processing" == deployed ]] && required+=("${PROCESSING_ALARMS[@]}")
  [[ "${EVIDENCE_COPY:-0}" == 1 ]] && required+=("${COPY_ALARMS[@]}")
  problems=$(jq -r --arg p "$p" --arg topic "$topic" '
    ($ARGS.positional | map($p + "-" + .)) as $required
    | [.MetricAlarms[].AlarmName] as $found
    | ($required - $found | map("missing " + .))
      + [.MetricAlarms[]
         | select(if $topic == "" then (.AlarmActions != [] or .OKActions != [] or (.InsufficientDataActions // []) != [])
                  else (.ActionsEnabled != true or .AlarmActions != [$topic] or .OKActions != [$topic]
                        or (.InsufficientDataActions // []) != []) end)
         | "\(.AlarmName): enabled \(.ActionsEnabled), alarm \(.AlarmActions | tostring), ok \(.OKActions | tostring)"]
    | join("; ")' "$file" --args "${required[@]}" 2>&1) || { echo "unreadable alarm list: ${problems:0:200}"; return 1; }
  [[ -z "$problems" ]] || { echo "$problems"; return 1; }
}

# topic_key_arn TOPIC-ARN KEY-ID: the topic's KmsMasterKeyId as a key or alias ARN in the topic's
# own account and region, so an alias or bare key id is never looked up in the caller's account.
topic_key_arn() {
  local base=${1%:*}
  base=${base/:sns:/:kms:}
  case "$2" in
    arn:*) echo "$2" ;;
    alias/*) echo "$base:$2" ;;
    *) echo "$base:key/$2" ;;
  esac
}

# topic_encryption TOPIC-ARN: customer, none, aws-managed, unreadable-topic or unreadable-key.
# INV-S4: the topic must be encrypted, and CloudWatch can publish only under a customer managed key.
topic_encryption() {
  local key manager
  key=$(aws sns get-topic-attributes --region "$REGION" --topic-arn "$1" \
    --query 'Attributes.KmsMasterKeyId' --output text 2>"$TMP/why") || { echo unreadable-topic; return; }
  [[ -z "$key" || "$key" == None ]] && { echo none; return; }
  manager=$(aws kms describe-key --region "$REGION" --key-id "$(topic_key_arn "$1" "$key")" \
    --query 'KeyMetadata.KeyManager' --output text 2>"$TMP/why") || { echo unreadable-key; return; }
  case "$manager" in
    CUSTOMER) echo customer ;;
    AWS) echo aws-managed ;;
    *) echo "unknown-key-manager-$manager" ;;
  esac
}

# probe_allowed ENVIRONMENT: forcing an alarm's state notifies whoever is subscribed, so the
# publication test runs only in dev and test, whatever SMOKE_CONFIRM says.
probe_allowed() { [[ "$1" == dev || "$1" == test ]]; }

# pick_probe PREFIX-ENV ALARMS-JSON: the first read alarm that is in OK with actions enabled, so
# the publication test never forces an alarm out of a real ALARM. Prints nothing if neither is.
pick_probe() {
  jq -r --arg p "$1" 'first(($p + "-read-throttles", $p + "-read-gateway-refusals") as $n
    | .MetricAlarms[] | select(.AlarmName == $n and .StateValue == "OK" and .ActionsEnabled == true)
    | .AlarmName) // empty' "$2"
}

# probe_result REASON TOPIC HISTORY-JSON: ok, waiting, or "failed: ...". The start line is the
# state change carrying this run's REASON. Every action entry for that change or a later one (the
# alarm's own recovery to OK follows within seconds, in no promised order) must have succeeded for
# TOPIC, and at least one must exist. Action entries name the state change they acted on
# (stateUpdateTimestamp, in milliseconds) and the full topic ARN, which the summary may truncate.
# The CLI prints times in the local time zone, or as epoch seconds with cli_timestamp_format wire;
# both are read, and anything else is unreadable.
probe_result() {
  jq -r --arg reason "$1" --arg topic "$2" '
    def ms:
      if type == "number" then (. * 1000 + 0.5 | floor)
      else (capture("^(?<s>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\\.(?<f>[0-9]+))?(?<z>Z|[+-][0-9]{2}:[0-9]{2})$")
            // error("unreadable time")) as $t
        | ($t.s + "Z" | fromdateiso8601) * 1000 + ((($t.f // "") + "000")[0:3] | tonumber)
          - (if $t.z == "Z" then 0
             else ($t.z[1:3] | tonumber) * 3600000 + ($t.z[4:6] | tonumber) * 60000 | if $t.z[0:1] == "+" then . else -. end
             end)
      end;
    def data: .HistoryData | fromjson? // {};
    [.AlarmHistoryItems[] | select(.HistoryItemType == "StateUpdate" and (data.newState.stateReason == $reason))
     | .Timestamp | ms] as $starts
    | if $starts == [] then "waiting" else
        ($starts | min) as $start
        | [.AlarmHistoryItems[] | select(.HistoryItemType == "Action") | data as $d
           | select(($d.stateUpdateTimestamp // 0) >= $start)
           | {state: $d.actionState, resource: $d.notificationResource, error: $d.error, summary: .HistorySummary}] as $actions
        | ($actions | map(select(.state != "Succeeded" or .resource != $topic))) as $bad
        | if $bad != [] then "failed: " + ($bad | map(.summary + (if .error then " (\(.error))" else "" end)) | join("; "))
          elif $actions == [] then "waiting" else "ok" end
      end' "$3" 2>/dev/null || echo "failed: unreadable alarm history"
}

# probe_call_opts SECONDS-LEFT: CLI options that let one call take at most the seconds left (at
# least 2): up to 10 to connect and 20 to read. Calls made with them are tried once (the waits
# below retry), so a hung call can't carry a wait past its deadline.
probe_call_opts() {
  local left=$(($1 > 2 ? $1 : 2)) connect
  connect=$((left / 3 > 10 ? 10 : left / 3))
  ((connect < 1)) && connect=1
  echo "--cli-connect-timeout $connect --cli-read-timeout $((left - connect > 20 ? 20 : left - connect))"
}

# probe_nap DEADLINE: sleep up to 10 seconds, leaving at least 2 before DEADLINE (a SECONDS
# value) for one more call. Returns non-zero when there is no longer time for one.
probe_nap() {
  local left=$(($1 - SECONDS - 2))
  ((left > 0)) && sleep $((left < 10 ? left : 10))
  (($1 - SECONDS >= 2))
}

# probe_wait ALARM REASON TOPIC FROM-EPOCH-SECONDS: read the alarm's history until probe_result
# is no longer waiting, for at most SMOKE_PROBE_SECONDS (default 120, and at least the first
# call's 2 seconds), time spent in AWS calls included. Prints ok or the failure.
probe_wait() {
  local limit=${SMOKE_PROBE_SECONDS:-120} deadline result opts
  deadline=$((SECONDS + limit))
  while :; do
    read -ra opts <<<"$(probe_call_opts $((deadline - SECONDS)))"
    : > "$TMP/probe-history.json"
    if AWS_MAX_ATTEMPTS=1 aws cloudwatch describe-alarm-history "${opts[@]}" --region "$REGION" \
      --alarm-name "$1" --start-date "$4" --output json > "$TMP/probe-history.json" 2>"$TMP/why"; then
      result=$(probe_result "$2" "$3" "$TMP/probe-history.json")
    else
      result="failed: cannot read the alarm's history: $(head -c 200 "$TMP/why")"
    fi
    [[ "$result" != waiting ]] && { echo "$result"; return 0; }
    probe_nap "$deadline" || { echo "failed: no action entry for the test change within ${limit}s"; return 0; }
  done
}

# probe_report ALARM: after the publication test, wait at most SMOKE_PROBE_SECONDS for the alarm
# to go back to OK and say what it saw. A report for a person, not a pass or fail: an alarm still
# in ALARM may be a real one.
probe_report() {
  local limit=${SMOKE_PROBE_SECONDS:-120} deadline state opts
  deadline=$((SECONDS + limit))
  while :; do
    read -ra opts <<<"$(probe_call_opts $((deadline - SECONDS)))"
    : > "$TMP/probe-state"
    AWS_MAX_ATTEMPTS=1 aws cloudwatch describe-alarms "${opts[@]}" --region "$REGION" --alarm-names "$1" \
      --query 'MetricAlarms[0].[StateValue, StateReason]' --output text > "$TMP/probe-state" 2>/dev/null ||
      : > "$TMP/probe-state"
    state=$(tr -d '\000-\010\012-\037\177' < "$TMP/probe-state")
    [[ "$state" == OK* ]] && { echo "$1 is back to OK"; return 0; }
    probe_nap "$deadline" && continue
    if [[ "$state" == ALARM* ]]; then
      echo "$1 is still in ALARM, so look at it: ${state#ALARM?}"
    else
      echo "$1 state after the test: ${state:-unreadable}"
    fi
    return 0
  done
}

# alarm_notifications: the #93 checks described in the header, for the configuration in $CONFIG.
# Sets PROBE to the alarm it forced, for probe_report at the end of the run. The probe runs only
# after the wiring and encryption checks passed, so it can't set off an action Muster didn't put
# there or send a test message to an unencrypted topic.
alarm_notifications() {
  local topic n names=() problems rc encryption hint probe reason from
  topic=$(jq -r '.alarms.topicArn // empty' "$CONFIG")
  for n in "${ALWAYS_ALARMS[@]}" "${PROCESSING_ALARMS[@]}" "${COPY_ALARMS[@]}"; do names+=("$PREFIX-$ENVIRONMENT-$n"); done
  if aws cloudwatch describe-alarms --region "$REGION" --output json --alarm-names "${names[@]}" \
    > "$TMP/all-alarms.json" 2> "$TMP/why"; then
    problems=$(alarms_wired "$PREFIX-$ENVIRONMENT" "$topic" "$(stack_state processing)" "$TMP/all-alarms.json")
    rc=$?
  else
    rc=1
    problems="cannot list the alarms: $(head -c 300 "$TMP/why")"
  fi
  if [[ -z "$topic" ]]; then
    expect $rc "no alarm has an action (alarms.topicArn is not set)" "$problems"
    echo "skip alarm topic checks: alarms.topicArn is not set"
    return 0
  fi
  expect $rc "every alarm sends ALARM and OK to the alarm topic, only" "$problems"
  : > "$TMP/why"
  encryption=$(topic_encryption "$topic")
  case "$encryption" in
    unreadable-topic) hint="needs sns:GetTopicAttributes on the topic: $(head -c 200 "$TMP/why")" ;;
    unreadable-key) hint="needs kms:DescribeKey on the topic's key: $(head -c 200 "$TMP/why")" ;;
    none) hint="the topic is not encrypted (INV-S4); see deployment.md, Alarm notifications" ;;
    aws-managed) hint="CloudWatch cannot publish under the AWS managed key; use a customer managed key" ;;
    *) hint="" ;;
  esac
  check "the alarm topic is encrypted with a customer managed key" customer "$encryption" "$hint"
  # Proves CloudWatch can publish through the topic's policy and key; whether anyone receives it
  # depends on the topic's subscriptions.
  if ! probe_allowed "$ENVIRONMENT"; then
    echo "skip alarm publication test: it changes an alarm's state, which only dev and test allow"
    return 0
  fi
  if [[ $rc -ne 0 || "$encryption" != customer ]]; then
    echo "skip alarm publication test: the checks above failed, so no alarm is forced"
    return 0
  fi
  probe=$(pick_probe "$PREFIX-$ENVIRONMENT" "$TMP/all-alarms.json" 2>/dev/null)
  if [[ -z "$probe" ]]; then
    check "a read alarm is in OK, to test publishing with" found none \
      "both read alarms are in ALARM or have actions disabled; look at them, then run again"
    return 0
  fi
  reason="make smoke notification test ${COLLECTOR#smoke-}"
  from=$(($(date +%s) - 60))
  if aws cloudwatch set-alarm-state --region "$REGION" --alarm-name "$probe" --state-value ALARM \
    --state-reason "$reason" 2> "$TMP/why"; then
    PROBE=$probe
    check "CloudWatch publishes $probe's test change to the topic" ok \
      "$(probe_wait "$probe" "$reason" "$topic" "$from")"
  else
    check "set $probe to ALARM to test publishing" ok failed "$(head -c 300 "$TMP/why")"
  fi
}

# Everything above defines functions only; scripts/test-smoke-dev.sh sources it to test them.
# The saturated-consumer test's functions (make smoke-saturation).
# shellcheck source=scripts/smoke-saturation.sh
source "$ROOT/scripts/smoke-saturation.sh"

[[ "${SMOKE_LIB_ONLY:-}" == 1 ]] && return 0 2>/dev/null

case "${1:-}" in -h | --help)
  usage
  exit 0
  ;;
esac

# ---- Setup and safety checks. Nothing is changed before the first write below.
CONFIG=${1:-${MUSTER_CONFIG:-$ROOT/infrastructure/config/dev.json}}
for tool in aws curl jq pnpm; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG (pass a path or set MUSTER_CONFIG)"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG has no account"
case "$ENVIRONMENT" in
  dev | test) ;;
  *) [[ "${SMOKE_CONFIRM:-}" == "$ENVIRONMENT" ]] ||
    die "refusing to smoke-test environment '$ENVIRONMENT'; it writes permanent observations. Set SMOKE_CONFIRM=$ENVIRONMENT to proceed." ;;
esac

# The AWS CLI keeps its own credential chain, which renews itself (an SSO or assumed-role session
# can expire during a long run); curl signs with iam_creds, renewed the same way.
aws configure export-credentials --format process 2>/dev/null | jq -e '.AccessKeyId and .SecretAccessKey' >/dev/null ||
  die "no AWS credentials"
CALLER=$(aws sts get-caller-identity --region "$REGION" --query Account --output text) || die "cannot identify your AWS account"
[[ "$CALLER" == "$ACCOUNT" ]] || die "your credentials are for account $CALLER, but $CONFIG is for $ACCOUNT"

API=$(output ingestion ApiUrl) || die "cannot read stack $PREFIX-$ENVIRONMENT-ingestion"
API=${API%/}
TOKEN_URL=$(output ingestion TokenUrl) || die "cannot read TokenUrl"
SCOPE=$(output ingestion IngestScope) || die "cannot read IngestScope"
OBS_TABLE=$(output storage ObservationsTableName) || die "cannot read stack $PREFIX-$ENVIRONMENT-storage"
CONTROL_TABLE=$(output storage ControlTableName) || die "cannot read ControlTableName"
BUCKET=$(output storage EvidenceBucketName) || die "cannot read EvidenceBucketName"
EVIDENCE_COPY=0
[[ $(jq -r '.evidenceCopy.enabled // false' "$CONFIG") == true ]] && EVIDENCE_COPY=1
INVENTORY_TABLE=$(output storage InventoryTableName 2>/dev/null) || INVENTORY_TABLE=""
[[ "$API" == https://* && "$TOKEN_URL" == https://* ]] || die "stack outputs are not https URLs"
[[ "$(output ingestion IamRoutes)" == true ]] ||
  die "this deployment has adminApi.iamRoutes off; the smoke test administers through /iam/v1"
PEOPLE_POOL=$(output ingestion PeopleUserPoolId) || die "cannot read PeopleUserPoolId"
WEB_CLIENT=$(output ingestion PeopleWebClientId) || die "cannot read PeopleWebClientId"
TEST_CLIENT=$(output ingestion PeopleTestClientId 2>/dev/null)
TEST_CLIENT=${TEST_CLIENT//None/}
case "$ENVIRONMENT" in
  dev | test) [[ -n "$TEST_CLIENT" ]] ||
    die "set adminApi.testSignIn to true in $CONFIG and deploy; the smoke test signs in as each role" ;;
esac

# The time plus 24 random bits: two runs started in the same second never share names, so one
# run's cleanup can never delete another run's users, collector or assets.
RUN="$(date -u +%Y%m%d%H%M%S)-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
[[ "$RUN" =~ ^[0-9]{14}-[0-9a-f]{6}$ ]] || die "cannot make a run ID"
# The smoke asset's confidential value: new each run, so this run's merge records it in history.
SMOKE_EMAIL="smoke-owner-$RUN@example.com"
ACCESS_FROM_MS=$((($(date +%s) - 300) * 1000))
COLLECTOR="smoke-$RUN-$(printf '%04x' $((RANDOM % 65536)))"
TMP=$(mktemp -d) || { echo "smoke-dev: cannot create a temporary directory" >&2; exit 1; }
CLIENT_ID=""
CLIENT_SECRET=""
TOKEN=""
SOURCES_TOUCHED=0
trap on_exit EXIT
trap 'exit 130' INT TERM

echo "smoke: target $PREFIX-$ENVIRONMENT, account $ACCOUNT, $REGION (run $RUN)"
echo "smoke: API $API"

echo "--- preflight (read-only)"
check "admin request without a token is refused" 401 \
  "$(curl -sS --proto =https -o /dev/null -w '%{http_code}' "$API/v1/schema")"
check "unsigned request to the IAM routes is refused" 403 \
  "$(curl -sS --proto =https -o /dev/null -w '%{http_code}' "$API/iam/v1/schema")"
code=$(admin GET /v1/schema)
check "GET /v1/schema" 200 "$code" "$(body)" || exit 1
# Run the exact observations this test submits through the platform's own validator against
# the live schema: the good one must pass and the bad one must fail for the expected fields.
jq .document "$TMP/body" > "$TMP/schema.json"
observation "$SRC_A" preflight-good > "$TMP/pre-good.json"
observation "$SRC_A" preflight-bad '.attributes.cpuCount = 0 | .attributes.environment = "bogus"' > "$TMP/pre-bad.json"
validate() { pnpm --dir "$ROOT" -s muster-config validate-observations --schema "$TMP/schema.json" "$1" 2>&1; }
validate "$TMP/pre-good.json" > "$TMP/pre-good.out"
good_rc=$?
validate "$TMP/pre-bad.json" > "$TMP/pre-bad.out"
bad_rc=$?
[[ $good_rc -eq 0 && $bad_rc -eq 1 ]] && grep -q 'attributes.cpuCount' "$TMP/pre-bad.out" &&
  grep -q 'attributes.environment' "$TMP/pre-bad.out"
expect $? "active schema accepts and rejects the test's observations as expected" "$(grep -E 'INVALID|valid|attributes|identifiers' "$TMP/pre-good.out" "$TMP/pre-bad.out" | head -6 | tr '\n' ' ')" || exit 1
# The field clearance checks rely on pointOfContactEmail being a confidential, searchable,
# exportable field of virtual-system; anything else would fail them after the writes.
jq -e '[.fields[] | select(.name == "pointOfContactEmail")][0] | . != null
  and .sensitivity == "confidential" and .searchable == true and .exportable != false
  and ((.appliesTo // ["virtual-system"]) | index("virtual-system") != null)' "$TMP/schema.json" >/dev/null
expect $? "the active schema's pointOfContactEmail is confidential, searchable and exportable" \
  "$(jq -c '[.fields[] | select(.name == "pointOfContactEmail")][0]' "$TMP/schema.json" 2>/dev/null)" || exit 1
for src in "$SRC_A" "$SRC_B"; do
  code=$(admin GET "/v1/sources/$src")
  if [[ "$code" == 200 ]]; then
    jq -e --arg m "$MARKER" '(.source // .).description == $m' "$TMP/body" >/dev/null
    expect $? "existing source $src belongs to the smoke test" || exit 1
  else
    check "source $src is absent or ours" 404 "$code" "$(body)" || exit 1
  fi
done

READ_FN=$(output ingestion ReadFunctionName 2>/dev/null) || READ_FN=""
aws cloudwatch describe-alarms --region "$REGION" --output json --alarm-names \
  "$PREFIX-$ENVIRONMENT-read-throttles" "$PREFIX-$ENVIRONMENT-read-gateway-refusals" \
  "$PREFIX-$ENVIRONMENT-read-inventory-units" > "$TMP/alarms.json" 2> "$TMP/why"
read_alarms_ok "$PREFIX" "$ENVIRONMENT" "$READ_FN" "$INVENTORY_TABLE" "$TMP/alarms.json"
expect $? "the read alarms watch $READ_FN and $INVENTORY_TABLE" \
  "$(head -c 300 "$TMP/why"; jq -c '[.MetricAlarms[]? | {AlarmName, Namespace, MetricName, Dimensions}]' "$TMP/alarms.json" 2>/dev/null)"

echo "--- alarm notifications (#93)"
PROBE=""
alarm_notifications

echo "--- admin API (IAM-signed)"
SOURCES_TOUCHED=1
check "PUT source $SRC_A (enable)" "200 201" "$(admin PUT "/v1/sources/$SRC_A" "$(source_json "$SRC_A" true)")" "$(body)"
check "PUT source $SRC_B (enable)" "200 201" "$(admin PUT "/v1/sources/$SRC_B" "$(source_json "$SRC_B" true)")" "$(body)"
check "GET unknown source is 404" 404 "$(admin GET /v1/sources/smoke-test-no-such-source)" "$(body)"
code=$(admin GET /v1/sources)
IAM_REQUEST=$(jq -r '.requestId // empty' "$TMP/body" 2>/dev/null) # marked: see the access log check
check "GET /v1/sources" 200 "$code" "$(body)"
IAM_CALLER=$(aws sts get-caller-identity --region "$REGION" --query UserId --output text 2>/dev/null)
COLLECTOR_PENDING=1 # from here on, cleanup deletes $COLLECTOR whatever happens
check "register collector for unknown source is 400" 400 \
  "$(admin POST /v1/collectors "{\"collectorId\":\"$COLLECTOR\",\"displayName\":\"x\",\"sourceIds\":[\"smoke-test-no-such-source\"]}")" "$(body)"
code=$(admin POST /v1/collectors "{\"collectorId\":\"$COLLECTOR\",\"displayName\":\"Smoke test $RUN\",\"sourceIds\":[\"$SRC_A\"]}")
CLIENT_ID=$(jq -r '.credentials.clientId // empty' "$TMP/body" 2>/dev/null)
CLIENT_SECRET=$(jq -r '.credentials.clientSecret // empty' "$TMP/body" 2>/dev/null)
rm -f "$TMP/body" # the only file that ever held the secret
check "register collector $COLLECTOR" 201 "$code"
[[ -n "$CLIENT_ID" && -n "$CLIENT_SECRET" ]]
expect $? "registration returned credentials" || exit 1
check "register the same collector again is 409" 409 \
  "$(admin POST /v1/collectors "{\"collectorId\":\"$COLLECTOR\",\"displayName\":\"x\",\"sourceIds\":[\"$SRC_A\"]}")" "$(body)"
settle "collector list includes $COLLECTOR" 200 "" -- listed
! grep -qi secret "$TMP/body"
expect $? "collector list carries no secrets"

echo "--- people sign-in and roles"
if [[ -z "$TEST_CLIENT" ]]; then
  echo "SKIPPED: no test sign-in client in $ENVIRONMENT (adminApi.testSignIn is dev and test only)"
else
  PEOPLE_OK=1
  for role in administrator steward operator auditor reader none; do
    group=muster-$role
    [[ $role == none ]] && group=""
    if ! new_person "smoke-$RUN-$role" "$group" 2>"$TMP/why" >/dev/null; then
      check "sign in as a new $role user (TOTP enrollment)" ok failed "$(cat "$TMP/why")"
      PEOPLE_OK=0
    fi
  done
  check "temporary users for every role signed in with TOTP" ok "$([[ $PEOPLE_OK == 1 ]] && echo ok || echo failed)" || exit 1
  # The collector write checks must never touch a real collector: their target is unique to this
  # run, and it must be absent from the list before any of them is sent.
  ABSENT_COLLECTOR="smoke-$RUN-absent-$(printf '%04x' $((RANDOM % 65536)))"
  # In a subshell, so cleanup's target ($COLLECTOR) never changes, even if the run is interrupted.
  code=$(COLLECTOR=$ABSENT_COLLECTOR && listed)
  check "the role checks' collector id $ABSENT_COLLECTOR does not exist" missing "$code" "$(body)" || exit 1
  while IFS='|' read -r method path data allowed want; do
    for role in administrator steward operator auditor reader none; do
      expected=403
      [[ " $allowed " == *" $role "* ]] && expected=$want
      tok=$(token_of "smoke-$RUN-$role" AccessToken)
      # The export route allows 1 request a second (burst 3): keep under it.
      [[ "$path" == *.csv* ]] && sleep 1
      if [[ -n "$data" ]]; then code=$(person "$method" "$path" "$tok" "$data"); else code=$(person "$method" "$path" "$tok"); fi
      check "$role: $method $path" "$expected" "$code" "$(body)"
    done
  done < <(role_matrix)
  # A marked request as the reader; the end of the run checks the access log names them (#94).
  code=$(person GET "/v1/assets?type=virtual-system" "$(token_of "smoke-$RUN-reader" AccessToken)")
  READER_REQUEST=$(jq -r '.requestId // empty' "$TMP/body" 2>/dev/null)
  check "a marked list request as the reader" 200 "$code" "$(body)"
  READER_SUB=$(idp admin-get-user "$(jq -cn --arg p "$PEOPLE_POOL" --arg u "smoke-$RUN-reader" '{UserPoolId: $p, Username: $u}')" |
    jq -r '.UserAttributes[] | select(.Name == "sub") | .Value')
  ADMIN_USER=smoke-$RUN-administrator
  check "an ID token is refused, though its audience and groups are right" 403 \
    "$(person GET /v1/schema "$(token_of "$ADMIN_USER" IdToken)")" "$(body)"
  check "a people token with a tampered signature is refused" 401 \
    "$(person GET /v1/schema "$(tamper "$(token_of "$ADMIN_USER" AccessToken)")")" "$(body)"
  check "a people token cannot use the IAM routes" 403 \
    "$(person GET /iam/v1/schema "$(token_of "$ADMIN_USER" AccessToken)")" "$(body)"
  check "the web client refuses direct SRP sign-in (managed login only)" refused "$(direct_sign_in USER_SRP_AUTH)"
  check "the web client refuses direct password sign-in" refused "$(direct_sign_in USER_PASSWORD_AUTH)"
  check "after its authenticator is removed, a user must enroll a new one" MFA_SETUP \
    "$(reenrollment_required "smoke-$RUN-reader")"
fi

echo "--- collector token (Cognito client credentials)"
for attempt in 1 2 3 4 5 6; do
  TOKEN=$(token_for "$CLIENT_ID" "$CLIENT_SECRET")
  [[ -n "$TOKEN" ]] && break
  sleep 5 # a brand-new app client can take a few seconds to become usable
done
[[ -n "$TOKEN" ]]
expect $? "token issued for $COLLECTOR" || exit 1
check "a collector token cannot use the administration routes" 401 "$(person GET /v1/schema "$TOKEN")" "$(body)"

echo "--- ingestion"
OID="smoke-$RUN-1"
observation "$SRC_A" "$OID" > "$TMP/obs.json"
check "observation without a token is 401" 401 "$(ingest /v1/observations "$TMP/obs.json")" "$(body)"
check "observation with a tampered-signature token is 403" 403 \
  "$(ingest /v1/observations "$TMP/obs.json" "$(tamper "$TOKEN")")" "$(body)"

check "valid observation is accepted (202)" 202 "$(ingest /v1/observations "$TMP/obs.json" "$TOKEN")" "$(body)"
jq -e '.accepted == 1 and .results[0].status == "accepted"' "$TMP/body" >/dev/null
expect $? "response reports accepted"
REQUEST_ID=$(jq -r .requestId "$TMP/body")
RECEIVED_AT=$(jq -r .receivedAt "$TMP/body")

# Storage is checked before any resubmission, because a duplicate repairs a missing archive.
aws dynamodb get-item --region "$REGION" --table-name "$OBS_TABLE" --consistent-read \
  --key "{\"pk\":{\"S\":\"SRC#$SRC_A\"},\"sk\":{\"S\":\"OBS#$OID\"}}" --query 'Item.sk.S' --output text 2>/dev/null |
  grep -qx "OBS#$OID"
expect $? "observation item is in DynamoDB"
# ADR-0017: the item carries its occurrence (instance) and the hot window frozen at ingestion,
# and a to-do for processing was written in the same transaction, under a T shard.
aws dynamodb get-item --region "$REGION" --table-name "$OBS_TABLE" --consistent-read \
  --key "{\"pk\":{\"S\":\"SRC#$SRC_A\"},\"sk\":{\"S\":\"OBS#$OID\"}}" \
  --projection-expression 'instance, hotUntil' --output json > "$TMP/item.json" 2>/dev/null
INSTANCE=$(jq -r '.Item.instance.S // empty' "$TMP/item.json")
HOT_UNTIL=$(jq -r '.Item.hotUntil.N // empty' "$TMP/item.json")
[[ -n "$INSTANCE" && -n "$HOT_UNTIL" ]]
expect $? "observation carries instance and hotUntil" "$(jq -c .Item "$TMP/item.json" 2>/dev/null)"
# With the worker deployed it may already have decided and deleted the to-do; then the decision,
# which only the to-do's transaction can produce, is the proof.
todo_or_decision() {
  aws dynamodb get-item --region "$REGION" --table-name "$OBS_TABLE" --consistent-read \
    --key "{\"pk\":{\"S\":\"TODO#$SRC_A#$OID\"},\"sk\":{\"S\":\"$INSTANCE\"}}" \
    --output json 2>/dev/null | jq -e '.Item.archivePending.S | test("^T[0-9]{2}$")' >/dev/null && return 0
  aws dynamodb get-item --region "$REGION" --table-name "$OBS_TABLE" --consistent-read \
    --key "{\"pk\":{\"S\":\"DECAUTO#$SRC_A#$OID\"},\"sk\":{\"S\":\"$INSTANCE\"}}" \
    --output json 2>/dev/null | jq -e '.Item.decision' >/dev/null
}
todo_or_decision
expect $? "a processing to-do was written with the observation (T shard), or already decided"
DAY_PATH=${RECEIVED_AT:0:10}
DAY_PATH=${DAY_PATH//-//}
aws s3api head-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" \
  --key "raw/$SRC_A/$DAY_PATH/$REQUEST_ID.json" >/dev/null 2>&1
expect $? "raw request bytes are in S3"
aws s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" \
  --key "observations/${RECEIVED_AT:0:10}/$SRC_A/$OID/$INSTANCE.json" "$TMP/archive.json" >/dev/null 2>&1 &&
  jq -e --arg i "$INSTANCE" --argjson h "${HOT_UNTIL:-0}" --arg o "$OID" \
    '.format == 2 and .instance == $i and .hotUntil == $h and .observation.observationId == $o' \
    "$TMP/archive.json" >/dev/null
expect $? "version-2 occurrence archive is in S3 (written by the first request)"

# The archiver (ADR-0011) confirms the S3 copy from the table's stream, then sets the expiry,
# counted from receipt. Normally seconds; the stream path batches for up to 5 seconds.
HOT_DAYS=$(jq -r '.retention.observationHotDays' "$CONFIG")
WANT_TTL=$(($(date -u -d "$RECEIVED_AT" +%s) + HOT_DAYS * 86400))
ARCHIVE_DEADLINE=$((SECONDS + ${SMOKE_ARCHIVE_SECONDS:-120}))
ARCHIVE_START=$SECONDS
GOT_TTL=""
while :; do
  GOT_TTL=$(aws dynamodb get-item --region "$REGION" --table-name "$OBS_TABLE" --consistent-read \
    --key "{\"pk\":{\"S\":\"SRC#$SRC_A\"},\"sk\":{\"S\":\"OBS#$OID\"}}" \
    --projection-expression 'archivedAt, archivePending, #t' --expression-attribute-names '{"#t":"ttl"}' \
    --output json 2>/dev/null |
    jq -r 'if .Item.archivedAt.S and (.Item.archivePending | not) then .Item.ttl.N // empty else empty end')
  [[ -n "$GOT_TTL" ]] && break
  ((SECONDS >= ARCHIVE_DEADLINE)) && break
  sleep 3
done
[[ -n "$GOT_TTL" ]]
expect $? "archiver confirmed the observation ($((SECONDS - ARCHIVE_START))s): archivedAt set, no longer pending"
[[ "$GOT_TTL" == "$WANT_TTL" && "$GOT_TTL" == "$HOT_UNTIL" ]]
expect $? "expiry is the hotUntil frozen at ingestion ($HOT_DAYS days)" "ttl $GOT_TTL, hotUntil $HOT_UNTIL, want $WANT_TTL"

# The evidence copy (ADR-0020): S3 replication copies the occurrence archive, usually within
# minutes, and the checker, run now, finds copying on and recent files copied.
if [[ "$EVIDENCE_COPY" == 1 ]]; then
  echo "--- evidence copy (ADR-0020)"
  COPY_DEADLINE=$((SECONDS + ${SMOKE_COPY_SECONDS:-900}))
  COPY_START=$SECONDS
  while :; do
    COPY_STATUS=$(aws s3api head-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" \
      --key "observations/${RECEIVED_AT:0:10}/$SRC_A/$OID/$INSTANCE.json" \
      --query ReplicationStatus --output text 2>/dev/null)
    [[ "$COPY_STATUS" == COMPLETED || "$COPY_STATUS" == FAILED ]] && break
    ((SECONDS >= COPY_DEADLINE)) && break
    sleep 10
  done
  check "occurrence archive copied to the evidence copy ($((SECONDS - COPY_START))s)" COMPLETED "${COPY_STATUS:-none}"
  COPY_CHECKER=$(output archive EvidenceCopyCheckFunctionName 2>/dev/null || true)
  if [[ -n "$COPY_CHECKER" && "$COPY_CHECKER" != None ]] &&
    aws lambda invoke --region "$REGION" --function-name "$COPY_CHECKER" --cli-read-timeout 630 \
      --payload '{}' --cli-binary-format raw-in-base64-out "$TMP/copy-check.json" >/dev/null 2>"$TMP/why"; then
    check "evidence copy checker finds copying on and recent files copied" true \
      "$(jq -r '.healthy // "error"' "$TMP/copy-check.json" 2>/dev/null)" "$(head -c 400 "$TMP/copy-check.json")"
  else
    check "evidence copy checker finds copying on and recent files copied" true unavailable \
      "checker ${COPY_CHECKER:-none}: $(head -c 300 "$TMP/why" 2>/dev/null)"
  fi
  check "evidence-copy-failed alarm is not firing" "OK INSUFFICIENT_DATA" \
    "$(aws cloudwatch describe-alarms --region "$REGION" --alarm-names "$PREFIX-$ENVIRONMENT-evidence-copy-failed" \
      --query 'MetricAlarms[0].StateValue' --output text 2>/dev/null)"
else
  echo "skip evidence copy: evidenceCopy is not enabled in $CONFIG"
fi

# The waits above (the evidence copy's up to 15 minutes) can outlast the collector token's
# 15-minute life, so the duplicate check and the timing use a fresh one.
TOKEN=$(token_for "$CLIENT_ID" "$CLIENT_SECRET")
[[ -n "$TOKEN" ]]
expect $? "a fresh collector token for the duplicate check and the timing"
check "same observation again is a duplicate (202)" 202 "$(ingest /v1/observations "$TMP/obs.json" "$TOKEN")" "$(body)"
jq -e '.duplicate == 1 and .accepted == 0' "$TMP/body" >/dev/null
expect $? "response reports duplicate"
LATENCY=$(ingest_latency 5)
if [[ "$LATENCY" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
  check "ingest latency measured" ok ok
  # One fixed line, so the runs against two deployments (before and after a change) can be
  # compared: grep both logs for it. Both runs must be from the same machine.
  echo "     ingest-latency-median-seconds=$LATENCY samples=5 (duplicate submissions, seen from this machine)"
else
  check "ingest latency measured" ok "$LATENCY"
fi

PROCESSING=$(configured_stack processing .processing.enabled WorkerFunctionName) || exit 2
if [[ -z "$PROCESSING" ]]; then
  echo "skip processing: stack $PREFIX-$ENVIRONMENT-processing is not deployed"
  todo_sweep_unavailable
  unfinished_unavailable
  sat_unavailable
else
  echo "--- processing: observations become assets (ADR-0017)"
  D=$(decision_of "$SRC_A" "$OID" "$INSTANCE") || D=""
  ASSET_A=$(jq -r 'select(.kind == "assigned") | .assetId' <<<"${D:-null}" 2>/dev/null)
  [[ -n "$ASSET_A" ]]
  expect $? "the worker assigned the observation to an asset" "${D:0:300}"
  check "the asset reads back with this run's observation as provenance" ok \
    "$(asset_where "$ASSET_A" "[.asset.attributes[] | .provenance.observationId? // empty] | index(\"$OID\") != null")" "$(body)"
  jq -e '.asset.attributes.deviceName.provenance | (.sourceId and .instance and .rule and .registryVersion and .mergeEngineVersion)' "$TMP/body" >/dev/null
  expect $? "provenance names the source, occurrence, rule and versions"

  I=$(submit "smoke-$RUN-new" ".identifiers[\"vm-id\"] = \"vm-smoke-$RUN\"") && D=$(decision_of "$SRC_A" "smoke-$RUN-new" "$I") || D=""
  jq -e --arg a "$ASSET_A" '.kind == "assigned" and .created == true and .assetId != $a' <<<"${D:-null}" >/dev/null 2>&1
  expect $? "a new vm-id creates a new asset" "${D:0:300}"

  # Change history (ADR-0017 section 8, #76): the new asset's first merge recorded its creation;
  # a changed value appends one entry; a report repeating the same values appends none.
  NEW_ASSET=$(jq -r 'select(.kind == "assigned") | .assetId' <<<"${D:-null}" 2>/dev/null)
  if [[ -n "$NEW_ASSET" ]]; then
    check "the new asset's history records its creation, from this run's report" ok \
      "$(changes_where "$NEW_ASSET" "(.changes | length) == 1 and .changes[0].created == true and .changes[0].kind == \"merge\"
        and ([.changes[0].fields[] | select(.field == \"deviceName\") | .after.provenance.observationId] == [\"smoke-$RUN-new\"])")" "$(body)"
    I=$(submit "smoke-$RUN-new2" ".identifiers[\"vm-id\"] = \"vm-smoke-$RUN\" | .attributes.cpuCount = 4") || I=""
    check "a changed value appends one entry, from 2 to 4, naming its report" ok \
      "$(changes_where "$NEW_ASSET" "(.changes | length) == 2 and .changes[0].mergeGen > .changes[1].mergeGen
        and (.changes[0].fields | length) == 1 and (.changes[0].fields[0] | .field == \"cpuCount\"
          and .before.value == 2 and .after.value == 4 and .after.provenance.observationId == \"smoke-$RUN-new2\")")" "$(body)"
    I=$(submit "smoke-$RUN-new3" ".identifiers[\"vm-id\"] = \"vm-smoke-$RUN\" | .attributes.cpuCount = 4") || I=""
    check "the asset is merged again from a report repeating the same values" ok \
      "$(asset_where "$NEW_ASSET" ".asset.attributes.cpuCount.provenance.observationId == \"smoke-$RUN-new3\"")" "$(body)"
    check "that repeat appends no entry to the history" 200 "$(admin GET "/v1/assets/$NEW_ASSET/changes")" "$(body)"
    jq -e '(.changes | length) == 2' "$TMP/body" >/dev/null
    expect $? "the history still holds two entries" "$(head -c 300 "$TMP/body")"
  fi

  I=$(submit "smoke-$RUN-b" ".identifiers = {\"vm-id\": \"vm-smoke-$RUN-b\", \"source-native-id\": \"nat-$RUN\"}") &&
    D=$(decision_of "$SRC_A" "smoke-$RUN-b" "$I") || D=""
  ASSET_B=$(jq -r 'select(.kind == "assigned") | .assetId' <<<"${D:-null}" 2>/dev/null)
  [[ -n "$ASSET_B" && "$ASSET_B" != "$ASSET_A" ]]
  expect $? "a second new asset holds a source-native id" "${D:0:300}"

  # Strong identifiers of two different assets on one observation: parked for a person, never merged.
  I=$(submit "smoke-$RUN-park" ".identifiers = {\"vm-id\": \"vm-smoke-0001\", \"source-native-id\": \"nat-$RUN\"}") &&
    D=$(decision_of "$SRC_A" "smoke-$RUN-park" "$I") || D=""
  jq -e '.kind == "parked"' <<<"${D:-null}" >/dev/null 2>&1
  expect $? "an observation naming two assets is parked, not merged" "${D:0:300}"
  if [[ -n "$D" ]]; then
    RECEIVED=$(jq -r .receivedAt <<<"$D")
    REVIEW_ID="R$(printf '["%s","%s","%s"]' "$SRC_A" "smoke-$RUN-park" "$I" | sha256sum | cut -c1-32)"
    aws dynamodb get-item --region "$REGION" --table-name "$CONTROL_TABLE" --consistent-read \
      --key "{\"pk\":{\"S\":\"REVIEW#${RECEIVED:0:7}\"},\"sk\":{\"S\":\"$RECEIVED#$REVIEW_ID\"}}" \
      --output json 2>/dev/null | jq -e '.Item.status.S == "open"' >/dev/null
    expect $? "the parked observation has an open review item"
    # The review queue's read routes (read-only, web-ui.md section 2). The list is read without
    # strong consistency, so give it a moment to show the item.
    settle "the review queue lists the parked observation first" 200 "" -- review_listed "$RECEIVED~$REVIEW_ID"
    check "the review item reads back through the API" 200 \
      "$(admin GET "/v1/review/$(jq -rn --arg s "$RECEIVED~$REVIEW_ID" '$s | @uri')")" "$(body)"
    jq -e --arg a "$ASSET_A" --arg b "$ASSET_B" '
      .item.reason == "ambiguous" and .item.status == "open" and .item.candidateCount == 2
      and ([.candidates[].assetId] | sort) == ([$a, $b] | sort)
      and ([.report.identifiers[].type] | sort) == ["source-native-id", "vm-id"]' "$TMP/body" >/dev/null
    expect $? "it names both candidate assets and shows the report's identifiers" "$(head -c 400 "$TMP/body")"
  fi

  check "the inventory list for virtual-system answers" 200 "$(admin GET '/v1/assets?type=virtual-system')" "$(body)"
  jq -e '.assets | length > 0' "$TMP/body" >/dev/null
  expect $? "the list holds assets"

  # The field index (data-model 6.5): the merge that published the smoke asset wrote its entries,
  # a low-variety field's in the shard its asset id picks.
  if [[ -n "$ASSET_A" && -n "$INVENTORY_TABLE" && "$INVENTORY_TABLE" != None ]]; then
    settle "the smoke asset's deviceName is in the field index" found "" -- \
      index_entry "IDX#virtual-system#deviceName" "=smoke-vm01#ASSET#$ASSET_A"
    SHARD=$((16#$(printf '%s' "$ASSET_A" | sha256sum | cut -c1-2) % 8))
    settle "its environment is in the field index, shard $SHARD" found "" -- \
      index_entry "IDX#virtual-system#environment#$SHARD" "=test#ASSET#$ASSET_A"
    settle "its pointOfContactEmail (confidential) is in the field index" found "" -- \
      index_entry "IDX#virtual-system#pointOfContactEmail" "=$SMOKE_EMAIL#ASSET#$ASSET_A"
  fi

  # Search (search part 3): filters and a sort on the asset list, read from the field index.
  if [[ -n "$ASSET_A" ]]; then
    found_a() { jq -e --arg a "$ASSET_A" '[.assets[].assetId] | index($a) != null' "$TMP/body" >/dev/null; }
    check "a search by deviceName answers" 200 \
      "$(admin GET '/v1/assets?type=virtual-system&where=deviceName:equals:smoke-vm01')" "$(body)"
    found_a
    expect $? "it finds the smoke asset" "$(head -c 300 "$TMP/body")"
    check "a search by the start of a deviceName, in capitals, answers" 200 \
      "$(admin GET '/v1/assets?type=virtual-system&where=deviceName:startsWith:SMOKE-VM0')" "$(body)"
    found_a
    expect $? "it finds the smoke asset too" "$(head -c 300 "$TMP/body")"
    check "a search on a sharded field and a prefix answers" 200 \
      "$(admin GET '/v1/assets?type=virtual-system&where=environment:equals:test&where=deviceName:startsWith:smoke-')" "$(body)"
    found_a
    expect $? "it finds the smoke asset, every filter applied" "$(head -c 300 "$TMP/body")"
    # A sharded field alone walks all eight of its partitions; follow the pages until the smoke
    # asset turns up (dev holds a few thousand assets, so this ends well inside the bound).
    query='/v1/assets?type=virtual-system&where=environment:equals:test&limit=100'
    code=$(admin GET "$query")
    pages=1
    while [[ "$code" == 200 ]] && ! found_a && ((pages < 40)); do
      next=$(jq -r '.nextCursor // empty' "$TMP/body")
      [[ -n "$next" ]] || break
      code=$(admin GET "$query&cursor=$(jq -rn --arg c "$next" '$c | @uri')")
      pages=$((pages + 1))
    done
    check "a search on a sharded field alone answers, page by page" 200 "$code" "$(body)"
    found_a
    expect $? "it finds the smoke asset across the shards ($pages page(s))" "$(head -c 300 "$TMP/body")"
    for order in asc desc; do
      check "the list sorted by deviceName ($order) answers" 200 \
        "$(admin GET "/v1/assets?type=virtual-system&sort=deviceName&order=$order&limit=50")" "$(body)"
      jq -e --arg o "$order" '[.assets[].attributes.deviceName.value // empty | ascii_downcase] as $v
        | ($v | length) > 1 and $v == (if $o == "asc" then ($v | sort) else ($v | sort | reverse) end)' \
        "$TMP/body" >/dev/null
      expect $? "its names are in $order order" "$(head -c 300 "$TMP/body")"
    done
    # The IAM path carries the administrator's clearance (ADR-0012), by default above confidential:
    # it may search the field. The index is read eventually consistent, so wait for the asset.
    query="/v1/assets?type=virtual-system&where=pointOfContactEmail:equals:$(jq -rn --arg e "$SMOKE_EMAIL" '$e | @uri')"
    if [[ $(ceiling_of administrator) == internal ]]; then
      check "an IAM search on pointOfContactEmail is refused (administrator ceiling internal)" 403 \
        "$(admin GET "$query")" "$(body)"
    else
      settle "an IAM search on pointOfContactEmail (confidential) finds the smoke asset" found "" -- \
        admin_found "$query"
    fi
    check "a sort on a field that is not sortable is refused" 400 \
      "$(admin GET '/v1/assets?type=virtual-system&sort=environment')" "$(body)"
  fi

  # The re-merge pass (ADR-0017 section 7). The deploy that adds its index leaves DynamoDB
  # building it; wait for that once. Then re-saving a source changes the rules without a new
  # report, and one run on demand must merge the smoke asset under the new registry version.
  # The processing stack is deployed (checked above), and it always names its re-merge function:
  # a failed lookup stops the run, and a missing name fails a check, rather than skipping these.
  REMERGE=$(remerge_function) || exit 2
  [[ -n "$REMERGE" ]] && found=yes || found=no
  check "the processing stack names its re-merge function" yes "$found"
  if [[ -n "$REMERGE" && "$REMERGE" != None && -n "$ASSET_A" ]]; then
    status=$(index_status)
    deadline=$((SECONDS + ${SMOKE_INDEX_SECONDS:-1800}))
    [[ "$status" != ACTIVE ]] && echo "     waiting for the byHead index to finish building ($status)"
    while [[ "$status" != ACTIVE ]] && ((SECONDS < deadline)); do
      sleep 15
      status=$(index_status)
    done
    check "the byHead index is built" ACTIVE "$status"
    settle "the smoke asset's head is in the byHead index" found "" -- head_indexed "$ASSET_A"
    check "re-save source $SRC_A: new rules, and no new report" 200 \
      "$(admin PUT "/v1/sources/$SRC_A" "$(source_json "$SRC_A" true)")" "$(body)"
    REGISTRY=$(jq -r '.registryVersion // empty' "$TMP/body")
    # A run cut short by its budget is continued; the merges are counted across the runs.
    R=""
    MERGED=0
    for _ in 1 2 3; do
      R=$(remerge_run) || { R=""; break; }
      n=$(jq -r '.merged' <<<"$R" 2>/dev/null)
      [[ "$n" =~ ^[0-9]+$ ]] && MERGED=$((MERGED + n))
      [[ $(jq -r .passes <<<"$R") != 0 ]] && break
    done
    jq -e --argjson m "$MERGED" '.passes >= 1 and .failed == 0 and $m >= 1' <<<"${R:-null}" >/dev/null 2>&1
    expect $? "the re-merge pass merges the stale records, with no failures" \
      "${R:0:300}$(head -c 300 "$TMP/remerge.err" 2>/dev/null)"
    [[ -n "$R" ]] && echo "     re-merge: $(jq -c '{passes, clean, scanned, merged, blocked, failed}' <<<"$R")"
    check "the smoke asset is merged under the new registry version" ok \
      "$(asset_where "$ASSET_A" ".asset.attributes.deviceName.provenance.registryVersion == \"$REGISTRY\"")" "$(body)"
  fi

  # CSV export (requirements 11.1): the gateway passes the compressed file through unchanged,
  # the file holds the smoke asset's row, and the IAM path may export a confidential field.
  if [[ -n "$ASSET_A" ]]; then
    sleep 1
    check "the CSV export of virtual-system downloads" 200 \
      "$(export_csv 'type=virtual-system&columns=deviceName,cpuCount&header=name')" "$(redact < "$TMP/export.csv")"
    grep -qi '^content-encoding: gzip' "$TMP/export.h" && grep -qi '^content-type: text/csv' "$TMP/export.h" &&
      grep -qi '^content-disposition: attachment; filename="muster-virtual-system-' "$TMP/export.h"
    expect $? "it arrives as a compressed CSV attachment" "$(tr -d '\r' < "$TMP/export.h" | grep -i '^content-' | tr '\n' ' ')"
    [[ "$(head -1 "$TMP/export.csv" | tr -d '\r')" == $'\xef\xbb\xbf"assetId","assetType","deviceName","cpuCount"' ]]
    expect $? "it starts with a byte-order mark and the chosen columns" "$(head -1 "$TMP/export.csv" | od -c | head -2)"
    grep -qF "\"$ASSET_A\",\"virtual-system\",\"smoke-vm01\",\"2\"" "$TMP/export.csv"
    expect $? "it holds the smoke asset's row" "$(grep -F "$ASSET_A" "$TMP/export.csv" | head -1 | tr -d '\000-\011\013-\037\177')"
    sleep 1
    if [[ $(ceiling_of administrator) == internal ]]; then
      check "the IAM export refuses pointOfContactEmail (administrator ceiling internal)" 403 \
        "$(export_csv 'type=virtual-system&columns=pointOfContactEmail')" "$(redact < "$TMP/export.csv")"
    else
      check "the IAM export of pointOfContactEmail (confidential) downloads" 200 \
        "$(export_csv 'type=virtual-system&columns=pointOfContactEmail&header=name')" "$(redact < "$TMP/export.csv")"
      grep -qF "\"$ASSET_A\",\"virtual-system\",\"$SMOKE_EMAIL\"" "$TMP/export.csv"
      expect $? "it holds the smoke asset's pointOfContactEmail" \
        "$(grep -F "$ASSET_A" "$TMP/export.csv" | head -1 | tr -d '\000-\011\013-\037\177')"
    fi
  fi

  # Field clearance per role (ADR-0012), with the temporary users from the sign-in section.
  if [[ -n "$ASSET_A" && -n "$TEST_CLIENT" && "${PEOPLE_OK:-0}" == 1 ]]; then
    echo "--- field clearance per role"
    clearance_check
  elif [[ -n "$ASSET_A" ]]; then
    echo "SKIPPED: field clearance per role needs the test sign-in client"
  fi

  if [[ "${SMOKE_TODO_SWEEP:-}" == 1 ]]; then
    todo_sweep_check
    # The test waits past the collector token's 15-minute lifetime; the checks after it need a
    # live one.
    TOKEN=$(token_for "$CLIENT_ID" "$CLIENT_SECRET")
    [[ -n "$TOKEN" ]]
    expect $? "a fresh collector token after the to-do sweep test"
  else
    echo "     (the to-do sweep's live test runs with make smoke-todo-sweep)"
  fi
  if [[ "${SMOKE_UNFINISHED:-}" == 1 ]]; then
    unfinished_check
    # The test outlasts the collector token's 15-minute lifetime too.
    TOKEN=$(token_for "$CLIENT_ID" "$CLIENT_SECRET")
    [[ -n "$TOKEN" ]]
    expect $? "a fresh collector token after the unfinished-work test"
  else
    echo "     (the decision-archive and projection sweeps' live test runs with make smoke-unfinished)"
  fi
  if [[ "${SMOKE_SATURATION:-}" == 1 ]]; then
    saturation_check
    # The test runs for over an hour; the checks after it need a live collector token.
    TOKEN=$(token_for "$CLIENT_ID" "$CLIENT_SECRET")
    [[ -n "$TOKEN" ]]
    expect $? "a fresh collector token after the saturation test"
  else
    echo "     (the saturated-consumer live test runs with make smoke-saturation, in a temporary deployment)"
  fi
fi

observation "$SRC_A" "smoke-$RUN-bad" '.attributes.cpuCount = 0 | .attributes.environment = "bogus"' > "$TMP/bad.json"
check "invalid observation is rejected (400)" 400 "$(ingest /v1/observations "$TMP/bad.json" "$TOKEN")" "$(body)"
jq -e '[.results[0].problems[].path] | (index("attributes.cpuCount") != null and index("attributes.environment") != null)' \
  "$TMP/body" >/dev/null
expect $? "rejection names both bad fields"

observation "$SRC_A" "smoke-$RUN-many" \
  '.identifiers = ([range(25)] | map({key: "smoke-ident-\(.)", value: "v"}) | from_entries)' > "$TMP/many.json"
check "observation with 25 identifiers is rejected (400)" 400 "$(ingest /v1/observations "$TMP/many.json" "$TOKEN")" "$(body)"
jq -e '[.results[0].problems[] | select(.path == "identifiers" and (.message | test("at most 24")))] | length == 1' \
  "$TMP/body" >/dev/null
expect $? "rejection says at most 24 identifiers"

jq -cs . <(observation "$SRC_A" "smoke-$RUN-b1") <(observation "$SRC_A" "smoke-$RUN-b2" '.attributes.cpuCount = 0') > "$TMP/batch.json"
check "mixed batch is partly accepted (200)" 200 "$(ingest /v1/observations/batch "$TMP/batch.json" "$TOKEN")" "$(body)"
jq -e '.accepted == 1 and .rejected == 1' "$TMP/body" >/dev/null
expect $? "batch reports 1 accepted, 1 rejected"

per_item_batch "$SRC_A" "smoke-$RUN-each" > "$TMP/each.json"
check "batch with a clock ahead and an inexact number is partly accepted (200)" 200 \
  "$(ingest /v1/observations/batch "$TMP/each.json" "$TOKEN")" "$(body)"
check "each of the two is refused on its own, by its rule" ok "$(per_item_verdict "$TMP/body")" "$(body)"
# The stored-size bound's near-limit pair needs an asset type with about 250 object fields, which
# the example schema does not have and a smoke run must not activate on a shared deployment.
echo "     (the stored-size bound is tested offline in backend/test/ingest.test.ts)"

jq -cn --arg s "$SRC_A" '[range(501) | {sourceId: $s}]' > "$TMP/big.json"
check "batch of 501 is too large (413)" 413 "$(ingest /v1/observations/batch "$TMP/big.json" "$TOKEN")" "$(body)"
check "batch body that is not an array is 400" 400 "$(ingest /v1/observations/batch "$TMP/obs.json" "$TOKEN")" "$(body)"

settle "observation for a source outside the collector's scope is 403" 403 "may not submit" -- next_obs "$SRC_B"

echo "--- collector and source changes take effect"
check "re-scope collector to $SRC_B" 200 \
  "$(admin PUT "/v1/collectors/$COLLECTOR" "{\"sourceIds\":[\"$SRC_B\"]}")" "$(body)"
settle "observation for $SRC_B is now accepted" 202 "" -- next_obs "$SRC_B"
settle "observation for $SRC_A is now refused (scope)" 403 "may not submit" -- next_obs "$SRC_A"
check "disable source $SRC_B" 200 "$(admin PUT "/v1/sources/$SRC_B" "$(source_json "$SRC_B" false)")" "$(body)"
settle "observation for a disabled source is refused" 403 "is disabled" -- next_obs "$SRC_B"
check "re-enable source $SRC_B" 200 "$(admin PUT "/v1/sources/$SRC_B" "$(source_json "$SRC_B" true)")" "$(body)"
settle "observation for the re-enabled source is accepted" 202 "" -- next_obs "$SRC_B"
if [[ -n "${ASSET_A:-}" ]]; then
  check "the asset now merges views from both smoke sources" ok \
    "$(asset_where "$ASSET_A" "[.asset.sources[].sourceId] | (index(\"$SRC_A\") != null and index(\"$SRC_B\") != null)")" "$(body)"
fi
check "disable collector" 200 "$(admin PUT "/v1/collectors/$COLLECTOR" '{"enabled":false}')" "$(body)"
# Ingest reads the collector strongly and the gateway keeps no authorizer cache, so the very next
# request is refused, with a token still within its life: one attempt, no retry.
DISABLED_CODE=$(next_obs "$SRC_B")
[[ "$DISABLED_CODE" == 403 ]] && ! error_is "collector is disabled" && DISABLED_CODE="403 (other reason)"
check "first observation after disabling the collector is refused" 403 "$DISABLED_CODE" "$(body)"

echo "--- revocation"
check "delete collector" 204 "$(admin DELETE "/v1/collectors/$COLLECTOR")" "$(body)"
settle "delete it again is 404" 404 "" -- admin DELETE "/v1/collectors/$COLLECTOR" && COLLECTOR_PENDING=0
settle "collector is gone from the list" gone "" -- absent
settle "Cognito refuses the deleted collector's credentials" refused "" -- token_refused
check "deleted collector's existing token is refused" 403 "$(ingest /v1/observations "$TMP/obs.json" "$TOKEN")" "$(body)"

echo "--- the access log names who made each request"
# access_line REQUEST-ID: that request's access log lines into $TMP/access-line, waiting up to 2
# minutes for log delivery. The look-back starts 5 minutes before the run, in case this machine's
# clock is ahead; the request id picks the line. JSON output, because with text output the CLI
# applies the query to each page of results and prints None for every empty page.
access_line() {
  local i msg
  request_id_ok "$1" || { echo bad-request-id; return; }
  for i in {1..13}; do
    msg=$(aws logs filter-log-events --region "$REGION" --log-group-name "$(log_group api-access)" \
      --start-time "$ACCESS_FROM_MS" --filter-pattern "{ \$.requestId = \"$1\" }" \
      --query 'events[].message' --output json 2>/dev/null | jq -r '.[]' 2>/dev/null)
    if [[ -n "$msg" ]]; then
      printf '%s\n' "$msg" > "$TMP/access-line"
      echo found
      return
    fi
    [[ $i -lt 13 ]] && sleep 10
  done
  echo missing
}
# names REQUEST-ID FIELD EXPECTED: found, missing, or wrong; never the identity itself.
names() {
  local r
  r=$(access_line "$1")
  [[ $r == found ]] || { echo "$r"; return; }
  access_line_names "$1" "$2" "$3" "$TMP/access-line" && echo named || echo wrong
}
if [[ -n "$TEST_CLIENT" ]]; then
  check "the reader's list request names their Cognito id" named "$(names "${READER_REQUEST:-}" personId "${READER_SUB:-}")"
else
  echo "skip the reader's identity in the access log: it needs the test sign-in client"
fi
check "an IAM-signed request names this script's principal id" named "$(names "${IAM_REQUEST:-}" iamCaller "${IAM_CALLER:-}")"

echo "--- web interface (only when web.hosting is on)"
WEB=$(configured_stack web .web.hosting WebUrl) || exit 2
if [[ -z "$WEB" ]]; then
  echo "skip web interface: stack $PREFIX-$ENVIRONMENT-web is not deployed"
else
  SIGNIN=$(output ingestion PeopleSignInUrl) || die "cannot read PeopleSignInUrl"
  WEB_BUCKET=$(output web WebBucket) || die "cannot read WebBucket"
  code=$(curl -sS -o "$TMP/index.html" -D "$TMP/web-headers" -w '%{http_code}' "$WEB/")
  check "GET $WEB/ serves the interface" 200 "$code"
  grep -q '<div id="root">' "$TMP/index.html"
  expect $? "index.html is the Muster page"
  hdr() { tr -d '\r' < "$TMP/web-headers" | awk -v h="$1" 'index(tolower($0), tolower(h) ":") == 1 {sub(/^[^:]*: */, ""); print}'; }
  [[ "$(hdr content-security-policy)" == *"default-src 'none'"* && "$(hdr content-security-policy)" == *"script-src 'self'"* ]]
  expect $? "content security policy is strict" "$(hdr content-security-policy)"
  [[ "$(hdr content-security-policy)" != *unsafe-* ]]
  expect $? "content security policy allows no unsafe-inline or unsafe-eval"
  [[ "$(hdr strict-transport-security)" == *max-age=63072000* ]]
  expect $? "HSTS is two years" "$(hdr strict-transport-security)"
  [[ "$(hdr x-frame-options)" == DENY && "$(hdr x-content-type-options)" == nosniff ]]
  expect $? "the page cannot be framed or sniffed"
  [[ "$(hdr cache-control)" == no-cache ]]
  expect $? "browsers revalidate index.html on every load" "$(hdr cache-control)"
  check "plain http redirects to https" "301" \
    "$(curl -sS -o /dev/null -w '%{http_code}' "http://${WEB#https://}/")"
  code=$(curl -sS -o "$TMP/web-config.json" -w '%{http_code}' "$WEB/config.json")
  check "GET config.json" 200 "$code"
  jq -e --arg api "${API%/}" --arg c "$WEB_CLIENT" --arg s "$SIGNIN" \
    '.apiUrl == $api and .clientId == $c and .signInUrl == $s' "$TMP/web-config.json" >/dev/null
  expect $? "config.json names this API, sign-in domain and web client" "$(jq -c . "$TMP/web-config.json" 2>/dev/null)"
  ! jq -e 'tostring | test("(?i)secret")' "$TMP/web-config.json" >/dev/null
  expect $? "config.json holds no secret"
  check "the site bucket refuses direct reads" 403 \
    "$(curl -sS -o /dev/null -w '%{http_code}' "https://$WEB_BUCKET.s3.$REGION.amazonaws.com/index.html")"
  # Sign-in and the API accept a browser only from configured addresses (ADR-0016). These two
  # fail until the WebUrl is added to web.allowedOrigins, callbackUrls and logoutUrls.
  allow=$(curl -sS -o /dev/null -D - -X OPTIONS "${API%/}/v1/schema" -H "Origin: $WEB" \
    -H 'Access-Control-Request-Method: GET' -H 'Access-Control-Request-Headers: authorization' |
    tr -d '\r' | awk 'tolower($0) ~ /^access-control-allow-origin:/ {print $2}')
  check "the API accepts browser calls from the interface (CORS)" "$WEB" "${allow:-none}"
  loc=$(curl -sS -o /dev/null -w '%{redirect_url}' "$SIGNIN/oauth2/authorize?response_type=code&client_id=$WEB_CLIENT&redirect_uri=$WEB/&scope=openid&state=smoke&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256")
  [[ -n "$loc" && "$loc" != *error=* ]]
  expect $? "managed login accepts the interface's return address" "${loc:0:200}"
fi

if [[ -n "$PROBE" ]]; then
  echo "--- alarm publication test, afterwards"
  echo "info: $(probe_report "$PROBE")"
fi

echo
echo "smoke: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
