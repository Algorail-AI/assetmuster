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
project's license. Pull requests with unsigned commits fail the sign-off check. That includes
merge commits: a merge that is exactly git's automatic merge of its parents (what GitHub's
"Update branch" button makes) needs no sign-off, but one where you resolved a conflict or
changed anything does. The check accepts any sign-off that names a person; `git commit -s` adds
the committer's, as the DCO asks of whoever makes the commit.

## AI-assisted contributions

Contributions produced with AI coding agents are welcome and expected. Be transparent about it:
when an agent did substantial work, add a trailer naming the tool, for example:

```
Agent: claude-code
Model: <model id if known>
```

The human who signs off remains the author of record and is responsible for the change. See
[ADR-0008](docs/decisions/ADR-0008-agent-attribution-and-dco.md).

Maintainers' agents add the fuller set of trailers. The commit hook adds them for Claude Code
sessions; other agents add them by hand:

```
git commit -s --trailer "Agent: <tool>" --trailer "Agent-Session: <session or run id, or none>" \
  --trailer "Model: <model id if known>"
```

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

The sign-off check and the secret scan on a pull request use `main`'s rules, not the pull
request's: the `pr-rules` workflow always runs as it is on `main` and reads the pull request's
commits as data. The secret scan checks every change, binary files included, with `main`'s rules
(`.github/pr-rules.gitleaks.toml`): a pull request's own `.gitleaks.toml`, `.gitleaksignore` or
`gitleaks:allow` comments are not used, and no file is skipped because of its name or type.

## For maintainers: reviewing an outside branch

A branch from outside the maintainers is data until it is merged. Its code, hooks, scripts,
dependencies and agent instructions must not run where a maintainer's credentials are.

- Read it on GitHub or with `gh pr diff`.
- If you need a local copy, make a separate inspection-only clone with hooks off before its
  first checkout: `git clone --config core.hooksPath=/dev/null <url> <dir>`. Run no agent, no
  `make setup` and no editor automation in it.
- Never open an agent session (Claude Code, Codex or another) in a checkout of an outside branch.
  The agent's settings, hooks and instructions load from the checkout.
- Install its dependencies, build it, run its tests or run its setup only in CI (read-only token,
  no secrets) or in a throwaway container or VM that holds no credentials: no AWS or GitHub keys,
  no forwarded SSH agent, no mounted credential files.
- Read any change under `.github/` before approving a workflow run for an outside pull request.
- Every outside contributor's workflow runs need a maintainer's approval, not only a first-time
  contributor's (Settings, Actions, General: require approval for all external contributors; in a
  private repository that runs fork workflows, require approval for fork pull request workflows).
  Approve a run only after `dco/base-rules` and `secrets/base-rules` both show a final result
  (success, failure or error, not pending) on the pull request's latest commit. Until they do, a
  job in the pull request's own workflow could report a check under one of those names, and
  GitHub would accept it in their place.
- Before merging an outside pull request, check that both results came from `pr-rules`: the
  latest `pr-rules` run for the pull request's latest commit must log, in its last job
  (`base-rules-finish`), that each is `success` on that commit. A check of the same name from
  another workflow, or a status that only links to a `pr-rules` run, does not count.

## Local setup

```bash
git clone https://github.com/Algorail-AI/assetmuster.git
cd assetmuster
make setup      # git hooks + dependencies
make ci
```

`make setup` installs the commit hook, which stamps a sign-off and, in an agent session,
agent-attribution trailers. It copies the hook from the trusted main branch (`origin/main`) into
`.git/muster-hooks` and points git there, so git never runs a hook from whatever branch is checked
out. If you cloned from somewhere else, name the trusted branch with
`git config muster.hooksRef refs/remotes/<remote>/main`. It leaves your own hooks alone; then
sign off with `git commit -s`.

## Commit messages

Conventional commit prefixes: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`, `ci:`.
Subject under 72 characters, body explains *why*.

## Adding a dependency

Dependencies are pinned through `pnpm-lock.yaml` and reviewed by Dependabot and the
dependency-review check. Adding one is a reviewable decision: say in the pull request what it is
for and why an existing dependency or a few lines of code will not do.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
