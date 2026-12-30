#!/usr/bin/env bash
# Tests that the script tests themselves are safe to run anywhere:
#   1. every temporary directory a script or test makes is checked, so a failed mktemp stops it
#      instead of leaving an empty path that later commands would treat as /;
#   2. the offline tests use none of the developer's AWS settings: run with fake inherited keys,
#      the smoke test still sees only its own test values.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

# 1a. Every `$(mktemp -d)` assignment is followed on its line by a stop on failure.
# The stop must really stop: "|| exit" or "|| die" on the same line, not merely a message.
unchecked=$(grep -n -E '=\$?\(?"?\$\(mktemp -d\)' "$ROOT"/scripts/*.sh "$ROOT"/scripts/test-stubs/*.sh "$ROOT"/scripts/claude-hooks/*.sh "$ROOT"/Makefile |
  grep -v -E '\|\|.*\b(exit|die)\b' || true)
if [[ -z "$unchecked" ]]; then ok "every mktemp -d is checked"
else
  # Stop here: running a test whose allocation is unchecked with a failing TMPDIR is exactly the
  # destructive case (an empty path where the directory should be).
  bad "unchecked mktemp: $unchecked"
  echo "FAIL hermetic (stopped before running any test with a failing TMPDIR)"; exit 1
fi
# 1b. With a temporary directory that cannot be made, every test that makes one stops (some run
# a few checks first that need none) and fails, rather than carrying on with an empty path.
for t in "$HERE"/test-*.sh "$HERE"/claude-hooks/test-*.sh; do
  [[ "$t" == "$HERE/test-hermetic.sh" ]] && continue
  # Its own, or the one that the stand-ins it reads make for it.
  names=$(sed -n 's,^source "$HERE/\(test-stubs/[a-z-]*\.sh\)".*,\1,p' "$t") || { bad "cannot read $t"; continue; }
  reads=()
  for name in $names; do reads+=("$HERE/$name"); done
  ! grep -q '^source .*test-stubs/' "$t" || [[ ${#reads[@]} -gt 0 ]] || bad "cannot tell which stand-ins $(basename "$t") reads"
  grep -q 'mktemp -d' "$t" ${reads[@]+"${reads[@]}"}; rc=$?
  [[ $rc -ne 1 ]] || continue
  [[ $rc -eq 0 ]] || { bad "cannot read $(basename "$t") or its stand-ins"; continue; }
  out=$(TMPDIR=/nonexistent/muster-hermetic timeout 60 bash "$t" 2>&1); rc=$?
  [[ $rc -ne 0 && ( "$out" == *"cannot create a temporary directory"* || "$out" == *"mktemp: failed to create"* ) &&
     $(grep -c '^ok' <<<"$(sed -n '/mktemp/,$p' <<<"$out")") -eq 0 ]] &&
    ok "$(basename "$t") stops when it cannot make its temporary directory" || bad "$(basename "$t") ($rc): ${out:0:200}"
done

# 2. Fake inherited AWS settings never reach the offline smoke test's stubs or logs.
out=$(AWS_ACCESS_KEY_ID=AKIAINHERITEDEXAMPLE AWS_SECRET_ACCESS_KEY=inherited-secret-example AWS_SESSION_TOKEN=inherited-token \
  AWS_PROFILE=inherited-profile bash "$HERE/test-smoke-dev.sh" 2>&1); rc=$?
[[ $rc -eq 0 && "$out" != *AKIAINHERITEDEXAMPLE* && "$out" != *inherited-secret-example* ]] &&
  ok "inherited AWS keys and profile do not reach the offline smoke test" || bad "inherited AWS settings ($rc): $(grep FAIL <<<"$out" | head -3)"

if [[ $fails -eq 0 ]]; then echo "PASS hermetic"; else echo "FAIL hermetic ($fails)"; exit 1; fi
