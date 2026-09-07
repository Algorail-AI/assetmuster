# Contributing to Muster

Thank you for considering a contribution. This document covers the mechanics. The engineering
rules that every change must respect are in [docs/INVARIANTS.md](docs/INVARIANTS.md), and the
architecture is in [docs/design/](docs/design/) and [docs/decisions/](docs/decisions/).

## Ground rules

- **Synthetic data only.** Never commit real inventory data, hostnames, IP addresses, account
  IDs, credentials, or internal architecture details. Use `example.com`, `example-*` identifiers,
  and obviously fake values.
- **Configuration over code.** If you find yourself hard-coding an inventory field, a source
  name, or an organization-specific rule, stop and make it configuration.
- **Tests ship with code.** Every change to behavior includes tests. `make ci` must pass.
- **Documentation ships with behavior.** If a change alters what a user, operator, or collector
  author sees, update the relevant document in the same pull request.

## Developer Certificate of Origin

Every commit must carry a `Signed-off-by:` line certifying the
[Developer Certificate of Origin](https://developercertificate.org/):

```
git commit -s
```

By signing off you certify that you wrote the change or have the right to submit it under the
project's license. Pull requests with unsigned commits fail the `dco` check.

## AI-assisted contributions

Contributions produced with AI coding agents are welcome and expected. Be transparent about it:
when an agent did substantial work, add a trailer naming the tool, for example:

```
Agent: claude-code
Model: <model id if known>
```

The human who signs off remains the author of record and is responsible for the change. See
[ADR-0008](docs/decisions/ADR-0008-agent-attribution-and-dco.md).

## Workflow

1. Open or pick an issue. For anything larger than a small fix, describe the plan in the issue
   before writing code so scope can be agreed.
2. Branch from `main`: `<actor>/<short-description>` (for example `jane/fix-freshness-rounding`).
3. Make the change with tests and docs. Run `make ci`.
4. Open a pull request using the template. Fill in the failure-modes section honestly.
5. A maintainer reviews. Security-sensitive changes (authentication, IAM, data isolation,
   ingestion boundaries, CI and hook scripts) get an explicit security review.
6. Squash merge to `main`. The commit trailers travel with the squash.

Direct pushes to `main` are refused.

## Local setup

```bash
git clone https://github.com/Algorail-AI/assetmuster.git
cd assetmuster
make setup      # git hooks + dependencies
make ci
```

`make setup` points `core.hooksPath` at `.githooks/`, which stamps agent-attribution trailers and
a sign-off on commits made from an agent session. It never overrides an existing hooks directory.

## Commit messages

Conventional commit prefixes: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`, `ci:`.
Subject under 72 characters, body explains *why*.

## Adding a dependency

Dependencies are pinned through `pnpm-lock.yaml` and reviewed by Dependabot and the
dependency-review check. Adding one is a reviewable decision: say in the pull request what it is
for and why an existing dependency or a few lines of code will not do.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
