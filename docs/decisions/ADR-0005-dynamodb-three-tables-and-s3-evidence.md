# ADR-0005: DynamoDB in three tables plus S3 for evidence

**Status:** Accepted
**Date:** 2026-09-07

## Context

Inventory records are heterogeneous: a switch and an S3 bucket share almost no attributes, and
organizations add fields by configuration. Observations are append-only evidence that grows
much faster than the current inventory and has a different retention policy. Configuration and
workflow state (sources, schemas, review queue, audit) must be writable only by administrators.
The requirements ask for the partition strategy, access patterns, indexes, retention, and backup
approach to be documented if DynamoDB is chosen.

## Decision

DynamoDB is the system of record, split into three tables by lifecycle and blast radius:
`observations`, `inventory`, and `control`. Large or raw evidence lives in S3 as artifacts
referenced by hash, and every observation is archived to S3 at ingestion so evidence outlives
the hot copy in DynamoDB. The full key design, access patterns, retention, and backup approach
are in [docs/design/data-model.md](../design/data-model.md).

## Alternatives considered

- **Single-table design.** The fashionable DynamoDB pattern, and technically workable. Rejected
  because retention, backup, and write permissions would become key-prefix conditions in IAM
  policies instead of per-table settings a sysadmin can read at a glance. Elegance was not a
  goal.
- **Relational (Aurora or RDS).** Configurable fields would become JSON columns or a schema
  migration per change, and there would be a database server to size and patch. Rejected for
  version 1; a relational projection for analytics remains possible later.
- **Observations in S3 only.** Cheap, but history views and idempotency checks need indexed,
  low-latency reads. Both copies is the answer.

## Consequences

Three tables to back up, monitor, and grant access to, each with a plain purpose. Cross-table
consistency is application-managed: the observation is durable before any projection is written,
and projections are rebuildable. Item size (400 KB) constrains the current record; artifacts go
to S3.
