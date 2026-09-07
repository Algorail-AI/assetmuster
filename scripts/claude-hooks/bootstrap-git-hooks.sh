#!/usr/bin/env bash
# SessionStart hook: wire core.hooksPath=.githooks when it is unset, so commits
# made from an agent session are stamped. Conservative: never overwrites a
# different value, refuses to arm a directory holding anything but our one hook,
# stays silent when there is nothing to do, always exits 0.
set -uo pipefail
HOOKS_DIR=".githooks"
cd "${CLAUDE_PROJECT_DIR:-$PWD}" 2>/dev/null || exit 0
git rev-parse --git-dir >/dev/null 2>&1 || exit 0
[[ -f "$HOOKS_DIR/prepare-commit-msg" ]] || exit 0
grep -q 'ADR-0008' "$HOOKS_DIR/prepare-commit-msg" 2>/dev/null || exit 0

extra=""
for f in "$HOOKS_DIR"/*; do
  [[ -e "$f" ]] || continue
  [[ "$(basename "$f")" == "prepare-commit-msg" ]] && continue
  extra="$extra $(basename "$f")"
done
if [[ -n "$extra" ]]; then
  echo "commit stamping: $HOOKS_DIR contains unexpected hook(s):$extra; not wiring core.hooksPath."
  exit 0
fi

current="$(git config --get core.hooksPath 2>/dev/null || true)"
default_hooks="$(git rev-parse --git-path hooks 2>/dev/null || echo)"
active_default=0
if [[ -n "$default_hooks" && -d "$default_hooks" ]]; then
  for h in "$default_hooks"/*; do
    [[ -f "$h" && -x "$h" ]] || continue
    case "$h" in *.sample) continue ;; esac
    active_default=$((active_default+1))
  done
fi
if [[ -z "$current" && $active_default -gt 0 ]]; then
  echo "commit stamping: $default_hooks has active hook(s); not redirecting core.hooksPath. Commits will not be stamped."
elif [[ -z "$current" ]]; then
  git config core.hooksPath "$HOOKS_DIR" 2>/dev/null && chmod +x "$HOOKS_DIR/prepare-commit-msg" 2>/dev/null \
    && echo "commit stamping: wired core.hooksPath=$HOOKS_DIR"
elif [[ "$current" != "$HOOKS_DIR" ]]; then
  echo "commit stamping: core.hooksPath is '$current', not '$HOOKS_DIR'; commits will not be stamped. To enable: git config core.hooksPath $HOOKS_DIR"
else
  chmod +x "$HOOKS_DIR/prepare-commit-msg" 2>/dev/null || true
fi
exit 0
