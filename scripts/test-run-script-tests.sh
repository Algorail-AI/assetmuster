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
[[ $rc -eq 1 && "$out" == *"2 of 3 test scripts passed. Failed, or did not finish:"$'\n'"  c.sh" && "$out" == *"c broke"* && "$out" == *"b two"* ]] &&
  ok "one that fails fails the whole, and is named; the others still run" || bad "a failure ($rc): $out"
run a.sh d.sh; [[ $rc -eq 1 && "$out" == *"  d.sh"* ]] && ok "so does one that is killed" || bad "killed ($rc): $out"
JOBS=1 run c.sh a.sh; [[ $rc -eq 1 && "$out" == *"a two"* ]] && ok "one at a time, a failure does not stop the rest" || bad "one job ($rc): $out"
run; [[ $rc -eq 2 ]] && ok "no tests at all is not a pass" || bad "no tests ($rc): $out"
run 'test-*.sh'; [[ $rc -eq 2 && "$out" == *"no test script"* ]] && ok "nor is a name that matches none" || bad "no match ($rc): $out"
# One killed while it printed never makes way for the others: they stop waiting for it.
make_test e.sh 'mkdir "$DIR/printing"; kill -KILL $PPID'
JOBS=2 run a.sh e.sh; [[ $rc -eq 1 && "$out" == *"a two"* && "$out" == *"  e.sh"* && "$out" != *"  a.sh"* ]] && ok "one killed while it printed does not hold up the rest" || bad "killed while printing ($rc): $out"
# However many processors the computer has, or when it does not say, four at a time at most.
mkdir "$TMPD/bin"
for n in 128 1 none; do
  printf '#!/usr/bin/env bash\n[[ %s != none ]] && echo %s\n' "$n" "$n" > "$TMPD/bin/getconf"; chmod +x "$TMPD/bin/getconf"
  PATH="$TMPD/bin:$PATH" run a.sh b.sh; [[ $rc -eq 0 ]] && ok "it runs on a computer with $n processors" || bad "$n processors ($rc): $out"
done
JOBS=0 run a.sh; [[ $rc -eq 2 ]] && ok "nor is no job to run them" || bad "no jobs ($rc): $out"

if [[ $fails -eq 0 ]]; then echo "PASS script test runner"; else echo "FAIL script test runner ($fails)"; exit 1; fi
