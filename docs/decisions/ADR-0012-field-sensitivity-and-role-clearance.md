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
- **Exports omit masked fields entirely** rather than emitting blank columns (a value withheld
  for a reason other than clearance is an empty cell: see the 2026-12 amendment), and the export job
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

## Amendment: masking by asset type and recorded revision (2026-12, security batch 2)

Clearance was the only question the masking function asked. Two more cases could show a value
under a definition it was never recorded under, so the one rule now asks four questions, in this
order, and a value (with its provenance) is shown only if every answer is yes:

1. **Is the asset's type in the active schema?**
2. **Is the field defined, and does it apply to that type?** A value left on a record from before
   a field's `appliesTo` was narrowed is not shown.
3. **Does the caller's clearance cover the field?**
4. **Can the value be verified as recorded under the field's current definition?** When a
   field's name was removed and added again on a type, or changed incompatibly (another type,
   list item type or normalization; integer to number is compatible, since the stored form does
   not change), a value recorded before that meant something else. Each field on each type has a
   *lineage* (ADR-0017 section 5): since which revision it has meant what it means now, and
   whether it applied before that under a definition that ended, or the history cannot show that
   it did not (*broken*). A value of an unbroken field is shown whatever revision it names. A
   value of a broken field is shown only if the revision it was recorded under is a whole number
   from 1 to 999,999,999, written as Muster writes it, from the start of the current definition
   to the active revision. That revision is the observation's frozen revision from the value's
   provenance, or, for a genuine schema default (marked as one, chosen by a `default:` rule and
   not an observation winner's, with none of an observation's metadata), the revision of the
   merge that applied it. An observation's provenance counts only when its source and
   observation ids are written as ingest writes them. Nothing falls back to another revision.
   An older revision that is missing, mislabelled or does not compile makes every field broken
   after it, and past the lineage limit every field is broken from the active revision, so only
   values recorded under it are shown. A value that fails is *ambiguous*: it cannot be verified,
   which does not mean it was recorded under an earlier definition.

A value that fails is `{"masked": true, "reason": ...}`, the reason being the first question it
failed: `not-applicable` (1 or 2), `clearance` (3) or `ambiguous` (4). The reason is optional in
the API and the screens use it to say why; they say "above your clearance" for any other.

- **Where the type and revision come from.** Asset detail, list and search summaries, review
  candidates and exports use the record's type and each value's provenance. History takes the
  type from the asset's current record too, stored apart from the change log and read strongly
  as the entries are (an asset's type never changes): an entry whose header names another type,
  or every entry when the record gives no type, has every change masked, and each entry is
  judged on its own, so it reads the same on any page. Each side of a change is judged on its own
  provenance: a side withheld, or present without provenance naming an observation or a genuine
  default, masks the whole change. A held report's own type and revision decide every field and
  every namespace taken from a field; a revision not written as Muster writes it is left out of
  the reply.
- **403 versus a withheld value.** A field the caller may not read is still refused whole with
  `403` when a request names it. A value withheld for any other reason is masked where it appears
  (an empty cell in an export) and the rest of the response is unchanged. The one exception is
  search: a filter or sort on a broken field is refused with `409 ambiguous-history`, once the
  request's form and every name (`400`), every field's clearance (`403`) and whether each is
  searchable or sortable (`400`) have been checked, each step over every filter and the sort so
  the answer does not depend on their order, and before any filter's value is read or anything
  is read from the table, since the index walk and its cursor would read and order by the
  withheld values. A field added later, a type added later, and a field newly applied to a type
  stay searchable.
- **Trust assumption.** The revision in provenance is written by processing (ADR-0017), which
  freezes it from the revision an observation was accepted under. The read path trusts it as it
  trusts the value beside it; it does not re-validate a value against an older definition.
- **Cost.** Lineage is computed once per function instance and active revision, forward from
  revision 1, with individual strongly consistent reads of the older revisions under the read
  and export roles' existing permissions; a new activation reads only the new revisions. Past
  100,000 type and field pairs the history is not trimmed: every field is treated as broken and
  the function logs a warning naming the limit. Each page of history also reads the asset's
  current record strongly, one read under the read role's existing permission.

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
