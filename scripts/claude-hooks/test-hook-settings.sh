#!/usr/bin/env bash
# Checks .claude/settings.json: every guard is wired for the tools it covers, and every
# PreToolUse hook blocks when it runs out of time or cannot start. Claude Code otherwise lets the
# command run when a hook fails that way (onFailure needs Claude Code 2.1.295 or later).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SETTINGS="$HERE/../../.claude/settings.json"
fails=0
ok() { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

jq -e . "$SETTINGS" >/dev/null 2>&1 && ok "settings.json parses" || { bad "settings.json does not parse"; exit 1; }

# Every PreToolUse hook: exactly `bash <guard>`, a 30-second timeout, onFailure "block", and not
# async (Claude Code ignores onFailure on an async hook).
loose="$(jq -r '.hooks.PreToolUse[]? | .matcher as $m | .hooks[]?
  | select(.type != "command" or .command != "bash" or ((.args // []) | length) != 1
           or (.args[0] | test("^\\$\\{CLAUDE_PROJECT_DIR\\}/scripts/claude-hooks/guard-[a-z-]+\\.sh$") | not)
           or .timeout != 30 or .onFailure != "block" or .async == true or .asyncRewake == true)
  | "\($m): \(.command) \(.args // [] | join(" "))"' "$SETTINGS")"
[[ -z "$loose" ]] && ok "every PreToolUse hook is bash <guard>, with a 30 s timeout, blocks on failure, and is not async" ||
  bad "PreToolUse hooks not wired that way: $loose"

# Each guard is wired where it belongs.
wired() { # wired MATCHER GUARD
  jq -e --arg m "$1" --arg a "\${CLAUDE_PROJECT_DIR}/scripts/claude-hooks/$2" \
    'any(.hooks.PreToolUse[]? | select(.matcher == $m) | .hooks[]?; .args == [$a])' \
    "$SETTINGS" >/dev/null
}
for pair in Bash:guard-git-push.sh Bash:guard-secrets.sh Bash:guard-egress.sh WebFetch:guard-egress.sh; do
  wired "${pair%%:*}" "${pair#*:}" && ok "${pair#*:} runs on ${pair%%:*}" || bad "${pair#*:} is not wired for ${pair%%:*}"
done

[[ $fails -eq 0 ]] && { echo "PASS hook-settings"; exit 0; } || { echo "FAILED hook-settings: $fails"; exit 1; }
