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

[[ $fails -eq 0 ]] && { echo "PASS commit-stamp"; exit 0; } || { echo "FAILED commit-stamp: $fails"; exit 1; }
