# Muster: Claude Code adapter

@AGENTS.md

Claude-specific mechanics only. Shared policy lives in `AGENTS.md`.

- PreToolUse guards are wired in `.claude/settings.json`: `guard-git-push.sh` (no pushes to
  `main`), `guard-secrets.sh` (no staging secret files), `guard-egress.sh` (asks before network
  access to a host not in `.claude/egress-allowlist.txt`). They are cooperative bar-raisers, not
  sandboxes; the enforced controls are branch protection and required CI checks.
- The guards fail closed. Each has a 30-second limit and `"onFailure": "block"`, so a guard that
  runs out of time or cannot start blocks the command instead of letting it run; this needs
  Claude Code 2.1.295 or later. A guard's own error blocks too (the egress guard asks instead),
  including a missing `jq` or a bash older than 4 (stock macOS has 3.2: put a newer bash first in
  `PATH`). They refuse a command longer than 16,384 characters rather than check it slowly.
- Each guard also runs its earlier version, kept frozen in `scripts/claude-hooks/baseline/`, and
  refuses (or asks about) whatever either one does. Do not edit those copies.
- The SessionStart hook runs `scripts/install-git-hooks.sh --quiet`, which installs the commit
  hook from the trusted main branch into `.git/muster-hooks`, so commits are stamped and git never
  runs a hook from a checkout. It moves an older clone off `core.hooksPath=.githooks`.
- Do not append `Co-Authored-By:` to commit messages in this repository (ADR-0008). The hook
  adds the attribution trailers and the DCO sign-off.
- Subagents: `.claude/agents/investigator.md`, `.claude/agents/security-reviewer.md`.
