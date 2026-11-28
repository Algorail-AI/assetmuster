# Muster

**Muster** is an open-source, configurable asset inventory platform that runs in your own AWS
account. It takes reports ("observations") from collectors you run anywhere, works out which
reports describe the same asset, reconciles conflicting values by rules you configure, flags
anything stale, incomplete, duplicated, or conflicting, and gives authorized users a web interface
and CSV export over the result.

A muster is a roll call to confirm who is actually present. That is the product's job: every
asset has to keep answering, and Muster tells you who stopped.

> Status: **pre-alpha**. The repository scaffold, design documents, and base infrastructure are
> being laid down. Nothing here is deployable for real use yet. See the
> [roadmap](docs/README.md#roadmap).

## What makes it different

- **Every input is evidence.** Observations are immutable and attributed. The inventory you see is
  a projection rebuilt from them by deterministic rules, and every field says which observation
  and which rule produced it.
- **Configuration, not customization.** Fields, asset types, validation, source precedence,
  freshness thresholds, and export layouts are version-controlled YAML. The application code is
  generic.
- **Collectors live where the data is.** A shell script on a thirty-year-old Unix box, a cloud
  crawler, or a CSV import all speak the same documented HTTPS API. Muster never needs inbound
  access to your networks.
- **Nothing phones home.** No external control plane, license server, or telemetry. Clone, inspect,
  deploy, operate.
- **Built for scrutiny.** Least-privilege IAM, encryption everywhere, audit logging, partition-aware
  infrastructure (commercial and GovCloud), and a development process that produces the evidence
  a security or supply-chain review will ask for.

## How it works

```
collectors / imports / UI edits
        |
        v
   observation  (immutable, attributed, timestamped)
        |
        v
 identity resolution  -->  match / new / ambiguous (ask a human)
        |
        v
      merge  (per-field precedence rules from your schema)
        |
        v
  current record  (value + provenance per field)  -->  UI, API, CSV export
```

Read [docs/design/data-model.md](docs/design/data-model.md) for the full design.

## Repository layout

```
infrastructure/   AWS CDK application (TypeScript)
backend/          API and processing services
frontend/         Web application (planned)
collector-sdk/    Generic collector client library (planned)
examples/         Example collectors and synthetic data (planned)
config/           Example inventory schemas and export profiles
tests/            Integration, security, and end-to-end tests (planned)
docs/             Requirements, design, decisions, operations
scripts/          Development and CI utilities
```

## Getting started (development)

Requirements: Node.js 22.13 or later, pnpm 11 (`corepack enable`), and `make`.

```bash
make setup     # installs git hooks and dependencies
make ci        # lint, typecheck, unit tests, CDK synth, hook tests, audit
```

To deploy Muster into your own AWS account, follow [docs/operations/deployment.md](docs/operations/deployment.md).

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). This project is developed
with substantial help from AI coding agents; every commit records whether a human or an agent
produced it. See [docs/decisions/ADR-0008-agent-attribution-and-dco.md](docs/decisions/ADR-0008-agent-attribution-and-dco.md).
