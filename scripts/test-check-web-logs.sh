#!/usr/bin/env bash
# Tests for scripts/check-web-logs.sh. Offline: aws, curl, sleep and the clock are stubs on PATH.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECK="$HERE/check-web-logs.sh"
TMPD="$(mktemp -d)" || { echo "test-check-web-logs: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMPD"' EXIT
[[ -n "$TMPD" && -d "$TMPD" && "$TMPD" != / ]] || exit 1 # never carry on with an empty or root path
# Real AWS settings never reach the stubs or their logs: every AWS_ variable is dropped here.
for v in $(compgen -e); do [[ $v == AWS_* ]] && unset "$v"; done
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

REAL_DATE=$(command -v date)
mkdir -p "$TMPD/bin" "$TMPD/s3"
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
if [[ "$*" == s3api* && "$*" != *"--expected-bucket-owner 111111111111"* ]]; then
  echo "$*" >> "$OWNERLESS_LOG"
fi
case "$*" in
  *get-caller-identity*) echo 111111111111 ;;
  *"OutputKey=='WebDistributionId'"*) echo E1EXAMPLE ;;
  *"OutputKey=='WebUrl'"*) echo https://d111111abcdef8.cloudfront.net ;;
  *"OutputKey=='WebLogBucket'"*) echo muster-dev-web-logs ;;
  *"OutputKey=='WebLogPrefix'"*) echo "${STUB_PREFIX-cloudfront-v2/}" ;;
  *"cloudfront get-distribution"*) printf '%s\t%s\n' "${STUB_STATUS:-Deployed}" "${STUB_LEGACY:-False}" ;;
  *list-objects-v2*)
    prefix=$(sed -E 's/.*--prefix ([^ ]+).*/\1/' <<< "$*")
    (cd "$STUB_S3" && find . -type f | sed 's#^\./##' | grep -F "$prefix" | grep "^$prefix" | paste -sd '\t' -) ;;
  *get-object*)
    key=$(sed -E 's/.*--key ([^ ]+).*/\1/' <<< "$*"); out=${*: -1}
    [[ -f "$STUB_S3/$key" ]] || exit 254
    cp "$STUB_S3/$key" "$out"; echo '{}' ;;
  *) echo "unexpected aws $*" >&2; exit 99 ;;
esac
EOF
cat > "$TMPD/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "CURL $*" >> "$AWS_LOG"
[[ -n "${STUB_CURL_FAIL:-}" ]] && exit 6
code="" state="" referer="" cookie=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) { printf 'HTTP/2 200\r\n'; [[ -n "${STUB_NO_ID:-}" ]] || printf 'x-amz-cf-id: %s\r\n' "$STUB_REQ_ID"; } > "$2" ;;
    "Referer: "*) referer=${1##*/} ;;
    "Cookie: "*) cookie=${1#*=} ;;
    https://*) code=$(sed -E 's/.*code=([^&]*).*/\1/' <<< "$1"); state=${1##*state=} ;;
  esac
  shift
done
# What the probe sent, for a stubbed log file that leaks one of them.
export PROBE_VALUES="$code $state $referer $cookie"
# CloudFront writes the record after the answer: the stubbed log file appears now.
[[ -n "${STUB_RECORD:-}" ]] && { mkdir -p "$(dirname "$STUB_S3/$STUB_RECORD")"; bash "$STUB_MAKE" > "$STUB_S3/$STUB_RECORD"; }
exit 0
EOF
# The clock: sleep moves it forward instead of waiting.
cat > "$TMPD/bin/sleep" <<'EOF'
#!/usr/bin/env bash
echo $(($(cat "$CLOCK") + $1)) > "$CLOCK"
EOF
cat > "$TMPD/bin/date" <<EOF
#!/usr/bin/env bash
if [[ "\$*" == "-u +%s" ]]; then cat "\$CLOCK"; else exec "$REAL_DATE" "\$@"; fi
EOF
chmod +x "$TMPD/bin/"*
export PATH="$TMPD/bin:$PATH" AWS_LOG="$TMPD/aws.log" OWNERLESS_LOG="$TMPD/ownerless.log"
export STUB_S3="$TMPD/s3" CLOCK="$TMPD/clock" XDG_STATE_HOME="$TMPD/state"
export STUB_REQ_ID='AbCdEfGhIjKlMnOpQrStUvWxYz0123456789==' MUSTER_WEB_LOG_POLL_SECONDS=30
: > "$OWNERLESS_LOG"

KEPT='date time x-edge-location c-country c-ip c-port x-forwarded-for cs(User-Agent) cs-method cs(Host) x-host-header cs-uri-stem cs-protocol cs-protocol-version cs-bytes ssl-protocol ssl-cipher sc-status sc-bytes sc-content-type sc-content-len x-edge-result-type x-edge-response-result-type x-edge-detailed-result-type x-edge-request-id cache-behavior-path-pattern time-taken time-to-first-byte'
# A log file: the #Fields: line from STUB_FIELDS, one record of the request with a value per field,
# and the probe's code too when STUB_LEAK names it.
export STUB_MAKE="$TMPD/make-log.sh"
cat > "$STUB_MAKE" <<'EOF'
#!/usr/bin/env bash
echo '#Version: 1.0'
echo "#Fields: $STUB_FIELDS"
values=()
for f in $STUB_FIELDS; do
  case "$f" in
    x-edge-request-id) values+=("${STUB_RECORD_ID-$STUB_REQ_ID}") ;;
    'cs(User-Agent)') values+=("${STUB_AGENT:--}") ;;
    cs-uri-stem) values+=(/) ;;
    cs-uri-query) values+=("${STUB_QUERY:--}") ;;
    *) values+=(-) ;;
  esac
