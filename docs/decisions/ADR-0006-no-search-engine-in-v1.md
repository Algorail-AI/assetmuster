# ADR-0006: No search engine in version 1; field index projection

**Status:** Accepted
**Date:** 2026-09-07

## Context

Users need to search, filter, and sort by fields the organization defines in configuration.
An always-on search cluster is the obvious answer and the most expensive, most operationally
demanding component the product could add.

## Decision

Version 1 answers search, filter, and sort with a field index projection inside the inventory
table: one small item per (indexable field, value, asset), sharded for low-variety fields, with a
query planner that starts from the most selective predicate and caps candidate sets. No
OpenSearch, no Neptune, no relational search index. The design and its known limits are in
[docs/design/data-model.md](../design/data-model.md), section 6.5.

Full-text search across free-form fields is out of scope for version 1.

## Alternatives considered

- **OpenSearch Serverless.** Real full-text and aggregation, at a recurring cost that dwarfs the
  rest of the stack for a small deployment, plus a second copy of the data to keep consistent.
  Kept as the documented next step if the field index hits its limits.
- **Athena over S3 exports.** Fine for ad hoc analytics, too slow for interactive UI filtering.
  Planned as the analytics path, not the search path.

## Consequences

Search is exact-match and prefix-match on configured fields, sorted by one field at a time.
Multi-field filters cost several reads. Inventories in the hundreds of thousands of assets should
expect to add a search projection; the tables do not change when they do.
