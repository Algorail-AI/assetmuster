# Security policy

## Reporting a vulnerability

Please do **not** open a public issue for a security problem.

Use GitHub's private vulnerability reporting on this repository: open the **Security** tab and
choose **Report a vulnerability**. You will get an acknowledgement within five business days.

Include what you found, how to reproduce it, and what you think the impact is. Synthetic data
only, please; never send real inventory data.

## Supported versions

Muster has not reached 1.0. Until then, only the `main` branch receives security fixes.
After 1.0, the supported-version policy will be published here.

## What we do on our side

- Dependencies are pinned, and Dependabot proposes updates.
- CI runs a secret scan of the full history (gitleaks), a dependency audit, and infrastructure
  rule checks (cdk-nag).
- The sign-off check and the secret scan on pull requests use `main`'s own rules: a GitHub
  workflow that always runs as it is on `main` reads the pull request's commits as data, never
  runs them, and reports the results as commit statuses. A pull request cannot change the script
  or the scanner rules that judge it. The scan checks every change, binary files included, with
  `main`'s rules; a pull request's own `.gitleaks.toml`, `.gitleaksignore` and `gitleaks:allow`
  comments are not used, and no file is skipped because of its name or type. A scan that did not
  cover the whole history is reported as an error, not a pass. Both results are required for a
  merge. GitHub also accepts a result of the same name from another workflow in this repository,
  so maintainers read every workflow change before merging and approve an outside contributor's
  workflow runs only after both results are in. The workflow file
  (`.github/workflows/pr-rules.yml`) records what was tested and the limits that remain.
- Git hooks are installed from the trusted main branch into the clone's `.git` directory, never
  run from a checkout, so checking out a branch cannot run that branch's code
  (`scripts/install-git-hooks.sh`).
- GitHub code scanning runs CodeQL static analysis (default setup: the TypeScript code and the
  GitHub Actions workflows, extended query suite) on pull requests, on main and weekly.
- CI runs dependency review, which checks each pull request's new dependencies, when the
  repository variable `GHAS_ENABLED` is `true`. It needs the dependency graph, free on public
  repositories. A fork without it leaves the variable unset, and skips the check.
- GitHub secret scanning and push protection are on for the repository.
- Security-sensitive changes get a dedicated review before merge.
- Releases will ship with a software bill of materials and artifact hashes.
- The threat model and security architecture will be documented under `docs/security/` (#136).

## Scope notes for deployers

Muster runs entirely inside your AWS account. It has no external control plane and sends no
usage data to its authors or anyone else. The repository turns off the AWS CDK's usage and version
reporting; deploying talks to AWS and fetches CDK's public list of notices. The deploying
organization owns the identity provider, network placement, key management, log retention, and
the authorization to operate. This repository documents the
controls the software provides; it does not claim any compliance status on your behalf.
