#!/usr/bin/env bash
# One-time local developer setup. No root assumed. Never clobbers an existing
# hooks directory; explains what it did not do instead of failing.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
echo "== Muster dev setup =="

HOOKS_DIR=".githooks"
if git rev-parse --git-dir >/dev/null 2>&1; then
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
    echo "warn: $default_hooks already has $active_default active hook(s)."
    echo "      Setting core.hooksPath would silently disable them, so leaving it unset."
    echo "      Commits will NOT be stamped with sign-off/attribution. Chain $HOOKS_DIR/prepare-commit-msg from your hooks directory to enable it."
  elif [[ -z "$current" || "$current" == "$HOOKS_DIR" ]]; then
    git config core.hooksPath "$HOOKS_DIR" && chmod +x "$HOOKS_DIR/prepare-commit-msg"
    echo "ok: commit stamping installed (core.hooksPath=$HOOKS_DIR)"
  else
    echo "warn: core.hooksPath is already '$current'; leaving it alone."
    echo "      To enable stamping: git config core.hooksPath $HOOKS_DIR"
  fi
else
  echo "skip: not a git repository"
fi

chmod +x scripts/*.sh scripts/claude-hooks/*.sh 2>/dev/null || true

want_pm="$(sed -n 's/.*"packageManager"[[:space:]]*:[[:space:]]*"pnpm@\([^"]*\)".*/\1/p' package.json 2>/dev/null | head -1)"
if command -v pnpm >/dev/null 2>&1; then
  have_pm="$(pnpm --version 2>/dev/null || echo unknown)"
  [[ -n "$want_pm" && "$have_pm" != "$want_pm" ]] && \
    echo "warn: pnpm $have_pm installed; package.json pins pnpm@$want_pm (corepack enable && corepack prepare pnpm@$want_pm --activate)"
  if [[ -f pnpm-lock.yaml ]]; then
    pnpm install --frozen-lockfile || echo "warn: frozen install failed; lockfile may be stale"
  else
    echo "warn: no pnpm-lock.yaml; run 'pnpm install' and commit the lockfile"
  fi
else
  echo "warn: pnpm not found. Enable it with: corepack enable"
fi
echo "== done =="
