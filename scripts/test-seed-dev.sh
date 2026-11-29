#!/usr/bin/env bash
# Tests for scripts/seed-dev.sh. Offline: aws and curl are stubs on PATH.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/seed-dev.sh"
TMPD="$(mktemp -d)" || { echo "test-seed-dev: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMPD"' EXIT
[[ -n "$TMPD" && -d "$TMPD" && "$TMPD" != / ]] || exit 1 # never carry on with an empty or root path
# Real AWS settings never reach the stubs or their logs: every AWS_ variable is dropped here.
for v in $(compgen -e); do [[ $v == AWS_* ]] && unset "$v"; done
# Nor do the AWS config and credentials files or the instance role: a call a stub misses fails.
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

mkdir -p "$TMPD/bin" "$TMPD/batches"
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *get-caller-identity*) echo "${STUB_ACCOUNT:-123456789012}" ;;
  *ApiUrl*) echo "https://api.example.com/" ;;
  *TokenUrl*) echo "https://auth.example.com/oauth2/token" ;;
  *IngestScope*) echo "muster-ingest/observations:write" ;;
  *) exit 0 ;;
esac
EOF
# curl: the admin API, the token endpoint and the batch endpoint. Each batch is kept for checks.
cat > "$TMPD/bin/curl" <<'EOF'
#!/usr/bin/env bash
out=""; method=GET; url=""; data=""; kfile=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    -X) method=$2; shift 2 ;;
    --data|--data-binary|-d) data=$2; shift 2 ;;
    -K) kfile=$2; shift 2 ;;
    -w|-H|--proto|--aws-sigv4) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
echo "$method $url" >> "$CURL_LOG"
reply() { if [[ -n "$out" ]]; then printf '%s' "$2" > "$out"; printf '%s' "$1"; else printf '%s' "$2"; fi; }
case "$method $url" in
  "GET "*/iam/v1/schema) reply 200 '{"assetTypes":[{"name":"virtual-system"},{"name":"physical-system"},{"name":"cloud-resource"},{"name":"network-device"},{"name":"container"},{"name":"specialized-equipment"}]}' ;;
  "PUT "*/iam/v1/sources/*) reply 200 '{}' ;;
  "POST "*/iam/v1/collectors) [[ -n "${STUB_CONFLICT:-}" ]] && { reply 409 '{}'; exit 0; }
    # A supplied answer is passed through exactly as given.
    creds='{"credentials":{"clientId":"c1","clientSecret":"s1"}}'
    [[ -n "${STUB_CREDENTIALS:-}" ]] && creds=$STUB_CREDENTIALS
    [[ -n "${STUB_NO_SECRET:-}" ]] && reply 201 '{}' || reply 201 "$creds" ;;
  "DELETE "*/iam/v1/collectors/*) reply 204 '' ;;
  *oauth2/token) n=$(($(cat "$TOKEN_CALLS" 2>/dev/null || echo 0) + 1)); echo "$n" > "$TOKEN_CALLS"
    [[ -n "${STUB_TOKEN_ONCE:-}" && $n -gt 1 ]] && { reply 400 '{"error":"invalid_client"}'; exit 0; }
    [[ -n "${STUB_TOKEN_BODY:-}" ]] && { reply "${STUB_TOKEN_CODE:-200}" "$STUB_TOKEN_BODY"; exit 0; }
    reply 200 '{"access_token":"t1"}' ;;
  "POST "*/v1/observations/batch)
    f=${data#@}; n=$(ls "$BATCHES" | wc -l); cp "$f" "$BATCHES/$n.json"
    { echo "--- batch $n"; [[ -n "$kfile" ]] && cat "$kfile"; } >> "$BATCH_AUTH"
    count=$(jq length "$f")
    if [[ -n "${STUB_COUNTS:-}" ]]; then reply 200 "$STUB_COUNTS"
    elif [[ -n "${STUB_SPELLING:-}" ]]; then reply 200 "{\"accepted\":$count$STUB_SPELLING,\"duplicate\":0,\"rejected\":0}"
    elif [[ -n "${STUB_REJECT:-}" ]]; then reply 200 "{\"accepted\":0,\"duplicate\":0,\"rejected\":$count}"
    else reply 200 "{\"accepted\":$count,\"duplicate\":0,\"rejected\":0}"; fi ;;
  *) reply 404 '{}' ;;
