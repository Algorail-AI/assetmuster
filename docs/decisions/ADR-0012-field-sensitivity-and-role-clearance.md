# ADR-0012: Field sensitivity maps to role clearance in deployment configuration

**Status:** Accepted (2026-11-04, with the amendments below; built in #78)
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
It is INV-S7.

## Amendments at acceptance (2026-11-04, #78)

The maintainer made three decisions; the rest are the agent's routine choices, recorded here.

1. **`public` is dropped** (maintainer). Sensitivity has three levels: `internal` (the default when
   a field has none), `confidential` and `restricted`. Every role reads `internal`, so a fourth,
   lower level meant nothing. The schema compiler refuses `public` with a message saying to use
   `internal`, in every schema it compiles, stored revisions included. No deployment outside dev
   had a schema, and dev's had no `public` field, so there is no compatibility path.
2. **The default ceilings are accepted** (maintainer): administrator and auditor `restricted`,
   steward `confidential`, operator and reader `internal`. A deployment changes any of them with
   the `clearance` setting; a role left out keeps its default, and an unknown role or level fails
   at synth time.
3. **Confidential and restricted fields stay in the field index** (maintainer; search part 3's
   security review, finding S1). A cleared role may search and sort on them. Anyone else is
   refused with `403` before the index, a cursor or a record is read. The read role could already
   read the values whole from current records, so the index exposes nothing new.

Routine choices:

- **The IAM routes get the administrator's ceiling**, since ADR-0016 gives them administrator
  authority. Lowering the administrator's ceiling lowers theirs. Any IAM principal that may invoke
  `/iam/*` can therefore export what an administrator can; the deployment guide says to grant
  that only to roles meant to hold administrator authority (security review S2). A lowered
  administrator ceiling is a default view, not a boundary: administrators control the schema and
  could relabel a field (security review S1).
- **A person in several roles gets the highest of their ceilings**, the way any one role can open a
  route. A person with no role reaches no read route.
- **A field the active schema does not define is masked for every caller**, so anything unexpected
  stays hidden.
- **Masking follows the active schema at read time**, history included: relabel a field and the
  next request uses the new label.
- **Exports:** the default column set leaves out fields above the caller's ceiling, and naming one
  is refused with `403`. The audit line records the ceiling, the authority (a person or IAM) and
  the person's roles, never a value. Saved export profiles are not built; when they are, they
  follow the same rule.
- **The screens learn the ceiling from the API.** `GET /v1/schema` returns `clearance`, computed
  from the caller's roles; the browser never computes it from the token, and the map is not in the
  web page's public `config.json`. The screens use it only to say why a field is hidden and to
  disable what the API would refuse.
- **The schema route hides value-bearing settings above the ceiling.** A field's `default` becomes
  a real asset value, so for a field above the caller's ceiling the response keeps only the
  descriptive keys: name, label, description, type, items, appliesTo, sensitivity, display,
  exportable, includeInDefaultExport, searchable and sortable. Everything else, `default`,
  `allowedValues` and `validation` included, is dropped. The stored document is unchanged.
- **Delivery:** the map reaches the admin, read and export functions only, as `MUSTER_CLEARANCE`.
  A separate parser reads it when they start; missing or malformed, the function refuses to start,
  so every request gets a `500` and nothing is shown unmasked. Ingestion, archiving, processing,
  the sweeps and rebuild never see it.
- **Identifier lookups** have no route yet; when one is built it uses the same masking function.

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
