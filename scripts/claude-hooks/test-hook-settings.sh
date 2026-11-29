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

# Every PreToolUse hook: a positive timeout of at most 30 seconds, and onFailure "block".
loose="$(jq -r '.hooks.PreToolUse[]? | .matcher as $m | .hooks[]?
  | select((.timeout | type) != "number" or .timeout <= 0 or .timeout > 30 or .onFailure != "block")
  | "\($m): \(.args // [.command] | join(" "))"' "$SETTINGS")"
[[ -z "$loose" ]] && ok "every PreToolUse hook has a timeout of at most 30 s and blocks on failure" ||
  bad "PreToolUse hooks without a 30 s timeout or onFailure block: $loose"

# Each guard is wired where it belongs.
wired() { # wired MATCHER GUARD
  jq -e --arg m "$1" --arg g "$2" \
    'any(.hooks.PreToolUse[]? | select(.matcher == $m) | .hooks[]?; (.args // []) | any(endswith("/scripts/claude-hooks/" + $g)))' \
    "$SETTINGS" >/dev/null
}
for pair in Bash:guard-git-push.sh Bash:guard-secrets.sh Bash:guard-egress.sh WebFetch:guard-egress.sh; do
  wired "${pair%%:*}" "${pair#*:}" && ok "${pair#*:} runs on ${pair%%:*}" || bad "${pair#*:} is not wired for ${pair%%:*}"
done

[[ $fails -eq 0 ]] && { echo "PASS hook-settings"; exit 0; } || { echo "FAILED hook-settings: $fails"; exit 1; }