done
(IFS=$'\t'; echo "${values[*]}")
if [[ -n "${STUB_LEAK:-}" ]]; then
  read -r -a sent <<< "$PROBE_VALUES"
  echo "${sent[$STUB_LEAK]}"
fi
EOF

jq -n '{environment: "dev", namePrefix: "muster", account: "111111111111", region: "eu-west-1", logging: {retentionDays: 90}, web: {hosting: true}}' > "$TMPD/dev.json"
jq '.web.hosting = false' "$TMPD/dev.json" > "$TMPD/nohost.json"
jq '.account = "222222222222"' "$TMPD/dev.json" > "$TMPD/otheraccount.json"
jq '.logging.retentionDays = 2' "$TMPD/dev.json" > "$TMPD/short.json"
RECORD="cloudfront-v2/E1EXAMPLE/2026/12/11/22/E1EXAMPLE.2026-12-11-22.abcd1234.gz"

run() { # run ARGS... ; sets rc, out. Each run starts with an empty bucket and a fresh clock.
  : > "$AWS_LOG"; rm -rf "${STUB_S3:?}"/*; "$REAL_DATE" -u +%s > "$CLOCK"
  out=$("$CHECK" "$@" 2>&1 </dev/null); rc=$?
}
expect() { # expect NAME RC PATTERN
  if [[ $rc -eq $2 && "$out" =~ $3 ]]; then ok "$1"; else bad "$1 (rc=$rc): $out"; fi
}

# ---- The probe.
STUB_FIELDS=$KEPT STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "a record with the kept fields and no probe values passes" 0 "PASS: request $STUB_REQ_ID was logged"
grep -q 'CURL.*/?code=muster-probe-code-[0-9a-f]\{24\}&state=muster-probe-state-' "$AWS_LOG" &&
  grep -q 'CURL.*Referer: https://probe.example.com/muster-probe-referer-' "$AWS_LOG" &&
  grep -q 'CURL.*Cookie: muster_probe=muster-probe-cookie-' "$AWS_LOG" &&
  ok "the probe sends a code and state, a referrer and a cookie" || bad "the probe's request: $(grep CURL "$AWS_LOG")"
jq -e --arg id "$STUB_REQ_ID" '.requestId == $id and (.values | length) == 4 and (.at | type) == "number"
  and .account == "111111111111" and .region == "eu-west-1" and .distribution == "E1EXAMPLE"
  and .bucket == "muster-dev-web-logs" and .retentionDays == 90' \
  "$TMPD/state/muster/web-log-probe-muster-dev.json" > /dev/null && ok "the probe is saved for --legacy, with where it was sent" || bad "the saved probe"
[[ $(stat -c %a "$TMPD/state/muster") == 700 ]] && ok "the probe's folder is private" || bad "state folder mode"

STUB_FIELDS=$KEPT run "$TMPD/dev.json" --wait-minutes 1
expect "no record within the wait fails" 1 "no record of request $STUB_REQ_ID .* after 1 minutes"

STUB_LEGACY=True STUB_FIELDS=$KEPT STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "legacy logging still on fails before the probe" 1 "still has legacy logging on"
grep -q CURL "$AWS_LOG" && bad "a probe was sent with legacy logging on" || ok "no probe is sent while legacy logging is on"

STUB_STATUS=InProgress STUB_FIELDS=$KEPT STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "a distribution still deploying stops the check" 2 "is InProgress, not Deployed"

for leak in 0 1 2 3; do
  STUB_LEAK=$leak STUB_FIELDS=$KEPT STUB_RECORD=$RECORD run "$TMPD/dev.json"
  expect "a log file holding probe value $leak fails" 1 "holds a synthetic value the probe sent"
done

STUB_FIELDS="$KEPT cs-uri-query" STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "a record carrying the query string field fails" 1 "carry cs-uri-query"
STUB_FIELDS="$KEPT cs(Referer)" STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "a record carrying the referrer fails" 1 "carry cs\(Referer\)"
STUB_FIELDS="${KEPT/ c-country/}" STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "a record lacking a kept field fails" 1 "lack c-country"
STUB_FIELDS="$KEPT cs-new-field" STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "a record with a field CloudFront may add later fails" 1 "not kept ones: cs-new-field"
STUB_FIELDS="$KEPT date" STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "a record naming a field twice fails" 1 "name date more than once"

# A request ID can begin with a hyphen (about one in 64): it is text, never an option.
STUB_REQ_ID="-${STUB_REQ_ID#?}" STUB_FIELDS=$KEPT STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "a request ID beginning with a hyphen is found" 0 "PASS: request -"
# Only the request ID column counts: the ID elsewhere in a record is not the probe's record.
STUB_RECORD_ID=SomeOtherRequestId0123456789== STUB_AGENT="$STUB_REQ_ID" STUB_FIELDS=$KEPT STUB_RECORD=$RECORD \
  run "$TMPD/dev.json" --wait-minutes 1
expect "the request ID outside its column is not the record" 1 "no record of request"
jq '.logging.retentionDays = 1' "$TMPD/dev.json" > "$TMPD/oneday.json"
STUB_FIELDS=$KEPT STUB_RECORD=$RECORD run "$TMPD/oneday.json"
expect "a one-day retention says --legacy cannot be conclusive" 0 "cannot give a conclusive answer"
run "$TMPD/otheraccount.json"
expect "credentials for another account than the configuration's are refused" 2 "another account than"

# A gzip file, as CloudFront delivers.
cat > "$TMPD/make-gz.sh" <<EOF
#!/usr/bin/env bash
bash "$STUB_MAKE" | gzip -c
EOF
STUB_MAKE="$TMPD/make-gz.sh" STUB_FIELDS=$KEPT STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "a gzip log file is read" 0 "PASS"

STUB_NO_ID=1 STUB_FIELDS=$KEPT STUB_RECORD=$RECORD run "$TMPD/dev.json"
expect "an answer without a request ID stops the check" 2 "carried no CloudFront request ID"
STUB_CURL_FAIL=1 run "$TMPD/dev.json"
expect "an unreachable site stops the check" 2 "cannot load"
run "$TMPD/nohost.json"
expect "a deployment without web hosting is refused" 2 "does not host the web interface"
STUB_PREFIX='../x' run "$TMPD/dev.json"
expect "a malformed log prefix is refused" 2 "WebLogPrefix does not look like"
run "$TMPD/dev.json" --wait-minutes 0
expect "a zero wait is refused" 2 "--wait-minutes needs"

# ---- --legacy.
STATE="$TMPD/state/muster/web-log-probe-muster-dev.json"
save_probe() { # save_probe HOURS-AGO
  local at=$(($("$REAL_DATE" -u +%s) - $1 * 3600))
  jq -n --argjson at "$at" --arg id "$STUB_REQ_ID" --arg d "${2:-E1EXAMPLE}" --argjson r "${3:-90}" \
    '{at: $at, requestId: $id, values: ["muster-probe-code-1", "muster-probe-state-1", "muster-probe-referer-1", "muster-probe-cookie-1"],
      account: "111111111111", region: "eu-west-1", distribution: $d, bucket: "muster-dev-web-logs", retentionDays: $r}' > "$STATE"
  LEGACY_DAY=$("$REAL_DATE" -u -d "@$at" +%Y-%m-%d)
}
legacy_file() { # legacy_file CONTENT
  mkdir -p "$STUB_S3/cloudfront"
  printf '%s\n' "$1" | gzip -c > "$STUB_S3/cloudfront/E1EXAMPLE.$LEGACY_DAY-10.abcd.gz"
}
run_legacy() { # run_legacy [CONFIG]: like run, but keeps the bucket the test filled
  : > "$AWS_LOG"; "$REAL_DATE" -u +%s > "$CLOCK"
  out=$("$CHECK" "${1:-$TMPD/dev.json}" --legacy 2>&1 </dev/null); rc=$?
}

