#!/usr/bin/env bash
# Tests for scripts/run-script-tests.sh: a test that fails, or does not run, fails the whole.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMPD="$(mktemp -d)" || { echo "test-run-script-tests: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMPD"' EXIT
fails=0
ok() { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails + 1)); }
make_test() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$TMPD/$1"; }
run() { out=$(cd "$TMPD" && bash "$HERE/run-script-tests.sh" "$@" 2>&1); rc=$?; }

make_test a.sh 'echo "a one"; sleep 0.3; echo "a two"'
make_test b.sh 'echo "b one"; sleep 0.3; echo "b two"'
make_test c.sh 'echo "c broke"; exit 3'
make_test d.sh 'kill -KILL $$'
run a.sh b.sh
[[ $rc -eq 0 && "$out" == *"2 test script(s) passed"* && "$out" == *$'a one\na two'* && "$out" == *$'b one\nb two'* ]] &&
  ok "every test runs, and each one's output is in one piece" || bad "two tests ($rc): $out"
run a.sh c.sh b.sh
[[ $rc -eq 1 && "$out" == *"2 of 3 test scripts passed. Failed:"*"  c.sh"* && "$out" == *"c broke"* && "$out" == *"b two"* ]] &&
  ok "one that fails fails the whole, and is named; the others still run" || bad "a failure ($rc): $out"
run a.sh d.sh; [[ $rc -eq 1 && "$out" == *"  d.sh"* ]] && ok "so does one that is killed" || bad "killed ($rc): $out"
JOBS=1 run c.sh a.sh; [[ $rc -eq 1 && "$out" == *"a two"* ]] && ok "one at a time, a failure does not stop the rest" || bad "one job ($rc): $out"
run; [[ $rc -eq 2 ]] && ok "no tests at all is not a pass" || bad "no tests ($rc): $out"
run 'test-*.sh'; [[ $rc -eq 2 && "$out" == *"no test script"* ]] && ok "nor is a name that matches none" || bad "no match ($rc): $out"
JOBS=0 run a.sh; [[ $rc -eq 2 ]] && ok "nor is no job to run them" || bad "no jobs ($rc): $out"

if [[ $fails -eq 0 ]]; then echo "PASS script test runner"; else echo "FAIL script test runner ($fails)"; exit 1; fi
