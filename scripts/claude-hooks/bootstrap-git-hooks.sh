#!/usr/bin/env bash
# SessionStart hook: install or refresh the reviewed commit hook from the trusted
# main branch (scripts/install-git-hooks.sh), so commits made from an agent session
# are stamped. That also moves an older clone off core.hooksPath=.githooks, which ran
# hooks from whatever branch was checked out. Quiet unless something changed or went
# wrong. Always exits 0: a broken bootstrap must never stop a session from starting.
set -uo pipefail
cd "${CLAUDE_PROJECT_DIR:-$PWD}" 2>/dev/null || exit 0
git rev-parse --git-dir >/dev/null 2>&1 || exit 0
[[ -f scripts/install-git-hooks.sh ]] || exit 0
bash scripts/install-git-hooks.sh --quiet 2>&1 | sed 's/^git hooks: /commit stamping: /'
exit 0
