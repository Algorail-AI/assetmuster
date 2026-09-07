# Security policy

## Reporting a vulnerability

Please do **not** open a public issue for a security problem.

Use GitHub's private vulnerability reporting on this repository: open the **Security** tab and
choose **Report a vulnerability**. You will get an acknowledgement within five business days.

Include what you found, how to reproduce it, and what you think the impact is. Synthetic data
only, please; never send real inventory data.

## Supported versions

Muster is pre-release. Until a 1.0 release, only the `main` branch receives security fixes.
After 1.0, the supported-version policy will be published here.

## What we do on our side

- Dependencies are pinned and reviewed automatically (Dependabot, dependency review).
- Static analysis (CodeQL), secret scanning with push protection, and infrastructure rule checks
  (cdk-nag) run in CI.
- Security-sensitive changes get a dedicated review before merge.
- Releases will ship with a software bill of materials and artifact hashes.
- The threat model and security architecture are documented under `docs/security/` as they are
  written.

## Scope notes for deployers

Muster runs entirely inside your AWS account. It has no external control plane and sends no
telemetry. The deploying organization owns the identity provider, network placement, key
management, log retention, and the authorization to operate. This repository documents the
controls the software provides; it does not claim any compliance status on your behalf.