esac
EOF
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMPD/bin/sleep" # retries wait for nothing
chmod +x "$TMPD/bin/"*
export PATH="$TMPD/bin:$PATH" CURL_LOG="$TMPD/curl.log" BATCHES="$TMPD/batches" BATCH_AUTH="$TMPD/batch-auth.log" TOKEN_CALLS="$TMPD/token-calls" AWS_ACCESS_KEY_ID=AKIDEXAMPLE AWS_SECRET_ACCESS_KEY=example
cfg() { jq -n --arg e "$1" '{namePrefix: "muster", environment: $e, region: "example-region-1", account: "123456789012"}' > "$TMPD/cfg.json"; }
run() { rm -f "$TMPD/batches/"* "$TOKEN_CALLS"; : > "$CURL_LOG"; : > "$BATCH_AUTH"; out=$(bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?; }

bash -n "$SCRIPT" && ok "seed-dev.sh parses" || bad "seed-dev.sh syntax error"
out=$(bash "$SCRIPT" --help); [[ $? -eq 0 && "$out" == *"synthetic data set"* ]] && ok "--help prints usage" || bad "--help"
cfg prod; run; [[ $rc -eq 2 && "$out" == *"SEED_CONFIRM=prod"* && ! -s "$CURL_LOG" ]] && ok "refuses prod" || bad "prod ($rc)"
cfg dev; STUB_ACCOUNT=999999999999 run; [[ $rc -eq 2 && "$out" == *"999999999999"* && ! -s "$CURL_LOG" ]] && ok "refuses another account" || bad "account ($rc)"

cfg dev; run
[[ $rc -eq 0 && "$out" == *"21360 accepted"* ]] && ok "submits about 21,000 observations" || bad "full run ($rc): $(tail -3 <<<"$out")"
[[ $(grep -c 'PUT .*/iam/v1/sources/seed-' "$CURL_LOG") == 16 ]] && ok "creates the 16 sources" || bad "sources"
grep -q 'DELETE .*/iam/v1/collectors/seed-' "$CURL_LOG" && ok "deletes its collector afterwards" || bad "collector clean-up"
jq -s 'map(length) | max <= 100' "$TMPD"/batches/*.json | grep -q true && ok "batches hold at most 100 observations" || bad "batch size"
jq -s 'map(map(.sourceId) | unique | length == 1) | all' "$TMPD"/batches/*.json | grep -q true && ok "each batch is one source's" || bad "mixed batch"
ids=$(jq -r '.[].observationId' "$TMPD"/batches/*.json | sort)
[[ $(uniq -d <<<"$ids" | wc -l) == 0 ]] && ok "every observation id is unique" || bad "duplicate ids"
jq -s '[.[][].assetType] | unique' "$TMPD"/batches/*.json | jq -e 'length == 6' >/dev/null && ok "covers all six asset types" || bad "asset types"
cp -r "$TMPD/batches" "$TMPD/first"
run
diff -rq "$TMPD/first" "$TMPD/batches" >/dev/null && ok "a second run sends exactly the same observations" || bad "not repeatable"
STUB_NO_SECRET=1 run; [[ $rc -eq 2 && "$out" == *"without credentials"* ]] && grep -q 'DELETE .*/collectors/' "$CURL_LOG" &&
  ok "a collector registered without usable credentials is still deleted" || bad "no secret ($rc)"
STUB_CONFLICT=1 run; [[ $rc -eq 2 && "$out" == *"HTTP 409"* ]] && ! grep -q 'DELETE .*/collectors/' "$CURL_LOG" &&
  ok "a collector name already taken is never deleted" || bad "conflict ($rc)"
grep -oE 'POST [^ ]*/iam/v1/collectors' "$CURL_LOG" >/dev/null && ok "registers one collector" || bad "register"
STUB_REJECT=1 run; [[ $rc -eq 1 && "$out" == *"rejected"* ]] && grep -q 'DELETE .*/collectors/' "$CURL_LOG" &&
  ok "rejected observations fail the run, and the collector is still deleted" || bad "rejections ($rc)"
# Batches carry only the collector's bearer token. When the token cannot be renewed, the run stops
# before the next batch; AWS keys never stand in for it.
cfg dev; run
! grep -q 'AKIDEXAMPLE\|user = ' "$BATCH_AUTH" && grep -q 'Authorization: Bearer t1' "$BATCH_AUTH" &&
  ok "batches carry the collector token, never AWS keys" || bad "batch credentials: $(grep -v '^---' "$BATCH_AUTH" | sort -u | head -3)"
SEED_TOKEN_RENEW_SECONDS=0 STUB_TOKEN_ONCE=1 run
[[ $rc -eq 2 && "$out" == *"cannot renew the collector token"* ]] && [[ $(ls "$TMPD/batches" | wc -l) -eq 0 ]] &&
  ! grep -q 'AKIDEXAMPLE\|user = ' "$BATCH_AUTH" && grep -q 'DELETE .*/collectors/' "$CURL_LOG" &&
  ok "a token that cannot be renewed stops the run, with no batch sent without it" || bad "renewal failure ($rc): $(tail -2 <<<"$out")"
for counts in '{"accepted":"1+1","duplicate":0,"rejected":0}' '{}' '{"accepted":-1,"duplicate":0,"rejected":101}' '{"accepted":1.5,"duplicate":0,"rejected":0}' '{"accepted":1,"duplicate":0,"rejected":0}'; do
  STUB_COUNTS=$counts run
  [[ $rc -eq 1 && "$out" == *"does not account for its"* ]] && grep -q 'DELETE .*/collectors/' "$CURL_LOG" &&
    ok "a batch answer of $counts is not believed" || bad "counts $counts ($rc): $(tail -2 <<<"$out")"
done
# A token is only what a 200 answer gives as a string of token characters: anything else means
# no token, and no batch is sent.
for body in '{"access_token":42}' '{"access_token":"t1\"\noutput = /tmp/x"}' '{"access_token":""}' '{}' \
            '{"access_token":"t1\n"}' '{"access_token":"t1\n\n"}' '{"access_token":"t=1"}' \
            '{"access_token":"t1"} {"access_token":"t2"}'; do
  STUB_TOKEN_BODY=$body run
  [[ $rc -eq 2 && "$out" == *"no token for the new collector"* && $(ls "$TMPD/batches" | wc -l) -eq 0 ]] &&
    ok "a token answer of $body is not a token" || bad "token $body ($rc): $(tail -1 <<<"$out")"
done
STUB_CREDENTIALS='{"credentials":{"clientId":"c1","clientSecret":"s1"}} {"credentials":{"clientId":"c2","clientSecret":"s2"}}' run
[[ $rc -eq 2 && "$out" == *"without credentials"* ]] && grep -q 'DELETE .*/collectors/' "$CURL_LOG" &&
  ok "a registration answer holding two objects gives no credentials" || bad "two credential objects ($rc)"
STUB_TOKEN_BODY='{"access_token":"t1"}' STUB_TOKEN_CODE=500 run
[[ $rc -eq 2 && $(ls "$TMPD/batches" | wc -l) -eq 0 ]] && ok "a token from a failed request is not used" || bad "token on HTTP 500 ($rc)"
# Counts spelled 100.0 or 1e2 are the same whole numbers, and reach the totals as plain integers.
for spelling in .0 e0; do
  STUB_SPELLING=$spelling run
  [[ $rc -eq 0 && "$out" == *"21360 accepted"* ]] && ok "counts spelled like 37$spelling add up" || bad "spelling $spelling ($rc): $(tail -2 <<<"$out")"
done
if command -v pnpm >/dev/null && [[ -f "$HERE/../config/example-schema.yaml" && -d "$HERE/../node_modules" ]]; then
  mkdir -p "$TMPD/sample"
  for f in "$TMPD"/first/*.json; do jq -c '.[0]' "$f" > "$TMPD/sample/$(basename "$f")"; done
  (cd "$HERE/.." && pnpm -s muster-config validate-observations --schema config/example-schema.yaml "$TMPD"/sample/*.json) > "$TMPD/valid.log" 2>&1 &&
    ok "the observations validate against the example schema" || bad "schema validation: $(grep -v ': valid' "$TMPD/valid.log" | head -3)"
fi

if [[ $fails -eq 0 ]]; then echo "PASS seed-dev"; else echo "FAIL seed-dev ($fails)"; exit 1; fi
