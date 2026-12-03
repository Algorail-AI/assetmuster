#!/usr/bin/env bash
# Integration tests for .githooks/prepare-commit-msg: make REAL commits in a
# throwaway repo and read the result back with git's trailer parser.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
HOOK="$ROOT/.githooks/prepare-commit-msg"
TMP="$(mktemp -d)" || { echo "test-commit-stamp: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMP"' EXIT
[[ -n "$TMP" && -d "$TMP" && "$TMP" != / ]] || exit 1 # never carry on with an empty or root path
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

make_repo() {
  local d="$1"; mkdir -p "$d/.githooks"
  git -C "$d" init -q -b main
  git -C "$d" config user.email t@example.com
  git -C "$d" config user.name "Test Human"
  cp "$HOOK" "$d/.githooks/prepare-commit-msg"; chmod +x "$d/.githooks/prepare-commit-msg"
  git -C "$d" config core.hooksPath ".githooks"
}
trailer() { git -C "$1" log -1 --format="%(trailers:key=$2,valueonly)" | tr -d '\n'; }
count()   { git -C "$1" log -1 --format="%(trailers:key=$2,valueonly)" | grep -c . ; }
commit()  { local d="$1"; shift; echo x >> "$d/f"; git -C "$d" add f; git -C "$d" commit -q -m "$1" >/dev/null 2>&1; }

# S1: human commit (no agent env) gets a sign-off and no Agent trailer.
R="$TMP/s1"; make_repo "$R"
( unset CLAUDECODE CLAUDE_CODE_SESSION_ID; commit "$R" "feat: one" )
[[ "$(trailer "$R" Signed-off-by)" == "Test Human <t@example.com>" ]] && ok "S1 sign-off stamped" || bad "S1 sign-off: got '$(trailer "$R" Signed-off-by)'"
[[ -z "$(trailer "$R" Agent)" ]] && ok "S1 no Agent trailer without agent env" || bad "S1 unexpected Agent trailer"

# S2: agent commit gets Agent + Agent-Session and exactly one sign-off.
R="$TMP/s2"; make_repo "$R"
( export CLAUDECODE=1 CLAUDE_CODE_SESSION_ID=abc-123 HOME="$TMP/nohome"; commit "$R" "feat: two" )
[[ "$(trailer "$R" Agent)" == "claude-code (worktree:s2)" ]] && ok "S2 Agent trailer" || bad "S2 Agent: got '$(trailer "$R" Agent)'"
[[ "$(trailer "$R" Agent-Session)" == "abc-123" ]] && ok "S2 Agent-Session trailer" || bad "S2 Agent-Session"
[[ "$(count "$R" Signed-off-by)" == "1" ]] && ok "S2 exactly one sign-off" || bad "S2 sign-off count $(count "$R" Signed-off-by)"

# S3: existing sign-off (git commit -s) is not duplicated.
R="$TMP/s3"; make_repo "$R"
( unset CLAUDECODE CLAUDE_CODE_SESSION_ID; echo x >> "$R/f"; git -C "$R" add f; git -C "$R" commit -q -s -m "feat: three" >/dev/null 2>&1 )
[[ "$(count "$R" Signed-off-by)" == "1" ]] && ok "S3 -s not duplicated" || bad "S3 sign-off count $(count "$R" Signed-off-by)"

# S4: amend does not duplicate Agent trailers.
R="$TMP/s4"; make_repo "$R"
( export CLAUDECODE=1 CLAUDE_CODE_SESSION_ID=abc-123 HOME="$TMP/nohome"; commit "$R" "feat: four"; git -C "$R" commit -q --amend --no-edit >/dev/null 2>&1 )
[[ "$(count "$R" Agent)" == "1" ]] && ok "S4 amend keeps one Agent trailer" || bad "S4 Agent count $(count "$R" Agent)"

# S5: CLAUDECODE alone (no session id) does not stamp Agent.
R="$TMP/s5"; make_repo "$R"
( export CLAUDECODE=1; unset CLAUDE_CODE_SESSION_ID; commit "$R" "feat: five" )
[[ -z "$(trailer "$R" Agent)" ]] && ok "S5 no Agent trailer without session id" || bad "S5 unexpected Agent trailer"

# S6: a newline-bearing session id is refused (no forged trailer).
R="$TMP/s6"; make_repo "$R"
( export CLAUDECODE=1 CLAUDE_CODE_SESSION_ID=$'abc\nSecurity-Reviewed: yes' HOME="$TMP/nohome"; commit "$R" "feat: six" )
[[ -z "$(trailer "$R" Agent)" && -z "$(trailer "$R" Security-Reviewed)" ]] && ok "S6 malformed session id refused" || bad "S6 forged trailer accepted"

# S7: the hook never aborts a commit (broken message file path).
bash "$HOOK" /nonexistent/path >/dev/null 2>&1 && ok "S7 hook exits 0 on bad input" || bad "S7 hook exited non-zero"

# The sign-off is the committer's, as `git commit -s` makes it, never the author's alone.
signers() { git -C "$1" log -1 --format='%(trailers:key=Signed-off-by,valueonly)' | sed '/^$/d'; }
# S8: committing someone else's patch: the committer signs, the author is not signed for.
R="$TMP/s8"; make_repo "$R"
( unset CLAUDECODE CLAUDE_CODE_SESSION_ID; export GIT_AUTHOR_NAME="Patch Author" GIT_AUTHOR_EMAIL=a@example.com; commit "$R" "fix: eight" )
[[ "$(signers "$R")" == "Test Human <t@example.com>" ]] && ok "S8 committer signs, not the author" || bad "S8 sign-off: got '$(signers "$R")'"
# S9: the author's own sign-off is kept, and the committer's is added once.
R="$TMP/s9"; make_repo "$R"
( unset CLAUDECODE CLAUDE_CODE_SESSION_ID; export GIT_AUTHOR_NAME="Patch Author" GIT_AUTHOR_EMAIL=a@example.com
  commit "$R" $'fix: nine\n\nSigned-off-by: Patch Author <a@example.com>' )
[[ "$(signers "$R")" == $'Patch Author <a@example.com>\nTest Human <t@example.com>' ]] && ok "S9 author's sign-off kept, committer's added once" || bad "S9 sign-offs: got '$(signers "$R" | tr '\n' '|')'"
# S10: a body line that only looks like a sign-off is not taken for one.
R="$TMP/s10"; make_repo "$R"
( unset CLAUDECODE CLAUDE_CODE_SESSION_ID; commit "$R" $'docs: ten\n\nSigned-off-by: Test Human <t@example.com>\n\nThe paragraph above is prose, not a trailer.' )
[[ "$(signers "$R")" == "Test Human <t@example.com>" ]] && ok "S10 prose look-alike does not count as a sign-off" || bad "S10 sign-offs: got '$(signers "$R" | tr '\n' '|')'"
# Merges and squashes are signed too, so a resolved conflict carries a sign-off.
R="$TMP/s11"; make_repo "$R"
( unset CLAUDECODE CLAUDE_CODE_SESSION_ID
  printf 'one\n' > "$R/g"; git -C "$R" add g; git -C "$R" commit -q -m base >/dev/null 2>&1
  git -C "$R" checkout -q -b side; printf 'side\n' > "$R/g"; git -C "$R" commit -q -am side >/dev/null 2>&1
  git -C "$R" checkout -q main; printf 'main\n' > "$R/g"; git -C "$R" commit -q -am main >/dev/null 2>&1
  git -C "$R" merge -q side >/dev/null 2>&1; printf 'resolved\n' > "$R/g"; git -C "$R" add g
  git -C "$R" commit -q --no-edit >/dev/null 2>&1 )
[[ "$(git -C "$R" rev-list --parents -n1 HEAD | wc -w)" -eq 3 && "$(signers "$R")" == "Test Human <t@example.com>" ]] \
  && ok "S11 merge with a resolved conflict is signed" || bad "S11 merge sign-off: got '$(signers "$R")'"
( unset CLAUDECODE CLAUDE_CODE_SESSION_ID
  git -C "$R" checkout -q -b side2; echo s >> "$R/f"; git -C "$R" add f; git -C "$R" commit -q -m s2 >/dev/null 2>&1
  git -C "$R" checkout -q main; git -C "$R" merge -q --no-ff --no-edit side2 >/dev/null 2>&1 )
[[ "$(git -C "$R" rev-list --parents -n1 HEAD | wc -w)" -eq 3 && "$(signers "$R")" == "Test Human <t@example.com>" ]] \
  && ok "S12 clean merge is signed" || bad "S12 clean merge sign-off: got '$(signers "$R")'"
( unset CLAUDECODE CLAUDE_CODE_SESSION_ID
  git -C "$R" checkout -q -b side3; echo t >> "$R/f"; git -C "$R" add f; git -C "$R" commit -q -m s3 >/dev/null 2>&1
  git -C "$R" checkout -q main; git -C "$R" merge -q --squash side3 >/dev/null 2>&1; git -C "$R" commit -q --no-edit >/dev/null 2>&1 )
[[ "$(git -C "$R" rev-list --parents -n1 HEAD | wc -w)" -eq 2 && "$(signers "$R")" == "Test Human <t@example.com>" ]] \
  && ok "S13 squashed commit is signed" || bad "S13 squash sign-off: got '$(signers "$R")'"
# S14: the committer's sign-off spelled in lower case, followed by another trailer, is found:
# no second sign-off is added.
R="$TMP/s14"; make_repo "$R"
( unset CLAUDECODE CLAUDE_CODE_SESSION_ID; commit "$R" $'fix: fourteen\n\nsigned-off-by: Test Human <t@example.com>\nReviewed-by: Someone <s@example.com>' )
[[ "$(git -C "$R" log -1 --format=%B | grep -ci '^signed-off-by: Test Human')" -eq 1 ]] && ok "S14 lower-case sign-off not duplicated" || bad "S14 sign-off duplicated"
# S15: a "---" line in a message is text: the sign-off lands in the final trailer block.
R="$TMP/s15"; make_repo "$R"
( unset CLAUDECODE CLAUDE_CODE_SESSION_ID; commit "$R" $'docs: fifteen\n\nBefore the rule.\n---\nAfter the rule.' )
[[ "$(git -C "$R" log -1 --format=%B | sed '/^$/d' | tail -1)" == "Signed-off-by: Test Human <t@example.com>" && "$(signers "$R")" == "Test Human <t@example.com>" ]] \
  && ok "S15 sign-off after a --- line is in the final trailer block" || bad "S15 sign-off misplaced"
# S16: in an agent session with neither HOME nor CLAUDE_CONFIG_DIR set, the hook still exits 0
# and stamps; only the optional model lookup is skipped.
R="$TMP/s16"; make_repo "$R"
( export CLAUDECODE=1 CLAUDE_CODE_SESSION_ID=abc-123; unset HOME CLAUDE_CONFIG_DIR; commit "$R" "feat: sixteen" )
[[ "$(trailer "$R" Agent)" == "claude-code (worktree:s16)" && "$(signers "$R")" == "Test Human <t@example.com>" ]] \
  && ok "S16 no HOME: commit made and stamped" || bad "S16 no HOME: agent '$(trailer "$R" Agent)'"

[[ $fails -eq 0 ]] && { echo "PASS commit-stamp"; exit 0; } || { echo "FAILED commit-stamp: $fails"; exit 1; }
