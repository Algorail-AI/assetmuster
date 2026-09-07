# ADR-0009: Version 1 scope; AI is optional and never the source of truth

**Status:** Accepted
**Date:** 2026-09-07

## Context

The requirements define an incremental plan whose first two phases deliver the
ingestion-to-inventory loop, correlation, reconciliation, freshness, and quality. The
implementation brief adds attractive later capabilities: broad AWS discovery with enrichers,
SNMP collectors, a natural-language query layer on Amazon Bedrock, relationships, and OSCAL
component definitions. Together they are a second product's worth of work.

## Decision

- Version 1 is requirements Phase 1 and Phase 2, built to the architecture principles in the
  brief. AWS discovery, SNMP, the AI layer, relationships beyond the reserved slot, and OSCAL are
  deferred until the core loop works end to end with synthetic data.
- When AI features arrive, they are optional, off by default, disabled cleanly in partitions
  where the model service is unavailable, and confined to explicit application tools over the
  same API the UI uses. Deterministic code executes queries; the model interprets intent and
  explains results. AI never writes inventory data in its first form, and inventory data is
  treated as untrusted input to any model.
- Collectors beyond the reference examples live in `examples/` or separate repositories, not in
  the core.

## Alternatives considered

- **AWS discovery early**, to dogfood ingestion with real volume. Valuable, but only after the
  ingestion contract and identity rules are stable enough that a large collector does not
  become a moving target.

## Consequences

The first useful deployment arrives sooner and smaller. Later phases add capability without
changing the tables, the envelope, or the API contract.
