#!/usr/bin/env bash
# One-time local developer setup. No root assumed. Never clobbers the user's own
# hooks; explains what it did not do instead of failing.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
echo "== Muster dev setup =="

# The commit hook comes from the trusted main branch and is installed inside .git,
# never run from a checkout (scripts/install-git-hooks.sh explains the order it uses).
if git rev-parse --git-dir >/dev/null 2>&1; then
  bash scripts/install-git-hooks.sh
  case $? in
    0) echo "ok: commit stamping installed from the trusted main branch" ;;
    3) echo "note: your own git hooks are in charge; commits are not stamped (use git commit -s)" ;;
    4) echo "ERROR: git hooks could not be turned off (see above): a hook from a checked-out branch may run." ;;
    *) echo "warn: commit stamping is not installed (see above); use git commit -s" ;;
  esac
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
