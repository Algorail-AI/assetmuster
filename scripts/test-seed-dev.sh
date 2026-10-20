#!/usr/bin/env bash
# Tests for scripts/seed-dev.sh. Offline: aws and curl are stubs on PATH.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/seed-dev.sh"
TMPD="$(mktemp -d)"; trap 'rm -rf "$TMPD"' EXIT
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
out=""; method=GET; url=""; data=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    -X) method=$2; shift 2 ;;
    --data|--data-binary|-d) data=$2; shift 2 ;;
    -K|-w|-H|--proto|--aws-sigv4) shift 2 ;;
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
    [[ -n "${STUB_NO_SECRET:-}" ]] && reply 201 '{}' || reply 201 '{"credentials":{"clientId":"c1","clientSecret":"s1"}}' ;;
  "DELETE "*/iam/v1/collectors/*) reply 204 '' ;;
  *oauth2/token) reply 200 '{"access_token":"t1"}' ;;
  "POST "*/v1/observations/batch)
    f=${data#@}; n=$(ls "$BATCHES" | wc -l); cp "$f" "$BATCHES/$n.json"
    count=$(jq length "$f")
    if [[ -n "${STUB_REJECT:-}" ]]; then reply 200 "{\"accepted\":0,\"duplicate\":0,\"rejected\":$count}"
    else reply 200 "{\"accepted\":$count,\"duplicate\":0,\"rejected\":0}"; fi ;;
  *) reply 404 '{}' ;;
esac
EOF
chmod +x "$TMPD/bin/"*
export PATH="$TMPD/bin:$PATH" CURL_LOG="$TMPD/curl.log" BATCHES="$TMPD/batches" AWS_ACCESS_KEY_ID=AKIDEXAMPLE AWS_SECRET_ACCESS_KEY=example
cfg() { jq -n --arg e "$1" '{namePrefix: "muster", environment: $e, region: "example-region-1", account: "123456789012"}' > "$TMPD/cfg.json"; }
run() { rm -f "$TMPD/batches/"*; : > "$CURL_LOG"; out=$(bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?; }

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
if command -v pnpm >/dev/null && [[ -f "$HERE/../config/example-schema.yaml" && -d "$HERE/../node_modules" ]]; then
  mkdir -p "$TMPD/sample"
  for f in "$TMPD"/first/*.json; do jq -c '.[0]' "$f" > "$TMPD/sample/$(basename "$f")"; done
  (cd "$HERE/.." && pnpm -s muster-config validate-observations --schema config/example-schema.yaml "$TMPD"/sample/*.json) > "$TMPD/valid.log" 2>&1 &&
    ok "the observations validate against the example schema" || bad "schema validation: $(grep -v ': valid' "$TMPD/valid.log" | head -3)"
fi

if [[ $fails -eq 0 ]]; then echo "PASS seed-dev"; else echo "FAIL seed-dev ($fails)"; exit 1; fi
