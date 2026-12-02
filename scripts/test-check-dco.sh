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

# Merge commits are checked. An unsigned merge passes only when it is exactly git's own
# automatic merge of its parents; anything else needs a sign-off.
M="$TMP/merges"; mkdir -p "$M"; git -C "$M" init -q -b main
git -C "$M" config user.email t@example.com; git -C "$M" config user.name "Test Human"
g() { git -C "$M" "$@" >/dev/null 2>&1; }
put() { printf '%s\n' "$2" > "$M/$1"; g add "$1"; }
judge() { # judge EXPECT LABEL BASE HEAD
  ( cd "$M" && bash "$CHECK" "$3" "$4" >/dev/null 2>&1 ); local rc=$?
  [[ $rc -eq $1 ]] && ok "$2" || bad "$2: exit $rc"
}
put a.txt one; put b.txt two; g commit -q -s -m base; MB="$(git -C "$M" rev-parse HEAD)"
# A clean, unsigned merge (what GitHub's "Update branch" makes) passes.
g checkout -q -b upstream; put b.txt two-up; g commit -q -s -m up
g checkout -q -b pr "$MB"; put a.txt one-pr; g commit -q -s -m pr
g merge -q --no-ff --no-edit upstream; g commit -q --amend -m "Merge upstream" # drop any sign-off
judge 0 "clean unsigned merge passes" "$MB" "$(git -C "$M" rev-parse HEAD)"
CLEAN="$(git -C "$M" rev-parse HEAD)"
# The clone's own attributes file cannot be switched off for the comparison: while it has
# anything in it, no unsigned merge counts as automatic.
printf '* merge=union\n' > "$M/.git/info/attributes"
judge 1 "with a local attributes file, an unsigned merge needs a sign-off" "$MB" "$CLEAN"
rm -f "$M/.git/info/attributes"
# A clone set to merge with the union driver (merge.default) cannot turn a conflict into an
# "automatic" merge: the comparison always uses the ordinary text merge.
g checkout -q -b u-up "$MB"; put a.txt union-up; g commit -q -s -m uup
g checkout -q -b u-pr "$MB"; put a.txt union-pr; g commit -q -s -m upr
UP1="$(git -C "$M" rev-parse u-pr)"; UP2="$(git -C "$M" rev-parse u-up)"
UT="$(git -C "$M" -c merge.default=union merge-tree --write-tree --no-messages "$UP1" "$UP2" 2>/dev/null)"; urc=$?
UM="$(git -C "$M" commit-tree "${UT%%$'\n'*}" -p "$UP1" -p "$UP2" -m "Union merge" 2>/dev/null)"
git -C "$M" config merge.default union
[[ $urc -eq 0 && -n "$UM" ]] && ok "union setup: the union driver merges the conflict cleanly" || bad "union setup (exit $urc)"
judge 1 "an unsigned union-driver merge of a conflict fails, even with merge.default=union" "$MB" "$UM"
git -C "$M" config --unset merge.default
# A merge driver the clone defines under the built-in name "text" is looked up first, so
# with any driver defined, no unsigned merge counts as automatic.
git -C "$M" config merge.text.driver 'cat %A >/dev/null'
judge 1 "with a merge driver defined in the clone, an unsigned merge needs a sign-off" "$MB" "$CLEAN"
git -C "$M" config --unset merge.text.driver
# Back on the clean merge for the next case, which amends it.
g checkout -q pr
[[ "$(git -C "$M" rev-parse HEAD)" == "$CLEAN" && "$(git -C "$M" rev-list --parents -n1 HEAD | wc -w)" -eq 3 ]] \
  && ok "back on the clean two-parent merge" || bad "not back on the clean merge"
# The same merge with an extra change hidden in it fails.
put c.txt extra; g commit -q --amend --no-edit -m "Merge upstream"
judge 1 "unsigned merge with an extra change fails" "$MB" "$(git -C "$M" rev-parse HEAD)"
# A hand-resolved conflict fails unsigned and passes signed.
g checkout -q -b conflict-up "$MB"; put a.txt one-up; g commit -q -s -m cup
g checkout -q -b conflict-pr "$MB"; put a.txt one-mine; g commit -q -s -m cpr
g merge -q --no-edit conflict-up; put a.txt resolved; g commit -q --no-edit -m "Merge with conflict"
judge 1 "unsigned merge with a resolved conflict fails" "$MB" "$(git -C "$M" rev-parse HEAD)"
g commit -q --amend -s --no-edit
judge 0 "signed merge with a resolved conflict passes" "$MB" "$(git -C "$M" rev-parse HEAD)"
# A conflict committed exactly as git's merge-tree writes it (markers and all) still fails:
# merge-tree reports the conflict, so the merge is not automatic.
# Built with the same parents, in the same order, and the same settings the checker uses, so
# the committed tree is exactly the one merge-tree computes there.
P1="$(git -C "$M" rev-parse conflict-pr~1)"; P2="$(git -C "$M" rev-parse conflict-up)"
mt="$(cd "$M" && git -c core.attributesFile=/dev/null -c core.autocrlf=false -c merge.renormalize=false \
  -c merge.renames=true -c diff.renames=true -c merge.directoryRenames=conflict \
  --attr-source="$(git hash-object -t tree /dev/null)" merge-tree --write-tree --no-messages "$P1" "$P2" 2>/dev/null)"
