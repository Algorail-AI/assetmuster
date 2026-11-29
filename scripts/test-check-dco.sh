#!/usr/bin/env bash
# Tests for scripts/check-dco.sh using real commits in a throwaway repo.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECK="$HERE/check-dco.sh"
TMP="$(mktemp -d)" || { echo "test-check-dco: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMP"' EXIT
[[ -n "$TMP" && -d "$TMP" && "$TMP" != / ]] || exit 1 # never carry on with an empty or root path
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

R="$TMP/repo"; mkdir -p "$R"; git -C "$R" init -q -b main
git -C "$R" config user.email t@example.com; git -C "$R" config user.name "Test Human"
c() { echo x >> "$R/f"; git -C "$R" add f; git -C "$R" commit -q "$@" >/dev/null 2>&1; git -C "$R" rev-parse HEAD; }
BASE="$(c -m 'base')"
S1="$(c -s -m 'signed one')"
S2="$(c -s -m 'signed two')"
U1="$(c -m 'unsigned')"

( cd "$R" && bash "$CHECK" "$BASE" "$S2" >/dev/null 2>&1 ) && ok "all-signed range passes" || bad "all-signed range failed"
( cd "$R" && bash "$CHECK" "$BASE" "$U1" >/dev/null 2>&1 ); rc=$?
[[ $rc -eq 1 ]] && ok "unsigned commit fails with exit 1" || bad "unsigned commit: exit $rc"
( cd "$R" && bash "$CHECK" "$BASE" "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" >/dev/null 2>&1 ); rc=$?
[[ $rc -eq 2 ]] && ok "unresolvable head fails closed (exit 2)" || bad "unresolvable head: exit $rc"
( cd "$R" && bash "$CHECK" "nonexistent-ref" "$S1" >/dev/null 2>&1 ); rc=$?
[[ $rc -eq 2 ]] && ok "unresolvable base fails closed (exit 2)" || bad "unresolvable base: exit $rc"
( cd "$R" && bash "$CHECK" "$S2" "$S2" >/dev/null 2>&1 ) && ok "empty range passes" || bad "empty range failed"

[[ $fails -eq 0 ]] && { echo "PASS check-dco"; exit 0; } || { echo "FAILED check-dco: $fails"; exit 1; }
