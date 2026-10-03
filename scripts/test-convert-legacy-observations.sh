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
    cp "$STUB_DIR/convert-legacy-muster-dev.state.json" "$STUB_DIR/state-during-$n.json" 2>/dev/null
    out="${@: -1}"
    if [[ -n "${STUB_FAIL:-}" && $n -eq ${STUB_FAIL} ]]; then echo '{"errorType":"Error","errorMessage":"boom"}' > "$out"; echo '{"FunctionError":"Unhandled"}'; exit 0; fi
    if [[ -n "${STUB_ERROR_ONCE:-}" && $n -eq 1 ]]; then
      echo '{"done":false,"cursor":{"pk":"e"},"error":"throttled","totals":{"scanned":1,"converted":1,"convertedPastTtl":0,"disappeared":0,"alreadyConverted":0},"deletedBeforeScan":"unknown"}' > "$out"; echo '{"StatusCode":200}'; exit 0
    fi
    if [[ -f "$STUB_DIR/request-$n.json" ]] && jq -e '.interrupted' "$STUB_DIR/request-$n.json" >/dev/null; then
      echo '{"done":true,"interrupted":true,"totals":{"scanned":3,"converted":3,"convertedPastTtl":1,"disappeared":0,"alreadyConverted":0},"deletedBeforeScan":"unknown"}' > "$out"; echo '{"StatusCode":200}'; exit 0
    fi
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
cd "$TMPD" # the script keeps its state file in the current directory
STATE="$TMPD/convert-legacy-muster-dev.state.json"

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

[[ ! -f "$STATE" ]] && ok "the state file is removed when the conversion finishes" || bad "state file left behind"
jq -e '.interrupted == true' "$TMPD/state-during-1.json" >/dev/null &&
  ok "while an invocation runs, the saved state already says interrupted (a killed runner is not a clean one)" ||
  bad "state during invocation: $(cat "$TMPD/state-during-1.json" 2>/dev/null)"

# A crash on the second invocation: progress is saved, marked interrupted, and a rerun resumes.
rm -f "$TMPD"/n "$TMPD"/request-*.json
out=$(STUB_FAIL=2 bash "$SCRIPT" "$TMPD/cfg.json" 3 2>&1); rc=$?
[[ $rc -eq 1 && "$out" == *"boom"* && "$out" == *"rerun to resume"* ]] && ok "a crashed invocation exits 1 and says how to resume" || bad "crash (rc=$rc): $out"
jq -e '.interrupted == true and .cursor == {"pk":"x"} and .totals.converted == 2 and .baseline == 3' "$STATE" >/dev/null &&
  ok "the saved state carries the cursor, the totals, and the interruption" || bad "state: $(cat "$STATE")"
out=$(bash "$SCRIPT" "$TMPD/cfg.json" 4 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"baseline 3, not 4"* ]] && ok "a different baseline on resume is refused" || bad "baseline conflict (rc=$rc)"
out=$(bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 0 && "$out" == *"resuming from"* && "$out" == *'"deletedBeforeScan": "unknown"'* && "$out" == *"died without reporting"* ]] &&
  ok "a rerun resumes and reports deletions as unknown" || bad "resume (rc=$rc): $out"
jq -e '.interrupted == true and .cursor == {"pk":"x"} and .baseline == 3' "$TMPD/request-3.json" >/dev/null &&
  ok "the resumed invocation sends the saved cursor, baseline, and interruption" || bad "resumed request: $(cat "$TMPD/request-3.json")"
[[ ! -f "$STATE" ]] && ok "the state file is removed after a resumed run finishes" || bad "state file left after resume"

# An invocation that reports an error is retried from its cursor, with its exact totals.
rm -f "$TMPD"/n "$TMPD"/request-*.json
out=$(STUB_ERROR_ONCE=1 bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 0 ]] && jq -e '.cursor == {"pk":"e"} and .totals.converted == 1' "$TMPD/request-2.json" >/dev/null &&
  ok "a reported error is retried from its cursor with its totals" || bad "retry (rc=$rc): $out"

printf 'not json' > "$STATE"
out=$(bash "$SCRIPT" "$TMPD/cfg.json" 2>&1); rc=$?
[[ $rc -eq 2 && "$out" == *"not a conversion state file"* ]] && ok "a corrupt state file is refused" || bad "corrupt state (rc=$rc)"
rm -f "$STATE"

[[ $fails -eq 0 ]] && echo "PASS convert-legacy-observations" || { echo "FAIL convert-legacy-observations ($fails)"; exit 1; }