save_probe 2; rm -rf "${STUB_S3:?}"/*
run_legacy
expect "--legacy within 24 hours of the probe is refused" 2 "at least 24 hours after it"

save_probe 25; rm -rf "${STUB_S3:?}"/*; legacy_file "some other request"
run_legacy
expect "--legacy passes when no legacy file holds the probe" 0 "PASS: none of the 1 legacy log files"
grep -q -- "--prefix cloudfront/E1EXAMPLE.$LEGACY_DAY" "$AWS_LOG" && ok "--legacy lists the distribution's files by day" || bad "--legacy listing: $(cat "$AWS_LOG")"

save_probe 25; rm -rf "${STUB_S3:?}"/*; legacy_file "a record of $STUB_REQ_ID"
run_legacy
expect "--legacy fails when a legacy file holds the request ID" 1 "holds the probe"
save_probe 25; rm -rf "${STUB_S3:?}"/*; legacy_file "/?code=muster-probe-code-1"
run_legacy
expect "--legacy fails when a legacy file holds the code" 1 "holds the probe"

save_probe 25 E9OTHER; rm -rf "${STUB_S3:?}"/*
run_legacy
expect "--legacy for a probe sent to another distribution is refused" 2 "another distribution"
save_probe 49; rm -rf "${STUB_S3:?}"/*
run_legacy "$TMPD/short.json"
expect "--legacy after the bucket may have expired the files is inconclusive" 3 "INCONCLUSIVE: .* kept files only 2 days"
# Retention raised after the probe: the shorter, then in force, decides.
save_probe 49 E1EXAMPLE 2; rm -rf "${STUB_S3:?}"/*
run_legacy
expect "--legacy goes by the retention when the probe was sent, if shorter" 3 "kept files only 2 days"
save_probe 25; jq 'del(.retentionDays)' "$STATE" > "$STATE.x" && mv "$STATE.x" "$STATE"; rm -rf "${STUB_S3:?}"/*
run_legacy
expect "--legacy for a probe saved without its retention is inconclusive" 3 "does not record the log bucket's retention"
save_probe 47; rm -rf "${STUB_S3:?}"/*
run_legacy "$TMPD/short.json"
expect "--legacy inside the retention passes" 0 "PASS"

rm -f "$STATE"
run_legacy
expect "--legacy without a saved probe is refused" 2 "no saved probe"

# ---- Every S3 call names the bucket owner.
if [[ -s "$OWNERLESS_LOG" ]]; then bad "S3 calls without the owner: $(cat "$OWNERLESS_LOG")"; else ok "every S3 call names the bucket owner"; fi

echo
if [[ $fails -eq 0 ]]; then echo "test-check-web-logs: all passed"; else echo "test-check-web-logs: $fails failed"; exit 1; fi
