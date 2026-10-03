# ADR-0012: Field sensitivity maps to role clearance in deployment configuration

**Status:** Proposed
**Date:** 2026-10-02

## Context

The schema has carried `sensitivity: public | internal | confidential | restricted` on every field
since the configuration format was defined, and the example schema marks two fields confidential
(point of contact email, management URL). Nothing maps those labels to anything. The role model in
§12.2 of the requirements describes **capabilities** — administer, steward, operate, audit, read —
not information classification, and says permissions must be "enforced by the backend, not only by
the user interface". §12.2 also says a read-only user may "search, view, and export **authorized**
inventory data", which only means something once classification has teeth.

Phase 1 forces the question rather than deferring it, because Phase 1 ships configurable CSV
export over a schema that already marks fields confidential. Without a decision, the first export
either leaks a confidential field to every role or drops it for everyone, and both are a surprise.

The web-interface design (`docs/design/web-ui.md`) shows masked values (`•••••`) with an
explanation, and shows a masked field's provenance withheld as well.

## Decision

- **Clearance is configuration, not code.** Deployment configuration carries a map from
  application role to the highest sensitivity that role may read. Shipped defaults:
  administrator and auditor `restricted`; data steward `confidential`; operator and read-only user
  `internal`. A deployment can lower or raise any of them; it cannot grant a collector client
  anything, because collectors never read.
- **Enforcement is one function on the read path**, applied to current-record reads, identifier
  lookups, list results, search predicates, provenance and exports. A field above the caller's
  clearance is returned as `{"masked": true}` with no `value` and no provenance block. The value
  does not reach the browser.
- **A predicate on a field the caller cannot read is refused** with `403`, not silently dropped
  and not evaluated. Matching on a value you may not see is a read of that value. This also means
  a confidential field may be `searchable` without becoming an oracle.
- **Exports omit masked fields entirely** rather than emitting blank columns, and the export job
  records the clearance it ran under, so two people running the same profile can explain why their
  files differ.
- **The interface says why.** A masked field renders as masked with the reason, not as empty, and
  the column chooser shows it disabled rather than hiding it, so nobody re-asks for a field they
  are not cleared for.

This adds an invariant to `docs/INVARIANTS.md` when accepted: *fields above the caller's clearance
are masked by the API, never by the interface* (enforced by tests per role, strength Enforced).
That edit is not in this batch.

## Alternatives considered

- **Per-user clearance claims from the identity provider.** More expressive than per-role, and the
  natural second step for an organization that already models clearances in its directory. It
  needs claim mapping, a precedence rule when claims and roles disagree, and a story for what
  happens when a claim is absent. Rejected for v1 as unnecessary complexity; the configuration map
  can later take a claim name as an override without changing the enforcement point.
- **No masking in v1; treat `sensitivity` as documentation.** Simplest, and defensible if no
  deploying organization needs it. Rejected because the field already exists in the schema and the
  requirements already promise backend-enforced authorization of "authorized" data: leaving the
  label inert invites someone to build browser-side masking later and believe it is security.
- **Masking in the browser.** Rejected outright. It violates §12.2 and R2 of the UI contract, and
  the value would be in the page source.
- **A separate "sensitive fields" allow-list per role, outside the schema.** Duplicates the
  schema's own classification and drifts from it.

## Consequences

One more deployment-configuration surface to document and validate, and a per-role test matrix on
every read path — including the ones that do not look like reads, such as sorting, filtering and
export. `restricted` gains no further behaviour in v1 beyond being above `confidential`; if a
deployment needs break-glass access with its own audit trail, that is a later decision.

Exports stop being reproducible across people, by design. The audit record of the clearance used
is what keeps that explainable.

The cost of changing our minds later is low in one direction (loosening a role's clearance is a
configuration edit) and high in the other (tightening it after values have been exported).
