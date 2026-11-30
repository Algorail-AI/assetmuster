# Baseline guards (frozen)

These are the three agent guards and their two libraries exactly as they were on `main` at commit
`04a8315`, before the guards were rewritten to fail closed (#138, batch 1a). Do not edit them.

Each guard in `scripts/claude-hooks` runs its own checks, then runs its copy here on the same
input. A command that either one refuses (push and secrets guards) or asks about (egress guard)
is refused or asked about. So the rewritten guards can never let through something the earlier
ones stopped, even where the rewrite reads a command differently. If a copy here fails to run,
the guard refuses the command (the egress guard asks).

The cost is that the earlier guards' false refusals stay. For example, a commit message given
with `-m` that mentions a secret-sounding word is refused, and a commit message that names a
tool and a host is asked about.

These copies can be removed once the rewritten guards have been shown, by review, to catch
everything these do.
