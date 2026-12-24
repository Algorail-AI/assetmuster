#!/usr/bin/env bash
# Run the operator scripts' tests side by side, one for each processor (at most 4, or JOBS).
#
#   scripts/run-script-tests.sh FILE...       `make test-hooks` names every scripts/test-*.sh
#
# Each test is a program of its own with its own temporary directory, so they do not depend on one
# another. A test's output is printed in one piece when it ends. NETWORK: no.
#
# Exit codes: 0 every test passed, 1 one failed or did not run, 2 usage or setup.
set -uo pipefail

[[ $# -gt 0 ]] || { echo "run-script-tests: no test scripts found" >&2; exit 2; }
for file in "$@"; do [[ -f "$file" ]] || { echo "run-script-tests: no test script $file" >&2; exit 2; }; done
if [[ -n "${JOBS:-}" ]]; then
  jobs=$JOBS
  [[ "$jobs" =~ ^[1-9][0-9]?$ ]] || { echo "run-script-tests: JOBS must be a number from 1 to 99" >&2; exit 2; }
else
  jobs=$(getconf _NPROCESSORS_ONLN 2>/dev/null) # four, unless the computer has fewer
  [[ "$jobs" =~ ^[123]$ ]] || jobs=4
fi
DIR=$(mktemp -d) && [[ -n "$DIR" && -d "$DIR" ]] || { echo "run-script-tests: cannot create a temporary directory" >&2; exit 2; }
trap 'rm -rf "$DIR"' EXIT
export DIR

# shellcheck disable=SC2317 # called through xargs
one() {
  local start=$SECONDS rc log
  log=$(mktemp "$DIR/log.XXXXXX") || exit 1
  bash "$1" > "$log" 2>&1 < /dev/null; rc=$?
  # One at a time, so that two tests' output is not mixed. One killed while it printed never makes
  # way, so nobody waits longer than printing can take.
  for _ in {1..50}; do mkdir "$DIR/printing" 2>/dev/null && break; sleep 0.1; done
  echo "--- $1 (exit $rc, $((SECONDS - start))s)"; cat "$log"
  echo "$rc $1" >> "$DIR/results"
  rmdir "$DIR/printing" 2>/dev/null
}
export -f one
# The largest files first: they tend to take longest, and a long one started last is waited for alone.
# (Each in a shell of its own under the one xargs starts: xargs gives up at once, leaving the others
# running, when a program it started is killed.)
# shellcheck disable=SC2012,SC2016 # the names are this repository's own; "$1" is for the inner shells
ls -S -- "$@" | tr '\n' '\0' | xargs -0 -n 1 -P "$jobs" bash -c 'bash -c "one \"\$1\"" one "$1" || exit 1' one

passed=$(grep -c '^0 ' "$DIR/results" 2>/dev/null) || passed=0
if [[ "$passed" -ne $# ]]; then
  echo "test-hooks: $passed of $# test scripts passed. Failed, or did not finish:" >&2
  for file in "$@"; do grep -qxF "0 $file" "$DIR/results" 2>/dev/null || echo "  $file" >&2; done
  exit 1
fi
echo "test-hooks: $# test script(s) passed"
