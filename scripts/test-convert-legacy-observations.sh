#!/usr/bin/env bash
# Tests for scripts/convert-legacy-observations.sh. Offline: aws is a stub that plays back a
# scripted sequence of conversion results.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/convert-legacy-observations.sh"
TMPD="$(mktemp -d)"; trap 'rm -rf "$TMPD"' EXIT
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

mkdir -p "$TMPD/bin"
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *get-caller-identity*) echo "123456789012" ;;
  *ConversionFunctionName*) echo "${STUB_FN-muster-dev-archiveconvert}" ;;
  *"lambda invoke"*)
    n=$(cat "$STUB_DIR/n" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$STUB_DIR/n"
    for a in "$@"; do [[ "$a" == file://* ]] && cp "${a#file://}" "$STUB_DIR/request-$n.json"; done
    out="${@: -1}"
    if [[ -n "${STUB_FAIL:-}" ]]; then echo '{"errorType":"Error","errorMessage":"boom"}' > "$out"; echo '{"FunctionError":"Unhandled"}'; exit 0; fi
    if [[ $n -lt 2 ]]; then
      echo '{"done":false,"cursor":{"pk":"x"},"totals":{"scanned":2,"converted":2,"convertedPastTtl":0,"disappeared":0,"alreadyConverted":0},"deletedBeforeScan":"unknown"}' > "$out"
    else
      echo '{"done":true,"totals":{"scanned":3,"converted":3,"convertedPastTtl":1,"disappeared":0,"alreadyConverted":0},"deletedBeforeScan":0}' > "$out"
    fi
    echo '{"StatusCode":200}' ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$TMPD/bin/aws"
export PATH="$TMPD/bin:$PATH" STUB_DIR="$TMPD"
printf '{"namePrefix":"muster","environment":"dev","region":"example-region-1","account":"123456789012"}\n' > "$TMPD/cfg.json"

bash -n "$SCRIPT" && ok "parses" || bad "syntax error"
out=$(bash "$SCRIPT" --help); rc=$?
[[ $rc -eq 0 && "$out" == *"legacy conversion"* ]] && ok "--help prints usage" || bad "--help (rc=$rc)"

out=$(bash "$SCRIPT" "$TMPD/cfg.json" abc 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"whole number"* ]] && ok "a non-numeric baseline is refused" || bad "baseline (rc=$rc)"

out=$(STUB_FN=None bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"legacyConversion to true"* ]] && ok "no deployed function is explained" || bad "no function (rc=$rc)"

rm -f "$TMPD"/n "$TMPD"/request-*.json
out=$(bash "$SCRIPT" "$TMPD/cfg.json" 3 2>&1); rc=$?
[[ $rc -eq 0 && "$out" == *'"converted": 3'* && "$out" == *'"deletedBeforeScan": 0'* ]] &&
  ok "loops until done and prints the report" || bad "loop (rc=$rc): $out"
jq -e '.baseline == 3 and (has("cursor") | not)' "$TMPD/request-1.json" >/dev/null &&
  ok "first invocation sends only the baseline" || bad "first request: $(cat "$TMPD/request-1.json")"
jq -e '.cursor == {"pk":"x"} and .totals.converted == 2 and .baseline == 3' "$TMPD/request-2.json" >/dev/null &&
  ok "next invocation passes back the cursor and totals" || bad "second request: $(cat "$TMPD/request-2.json")"

rm -f "$TMPD"/n
out=$(STUB_FAIL=1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 1 && "$out" == *"boom"* ]] && ok "a function error exits 1 with its message" || bad "function error (rc=$rc)"

[[ $fails -eq 0 ]] && echo "PASS convert-legacy-observations" || { echo "FAIL convert-legacy-observations ($fails)"; exit 1; }
