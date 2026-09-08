# Muster: Claude Code adapter

@AGENTS.md

Claude-specific mechanics only. Shared policy lives in `AGENTS.md`.

- PreToolUse guards are wired in `.claude/settings.json`: `guard-git-push.sh` (no pushes to
  `main`), `guard-secrets.sh` (no staging secret files), `guard-egress.sh` (asks before network
  access to a host not in `.claude/egress-allowlist.txt`). They are cooperative bar-raisers, not
  sandboxes; the enforced controls are branch protection and required CI checks.
- The SessionStart hook wires `core.hooksPath=.githooks` when unset so commits are stamped.
- Do not append `Co-Authored-By:` to commit messages in this repository (ADR-0008). The hook
  adds the attribution trailers and the DCO sign-off.
- Subagents: `.claude/agents/investigator.md`, `.claude/agents/security-reviewer.md`.
