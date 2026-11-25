# Architecture decision records

One file per decision that future contributors and agents must not casually reverse. Numbered,
never renumbered. A superseded record stays in place with its status changed and a pointer to the
replacement.

Use [ADR-TEMPLATE.md](ADR-TEMPLATE.md). Keep records short: the context, the decision, the
alternatives considered and why they lost, and the consequences. Link the design document or
issue that carries the detail.

| ADR | Title | Status |
|---|---|---|
| [0001](ADR-0001-record-architecture-decisions.md) | Record architecture decisions | Accepted |
| [0002](ADR-0002-apache-2-license.md) | Apache License 2.0 | Accepted |
| [0003](ADR-0003-cdk-typescript-single-toolchain.md) | AWS CDK in TypeScript; one TypeScript toolchain | Accepted |
| [0004](ADR-0004-serverless-compute.md) | Serverless compute: API Gateway, Lambda, SQS, EventBridge | Accepted |
| [0005](ADR-0005-dynamodb-three-tables-and-s3-evidence.md) | DynamoDB in three tables plus S3 for evidence | Accepted |
| [0006](ADR-0006-no-search-engine-in-v1.md) | No search engine in version 1; field index projection | Accepted |
| [0007](ADR-0007-cognito-with-standard-federation.md) | Cognito by default, federation through configuration | Accepted |
| [0008](ADR-0008-agent-attribution-and-dco.md) | Agent attribution trailers and DCO sign-off | Accepted |
| [0009](ADR-0009-phase-scope-and-optional-ai.md) | Version 1 scope; AI is optional and never the source of truth | Accepted |
| [0010](ADR-0010-collector-and-admin-authentication.md) | Collector credentials via Cognito client credentials; admin API via IAM in Phase 1 | Accepted |
| [0011](ADR-0011-archive-confirmation-governs-expiry.md) | Confirmed archival governs observation expiry | Accepted |
| [0012](ADR-0012-field-sensitivity-and-role-clearance.md) | Field sensitivity maps to role clearance in deployment configuration | Accepted |
| [0013](ADR-0013-structured-list-fields.md) | Repeated structured values use an `object` field, not a list of records | Proposed |
| [0014](ADR-0014-finding-scope-and-ingestion-errors.md) | Findings stay asset-scoped; ingestion errors stay with batch receipts | Proposed |
| [0015](ADR-0015-read-api-for-the-web-ui.md) | Read-API shapes for the web interface | Proposed |
| [0016](ADR-0016-human-sign-in-and-roles.md) | Human sign-in and application roles for the administration routes | Accepted |
| [0017](ADR-0017-processing-pipeline.md) | The processing pipeline: resolution, source views, merge, and repair rebuild | Accepted |
| [0018](ADR-0018-evidence-restore.md) | Restoring from evidence after losing tables | Accepted |
| [0019](ADR-0019-running-cost-and-daily-reporting.md) | Running cost: daily reporting by default, and the corrected cost model | Accepted |
| [0020](ADR-0020-evidence-copy.md) | Evidence copy by S3 replication | Accepted |
