# ADR-0015: Read-API shapes for the web interface

**Status:** Proposed
**Date:** 2026-10-02

## Context

`docs/api/openapi.yaml` has seven paths: observations, batch observations, sources, collectors and
schema. Every read the web interface needs — inventory, asset detail, history, review, findings,
exports, audit, health — does not exist yet. The prototype in `docs/design/prototype/` is the first
concrete statement of what those reads must return, and `docs/design/web-ui.md` §4 lists them.

The access patterns are already designed (data-model.md §7, A1 to A13), so this record is about the
handful of **shapes** where the interface needs something the data model does not currently state,
and about conventions that must hold across all of them so screens do not each invent their own.

## Decision

**Conventions, on every read.**

- Opaque `nextCursor`, absent when the page is the last. No offsets, no page numbers, no totals
  (ADR-0005, data-model.md §6.5). A count that is shown is labelled approximate.
- Errors keep the ingestion shape: `{"requestId", "error", "problems": [{"path", "message"}]}`.
- The three silences are distinguishable on the wire: a field **absent** from `attributes` was
  never reported; `{"value": null}` was reported empty; a field that does not apply to the asset
  type is absent from the **schema** for that type, so the interface derives inapplicability from
  `GET /v1/schema` and never from the record.
- Masking follows ADR-0012: `{"masked": true}`, no value, no provenance.

**Five shapes the data model does not state today.**

1. **Facet counts for filters.** The filter rail shows a count beside each value of a
   `lowCardinality` field. `IDXSTAT` holds an approximate item count and distinct-value count per
   field index, not per value, and its exact shape is an open item (data-model.md §11). Extend it
   with per-value counts **for `lowCardinality` fields only** — the fields whose distinct values
   are already bounded and whose index is already sharded — maintained by merge and refreshed by
   the freshness job. `GET /v1/facets?filter=…` returns them for the current filter. Fields that
   are not `lowCardinality` get no counts, and their filters are free-text predicates, not
   checkbox lists.
2. **Per-field freshness.** An asset carries one `freshnessStatus`, but the schema allows
   `freshnessHours` per field. The asset read returns both: the asset status, and `fieldFreshness`
   for the fields that declare an override. The dashboard's "meets its freshness requirement"
   counts the **asset's** threshold only; field overrides surface as findings, not as a second
   percentage.
3. **Per-source projection.** `GET /v1/assets/{assetId}/sources` returns, for each source
   reporting the asset, its latest effective values and whether it is late against its expected
   frequency. This is the source view from data-model.md §5, exposed as its own read rather than
   embedded in the current record, because it is a different projection and the record has a size
   budget (§6.4).
4. **Merged-away assets resolve.** `GET /v1/assets/{assetId}` for an ID that was merged into
   another returns `200` with `{"mergedInto": "<assetId>"}` and no attributes, so the interface can
   say "this record was merged" and follow the link. A bare `404` cannot tell a typo from history,
   and old exports and links carry merged IDs forever.
5. **Search suggestions.** `GET /v1/suggest?q=…` returns candidate predicates as
   `{field, label, operator, approximateCount}` with `operator` one of `equals` or `startsWith`,
   plus identifier matches as `{identifierType, namespace, assetId}`. There is no `contains`
   operator, now or later, without a new ADR superseding ADR-0006. The suggestion list is how the
   interface tells people what search can do, instead of a box that looks like a web search and is
   not.

Everything else follows the access-pattern table directly: `GET /v1/assets` over the planner
(A3), `GET /v1/assets/{assetId}` from `ASSET#id`/`CURRENT` (A1), `/observations` from the `byAsset`
GSI (A5), `/changes` from `CHANGE#` (A5), `/assignments` from `ASSIGN#` (A8), `/identifiers` from
the claim and lookup items (A4), `GET /v1/review` from the control GSI (A10), `GET /v1/audit` from
`AUDIT#date` (A12).

Built 2026-10-25, read-only: `GET /v1/review` and `GET /v1/review/{itemId}`. The list reads the
control GSI's `open` partition (A10), newest first; the read role may query that partition and no
other (not `enabled` or `disabled`, which list sources and collectors). The item read also fetches
the held-back report at its observation key, so the read role may get those items, projected to
their own attributes, and nothing else in the observations table. IAM cannot tell a held-back report from any other, so the
role can fetch any report still in the table by key, with values unmasked: masking is done by the
read code, as it already is for current records, which also hold confidential values. The
stricter alternative, copying the report into the review item when the worker parks it, would
change the pipeline's write path, rebuild and restore, and was not taken (security review,
2026-10-25).

Built 2026-10-27: search on `GET /v1/assets` (A3), with `where=field:equals:value` or
`field:startsWith:text` (up to four, all of which must match), `sort` and `order`, read from the
field index through the planner in data-model 6.5. A filter or sort on a masked field is refused
with 403 before the index is read. The read role may query `IDX#` partitions for their keys and
asset ids only (`pk`, `sk`, `assetId`, with a mandatory projection); the export role may not. The
cursor holds positions, not DynamoDB keys, and the server rebuilds each start key inside the
range the search may read. The search suggestions and facet counts above wait for `IDXSTAT`.

Built 2026-11-03: `GET /v1/assets/{assetId}/changes` (A5), the asset's change history (ADR-0017
section 8), newest first, cursor-paged by whole entries, a page stopping early once about 1 MB is
read. Reads are strongly consistent, and an entry found missing a part (a query can see some of a
transaction's items before the rest) is read once more before the page moves past it. Every role may read it (maintainer decision; web-ui.md had proposed auditors and up). Fields
are masked by the record's rule under the active schema, keeping only the field name. The change
log is its own partition, `CHANGE#<assetId>`, so the read role's new grant is `Query` on `CHANGE#*`
with a mandatory projection of an entry's own attributes; it still cannot list an asset's
`ASSET#` partition, which holds source views and ledger entries.

## Alternatives considered

- **One fat asset endpoint** returning the record, identifiers, per-source views, observations and
  findings together. Fewer round trips, one shape to version, and an unbounded response that fights
  the 400 KB item budget and makes the common case (open a page, read five fields) pay for the rare
  one. Rejected; the separate reads are cursor-paged and cacheable.
- **GraphQL.** Would let the interface ask for exactly what each screen needs. Rejected: a second
  authorization surface over the same data, and masking (ADR-0012) would have to be re-implemented
  per resolver.
- **Exact totals, computed per query.** A full partition scan per filtered list. Rejected by
  ADR-0005 and by the planner's candidate cap.
- **Per-value counts for every indexed field, not just `lowCardinality` ones.** Unbounded counter
  cardinality on fields like hostname, for a count nobody reads.
- **A 404 or a 301 for merged assets.** `404` loses history. A redirect is tempting and would work
  for a browser, but the interface wants to *say* that a merge happened, with the reason and a
  link, rather than silently landing somewhere else.

## Consequences

The interface can be built against this contract before the endpoints exist, and each phase
delivers the reads its screens need (web-ui.md §2). Three of the five shapes above are small
additions to work already planned — facet counters extend `IDXSTAT`, `fieldFreshness` extends the
freshness job, the per-source read exposes a projection that merge already maintains. Two are new
behaviour that must not be forgotten: the merged-asset response, and the suggest endpoint that
keeps the search box honest.

The per-value counters are the only item with ongoing write cost: merge maintains them on every
indexed-value change for `lowCardinality` fields, and a drift between counter and reality is
acceptable because the interface labels the number approximate. If the counters prove expensive,
the fallback is checkbox lists with no counts, which costs the rail some usefulness and nothing
else.
