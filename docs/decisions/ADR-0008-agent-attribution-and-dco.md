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
