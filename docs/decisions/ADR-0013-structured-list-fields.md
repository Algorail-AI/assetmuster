# ADR-0013: Repeated structured values use an `object` field, not a list of records

**Status:** Proposed
**Date:** 2026-10-02

## Context

The web-interface design shows network interfaces on the asset detail page as a small table of
`name`, `MAC` and `IPv4 addresses` — one row per interface. The design brief's example schema asks
for exactly that: "Network interfaces | list of objects (name, MAC, IPv4 addresses)".

The implemented schema does not allow it. `shared/src/schema/definition.ts` declares list entries
as `items: fieldTypeSchema.exclude(['list', 'object', 'artifact'])`, and the value validator
returns "nested lists and objects are not supported inside a list". A list is a list of scalars.

This is the first time a mockup has asked for a schema change, so it is worth being explicit about
what the alternatives cost rather than widening the type system to match a picture.

The decisive constraint is that **nothing queries this field**. MAC and IPv4 are *identifier
types* in the schema, with their own claim and lookup items (`ID#<type>#<namespace>#<normalized>`),
so "which asset has 192.0.2.42" is already answered by the identifier index. The attribute only
has to render truthfully and survive export.

## Decision

Repeated structured values are modelled as a single field of `type: object`, keyed by the natural
name of each entry, with the entry's fields inside:

```yaml
- name: networkInterfaces
  label: Network interfaces
  type: object
  appliesTo: [physical-system, virtual-system, network-device]
```

```json
{ "eth0": { "mac": "02:00:5e:10:00:01", "ipv4": ["192.0.2.24"] } }
```

The schema already permits this: `object` accepts any non-array object, bounded by the 1 KB
serialized cap that applies to every field. List `items` stay scalar; no type-system change ships
for this.

The interface renders an `object` field whose values are themselves objects as a sub-table, and an
`object` field whose values are scalars as key/value pills (cloud tags). It must tolerate a shape
it did not expect — a missing key, a scalar where an object was expected — and degrade to key and
value rather than throwing, because the inner shape is convention, not contract.

Field-level validation of the inner shape is **not** available. A deployment that needs it should
validate at the collector, which is where the data is produced.

## Alternatives considered

- **Add a `record` item type so lists may contain structured entries.** The honest way to express
  this, and the right answer eventually. It touches the schema validator, the value validator and
  normalization, the per-field 1 KB budget, the indexable-value rules (a record cannot be the
  prefix of a sort key), merge strategy (replace the whole list, or reconcile entry by entry, and
  if the latter, keyed by what), and CSV flattening. That is a batch of its own with a migration
  story, for a field nothing queries. Revisit when a deploying organization needs validated,
  per-entry reconciliation of repeated structures.
- **Parallel scalar lists** (`network.macAddresses`, `network.ipv4Addresses`). Fully validated and
  indexable, and the cheapest thing to build. Rejected because it loses the pairing: for a machine
  with four interfaces, nobody can tell which address is on which NIC, which is precisely what an
  operator reading the page wants to know.
- **One asset per interface, joined by a relationship.** The `REL#` key slot is reserved, but there
  is no relationship graph in v1 (data-model.md §10), and interfaces are not assets by any
  definition the product uses.
- **Encode each entry as a delimited string in a scalar list** (`"eth0|02:00:5e:10:00:01|192.0.2.24"`).
  Keeps the pairing with no schema change, and makes every consumer a parser. Rejected.

## Consequences

The prototype's network section stands as drawn, with no schema change and no new validation
surface. The interface carries the cost: it must render a loosely-typed object defensively, and the
asset-detail page says plainly that the sub-table's inner fields are convention.

Because the inner shape is unvalidated, two sources can disagree about the key names inside the
same field and merge will not notice — the whole object is one value, won by one source under the
field's merge strategy. If that becomes a real problem, it is evidence for the `record` item type
rather than a reason to patch around it.

Export flattens an `object` field as its serialized JSON in one column. A profile that needs
columns per interface is a reporting problem, not a schema problem.
