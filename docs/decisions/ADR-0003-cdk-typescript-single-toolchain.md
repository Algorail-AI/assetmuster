# ADR-0003: AWS CDK in TypeScript; one TypeScript toolchain

**Status:** Accepted
**Date:** 2026-09-07

## Context

The requirements prefer CDK with TypeScript but leave the door open. The implementation brief
rules out SST as a deployment requirement: CDK is what AWS-native organizations, including
federal ones, can inspect, approve, and run without another abstraction layer. Fewer
languages and build systems also make the project easier to maintain and audit, especially for
operators who are not developers.

## Decision

- Infrastructure is an AWS CDK v2 application in TypeScript under `infrastructure/`.
- Backend services, the collector SDK, and the frontend are also TypeScript, so there is one
  package manager (pnpm workspaces), one compiler, one linter, one test runner (Vitest), and one
  `make ci`.
- TypeScript is pinned to the 6.x line until the lint toolchain supports 7.x.
- Every build, test, and deployment step is a documented command that runs without GitHub.

## Alternatives considered

- **SST.** Better developer ergonomics, but an extra layer for adopters to trust and learn, and
  a moving target. Rejected as a requirement; nothing stops a fork from wrapping the CDK
  constructs.
- **Terraform or OpenTofu.** Portable across clouds, which this product does not need, at the
  cost of a second language and a weaker fit for Lambda packaging.
- **Python for backend.** Common in the security-tooling world, but it would double the
  toolchain and split the shared types between API, SDK, and UI.

## Consequences

CDK bootstrap is a prerequisite in every target account. Lambda bundling uses CDK's built-in
esbuild-based bundler. Collectors written in other languages talk to the documented HTTP API and
do not need this toolchain.
