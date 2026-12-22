# Muster

**Muster** is an open-source, configurable asset inventory platform that runs in your own AWS
account. It takes reports ("observations") from collectors you run anywhere, works out which
reports describe the same asset, reconciles conflicting values by rules you configure, sends what
it cannot decide to a person, and gives authorized users a web interface and CSV export over the
result.

A muster is a roll call to confirm who is actually present. That is what Muster is for: every
asset has to keep answering. Flagging the ones that stopped, and records that are incomplete or
conflicting, is the next part of the roadmap.

> Status: **pre-release. Use synthetic test data only until the first usable release is
> published.** That release waits for the security hardening tracked in
> [issue #138](https://github.com/Algorail-AI/assetmuster/issues/138). Muster deploys into your
> own AWS account by following [the deployment guide](docs/operations/deployment.md), and before
> each release a fresh install into an empty account, with production settings, is tested by
> following only the documents ([install test](docs/operations/install-test.md)). Until 1.0, a
> release may still change things in ways that need you to act; the release notes will say how.
> See the [roadmap](docs/README.md#roadmap).

## What it does today

- **Collectors** register, get their own client credentials, and send single reports or batches
  over HTTPS ([collector guide](docs/collectors/guide.md)).
- **Every report is kept as evidence** in S3. Muster sets no expiry on a report's current copy, so it
  goes only if you delete it, or remove a deployment configured to delete its data. An older
  version left behind by an overwrite expires after 30 days. DynamoDB holds recent reports while
  they are processed. The evidence can be copied to another AWS account or region, and copied back.
- **The processing pipeline** matches reports to assets by your schema's identifiers, and merges
  each field by your precedence rules. It records which source and observation supplied each value,
  or that it is the schema's default, and keeps a change history for each asset. It never merges two existing assets on its own:
  ambiguous matches wait in a review queue.
- **People sign in** through Amazon Cognito with an authenticator app, in five fixed roles. Fields
  above a role's clearance are masked.
- **The web interface** has an inventory list with search, filters and sort; asset detail with
  each value's source and the change history; the review queue (read-only for now); sources,
  collectors and schema administration; and CSV export of one asset type.
- **Recovery:** the current inventory can be rebuilt from the evidence, or restored after a table
  is lost. A restore from the evidence starts each asset's change history again (#102).
- **Alarms** on the pipeline, reads and the evidence copy go to an email or paging topic you
  choose.

**Not yet:**
- flagging stale, incomplete or conflicting records, and source health (#135);
- adding assets by hand or from a CSV file (#82), manual overrides (#83), and settling held
  reports in the review queue (#81);
- configurable roles (#84), and limiting which assets a person can see (#125);
- search by range or by missing value (#128).

## What makes it different

- **Every input is evidence.** Observations are immutable and attributed. The inventory you see is
  a projection rebuilt from them by deterministic rules, and every field says which source and
  observation supplied it, or that it is the schema's default.
- **Configuration, not customization.** Fields, asset types, identifiers, validation, source
  precedence and the default export columns are version-controlled YAML. The application code is
  generic.
- **Collectors live where the data is.** A shell script on a thirty-year-old Unix box, a cloud
  crawler, or a CSV import all speak the same documented HTTPS API. Muster never needs inbound
  access to your networks.
- **Nothing phones home.** No external control plane, license server, or telemetry: Muster sends
  no usage data to its authors or anyone else. Deploying uses the AWS CDK, with its usage and
  version reporting turned off in this repository; it talks to AWS and fetches CDK's public list
  of notices. Anything else a deployment sends is what you configure, such as an evidence copy in
  another account. Clone, inspect, deploy, operate.
- **Built for scrutiny.** IAM scoped to each component and checked in CI, encryption everywhere,
  audit logging, partition-aware infrastructure (commercial and GovCloud), and a development
  process that produces the evidence a security or supply-chain review will ask for.

## How it works

```
collectors  (imports and UI edits: planned)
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
frontend/         Web application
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
`make setup` installs the commit hook that stamps those records from the trusted main branch,
so checking out a branch never runs that branch's hooks.
