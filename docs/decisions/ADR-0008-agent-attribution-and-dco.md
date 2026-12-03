# ADR-0008: Agent attribution trailers and DCO sign-off

**Status:** Accepted
**Date:** 2026-09-07

## Context

Most commits in this repository are produced by AI coding agents under human direction. A
public project, and especially one a federal reviewer may examine, should be able to answer "how
much of this was machine-written, and who is responsible for it" from the git history alone.
Outside contributions need a lightweight legal basis for inclusion.

Two conventions compete. GitHub's `Co-Authored-By:` line makes the tool a co-author of record
and, with the default no-reply address, has attributed commits to an unrelated account. Custom
trailers record the agent as a tool while the human stays the author.

## Decision

- The human who commits is the author of record and signs off every commit with
  `Signed-off-by:` under the Developer Certificate of Origin. CI refuses pull requests with
  unsigned commits.
- Commits made from an agent session additionally carry `Agent:`, `Agent-Session:`, and (best
  effort) `Model:` trailers, stamped by the tracked `.githooks/prepare-commit-msg` hook.
- No `Co-Authored-By:` line for agents.
- Outside contributors are asked to add an `Agent:` trailer when a tool did substantial work.
- Squash merges preserve commit messages so the trailers reach `main`.

## Alternatives considered

- **`Co-Authored-By:` for the agent.** Mis-attribution risk, and it names a co-author rather than
  a tool.
- **A bot account committing as the agent.** Highest visibility, but needs credential lifecycle
  and branch-protection bypass configuration; kept as a possible future migration.
- **CLA instead of DCO.** Heavier for contributors with no benefit for an Apache-licensed project.

## Consequences

`git log --format='%(trailers:key=Agent)'` answers the attribution question. The hook directory
is a code-execution surface and is protected by CODEOWNERS. Attribution is provenance, not a
control: nothing merges or deploys based on the trailers.

## Amendment: hooks and checks a pull request cannot change (2026-12)

Security hardening batch 1b (#138) changed how this decision is carried out. The decision itself
stands.

- **The hook is installed, not run from the checkout.** `scripts/install-git-hooks.sh` copies
  `.githooks/prepare-commit-msg` as it is on the trusted main branch into `.git/muster-hooks` and
  points `core.hooksPath` there. With the old `core.hooksPath=.githooks`, checking out a branch
  ran that branch's hooks, a `post-checkout` for example. `make setup` and the agent session's
  start-up script run the installer, which moves older clones over. When it cannot install, it
  turns hooks off rather than fall back.
- **The sign-off is the committer's**, as `git commit -s` makes it. Another person's sign-off is
  kept. Merge and squash commits are stamped too.
- **Merge commits are checked.** `scripts/check-dco.sh` checks every commit a pull request brings
  in. An unsigned merge passes only when it is exactly git's automatic merge of its parents.
- **The checks use `main`'s rules.** The sign-off check and the secret scan run in the `pr-rules`
  workflow, which GitHub always takes from `main`, and report commit statuses (`dco/base-rules`,
  `secrets/base-rules`).
- **Other agents.** The hook recognises Claude Code sessions only. Other agents used by maintainers
  add `Agent:`, `Agent-Session:` (the tool's session or run id, or `none`) and, best effort,
  `Model:` with `git commit --trailer`. Outside contributors keep the lighter rule above.