mtrc=$?; CT="${mt%%$'\n'*}"
MC="$(git -C "$M" commit-tree "$CT" -p "$P1" -p "$P2" -m "Merge with markers" 2>/dev/null)"
[[ $mtrc -eq 1 && -n "$MC" && "$(git -C "$M" rev-parse "$MC^{tree}")" == "$CT" ]] \
  && ok "markers merge setup: merge-tree reports a conflict and the commit holds its exact tree" || bad "markers merge setup (merge-tree exit $mtrc)"
judge 1 "unsigned merge equal to a conflicted merge-tree result fails" "$MB" "$MC"
# A sign-off must name someone: "Signed-off-by: yes" is not one.
g checkout -q -b junk "$MB"; put j.txt j; g commit -q -m $'junk\n\nSigned-off-by: yes'
judge 1 "a sign-off that names nobody fails" "$MB" "$(git -C "$M" rev-parse HEAD)"
# A commit signed with a key but carrying no sign-off fails, even where git is set to show
# signatures in log output (log.showSignature), which adds text to what a plain read sees.
K="$TMP/sshkey"; ssh-keygen -q -t ed25519 -N '' -C test -f "$K" >/dev/null 2>&1
g checkout -q -b signed-key "$MB"; put k.txt k
git -C "$M" -c gpg.format=ssh -c user.signingkey="$K" commit -q -S -m "signed with a key, no sign-off" >/dev/null 2>&1
git -C "$M" config log.showSignature true
[[ "$(git -C "$M" cat-file commit HEAD | grep -c '^gpgsig')" -eq 1 && \
   -n "$(git -C "$M" log -1 --format='%(trailers:key=Signed-off-by,valueonly)' HEAD 2>/dev/null)" ]] \
  && ok "signature setup: a plain read shows text where there is no sign-off" || bad "signature setup"
judge 1 "a key-signed commit without a sign-off fails, even with log.showSignature" "$MB" "$(git -C "$M" rev-parse HEAD)"
git -C "$M" config --unset log.showSignature
# A rename on one side and an edit on the other merge cleanly and pass, as git merges them.
g checkout -q -b ren-up "$MB"; g mv b.txt renamed.txt; g commit -q -s -m rename
g checkout -q -b ren-pr "$MB"; put b.txt two-edited; g commit -q -s -m edit
g merge -q --no-ff --no-edit ren-up; g commit -q --amend -m "Merge rename"
[[ -f "$M/renamed.txt" && ! -e "$M/b.txt" ]] && ok "rename merge was clean" || bad "rename merge setup"
judge 0 "clean unsigned merge across a rename passes" "$MB" "$(git -C "$M" rev-parse HEAD)"
# A merge of three branches needs a sign-off even when clean.
g checkout -q -b o1 "$MB"; put o1.txt x; g commit -q -s -m o1
g checkout -q -b o2 "$MB"; put o2.txt y; g commit -q -s -m o2
g checkout -q -b o3 "$MB"; put o3.txt z; g commit -q -s -m o3
g merge -q --no-edit o1 o2; g commit -q --amend -m "Octopus"
[[ "$(git -C "$M" rev-list --parents -n1 HEAD | wc -w)" -eq 4 ]] && ok "octopus setup" || bad "octopus setup"
judge 1 "unsigned merge of three branches fails" "$MB" "$(git -C "$M" rev-parse HEAD)"
# An unsigned ordinary commit behind a clean merge still fails.
g checkout -q -b side "$MB"; put s.txt side; g commit -q -m "unsigned side work"
g checkout -q -b carrier "$MB"; put t.txt t; g commit -q -s -m carrier
g merge -q --no-ff --no-edit side; g commit -q --amend -m "Merge side"
judge 1 "unsigned commit behind a clean merge fails" "$MB" "$(git -C "$M" rev-parse HEAD)"
# Output names commits by hash only, never by subject.
out="$( cd "$M" && bash "$CHECK" "$MB" "$(git -C "$M" rev-parse HEAD)" 2>&1 )"
[[ "$out" != *"unsigned side work"* ]] && ok "output carries no commit subject" || bad "output printed a commit subject"

[[ $fails -eq 0 ]] && { echo "PASS check-dco"; exit 0; } || { echo "FAILED check-dco: $fails"; exit 1; }
