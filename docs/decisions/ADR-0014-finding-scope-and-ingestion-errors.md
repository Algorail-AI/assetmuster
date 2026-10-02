# ADR-0014: Findings stay asset-scoped; ingestion errors stay with batch receipts

**Status:** Proposed
**Date:** 2026-10-02

## Context

Findings are keyed `FINDING#<assetId>` / `<kind>#<field>` (data-model.md §6.3). Every finding is
therefore about one asset: a conflict on a field, a missing required field, a suspected duplicate,
a stale or unreported asset, a manual value due for review.

The web-interface design puts one more kind in the same list: an **invalid submission** — a batch
from the facilities spreadsheet where 14 of 22 observations were rejected, with the per-field
problems. That has no asset, because a rejected observation is never correlated or stored as
evidence. The design shows it in the findings list because that is where a steward or operator
looks for "what is wrong with my data today".

So either findings gain a scope, or the screen reads two endpoints.

## Decision

Findings keep their asset-scoped key. Ingestion errors keep living with the **batch receipt** on
the control table, where ingestion already records accepted, duplicate and rejected counts and the
per-observation problems.

The Findings screen presents them as one more tab, backed by a different endpoint
(`GET /v1/sources/{sourceId}/batches` and its per-batch detail, Phase 2). The tab's rows are
labelled with the source and the batch rather than an asset, and link to the source detail page
where the rejections are expanded with their `path` and `message` pairs. The screen is unified; the
data model is not.

The two kinds also behave differently, which is the substantive reason and not just a storage
preference:

| | Asset finding | Ingestion error |
|---|---|---|
| Subject | one asset | one batch from one source |
| Resolved by | a steward decision, a manual value, a lifecycle change | fixing the source or the collector |
| Audience | data steward | operator, administrator |
| Lifetime | open until resolved or acknowledged | historical: the batch is over |
| Retention | follows the asset | follows the batch receipt |

## Alternatives considered

- **Generalise the key to `FINDING#<scope>#<scopeId>`** (asset, source, collector, batch,
  platform). More uniform, and one endpoint for the screen. It costs a key change before Phase 2
  has written a single finding, a scope dimension on every finding query and GSI, and a definition
  of "resolved" that spans things resolved in completely different places. It buys nothing a user
  can see, because the screen can join two lists.
- **Leave invalid submissions out of the findings screen** and show them only under the source.
  Defensible, and it is where the detail lives anyway. Rejected because the one question an
  operator asks on a bad morning — "why is this source failing?" — then has no answer on the
  screen that exists to list what is wrong.
- **Write a synthetic finding against a placeholder asset.** A fake asset ID to satisfy a key
  shape. Rejected: it violates the idea that an asset ID denotes a thing in the inventory.

## Consequences

No migration, no key change, and the Phase 2 findings work stays as scoped as it is today. The
interface carries a small cost: two endpoints behind one set of tabs, with two row shapes and two
empty states, and a count in the navigation that is the sum of both.

If a later phase needs findings about a collector or the platform itself (a certificate expiring, a
collector that has never submitted), this decision is the one to revisit — at that point the scope
dimension may be worth its cost, and the batch-receipt endpoint would fold into it.
