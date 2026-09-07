# Muster data model

**Status:** Approved direction, revised after review (2026-09-07)
**Scope:** How Muster stores observations, resolves identity, merges values into a current asset
record, and answers queries. This document is the reference the code is written against; the
decision records under `docs/decisions/` capture *why* the choices below were made.

---

## 1. The one idea everything hangs on

Muster never lets an input overwrite the inventory directly. Every input, whether from a script on
an old Unix box, a cloud API, a CSV import, or a person typing in the web UI, becomes an
**observation**: "source S saw asset-ish thing X with these values at time T." Observations are
immutable evidence and are retained.

From observations, deterministic code produces the **current record** for each asset. The current
record says what Muster believes right now, and for every field it says *which* observation that
belief came from and *which rule* selected it. If the rules change, the current record can be
rebuilt from the observations.

```
collectors / imports / UI edits
        |
        v
   observation  (immutable, attributed, timestamped)          <- EVIDENCE
        |
        v
 identity resolution  -->  "this is asset A" / "this is new" / "ambiguous, ask a human"
        |
        v
   source view  (latest report per source per asset)          <- derived
        |
        v
      merge  (per-field precedence rules from the schema config)
        |
        v
  current record + field index  (value + provenance per field) <- derived
```

**Evidence versus projection.** Observations and the observation-to-asset assignment history are
evidence. Source views, current records, field index items, and type listings are **projections**:
derived state that is convenient to read and always rebuildable from evidence. A `rebuild`
administrative command regenerates every projection from retained observations. Disaster recovery
and debugging both lean on this: if a projection looks wrong, rebuild it; if evidence is wrong, the
fix is a new observation or an audited assignment change, never an edit.

## 2. Vocabulary

| Term | Meaning |
|---|---|
| **Asset** | A thing Muster tracks. Physical box, VM, cloud resource, container, switch, whatever the schema config allows. Has a Muster-generated `assetId` that never changes. |
| **Asset type** | Configured category (`virtual-system`, `network-device`, ...). Drives which fields apply and which correlation rules run. |
| **Source** | A registered origin of observations (a scanner, a cloud account crawler, a spreadsheet import, "manual"). Has an ID, an owner, allowed asset types, allowed fields, a default priority, and a default observation mode. |
| **Collector** | The registered machine identity that submits on behalf of one or more sources. Collectors authenticate; sources are what the data is attributed to. |
| **Observation** | One report from one source about one asset-ish thing at one time. Contains identifiers and attribute values. Immutable. |
| **Assignment** | The auditable association between an observation and an asset. Changing which asset an observation belongs to writes a new assignment; the old one is marked superseded, never deleted. |
| **Identifier** | A value that helps decide which asset an observation is about: hostname, cloud resource ID, serial, MAC, source-native ID. Identifiers are evidence with a strength level, never the primary key. |
| **Source view** | The most recent effective report from a given source for a given asset, kept as its own item so the merge does not have to re-read history. A projection. |
| **Current record** | The merged, per-asset item the UI, exports, and API read. Every field value carries provenance. A projection. |
| **Manual value** | A value a data steward set by hand. Stored as an observation from the `manual` source plus an override item with owner, timestamps, and lifetime semantics. |
| **Curation state** | Whether an asset is merely `discovered` (seen by a collector, nobody has claimed it) or `managed` (someone has confirmed it matters). Same record shape either way. |
| **Artifact** | A large piece of evidence (scanner output, policy document, configuration dump, SBOM) stored in S3 and referenced from DynamoDB by location, hash, type, and size. |

Naming follows the requirements document (`assetId`, `assetType`, `attributes`). The implementation
brief's `entityId` is the same concept.

## 3. Observations

### 3.1 Envelope

```json
{
  "sourceId": "example-cmdb",
  "collectorId": "example-collector-01",
  "observationId": "src-unique-id-or-ulid",
  "observedAt": "2026-09-07T15:31:20Z",
  "assetType": "virtual-system",
  "observationMode": "snapshot",
  "scope": ["deviceName", "physicalLocation", "os.release"],
  "identifiers": { "hostname": "synthetic-host.example", "sourceNativeId": "example-12345" },
  "attributes": { "deviceName": "synthetic-host", "physicalLocation": "example-location" },
  "artifacts": [
    { "kind": "scanner-output", "uri": "s3://.../raw/...", "sha256": "...", "mediaType": "application/json", "bytes": 48213 }
  ]
}
```

`observationId` is unique per source; the same ID resubmitted is an idempotent no-op. Everything
else about the envelope is documented in the OpenAPI specification; this section covers only the
semantics that affect the data model.

### 3.2 Snapshot versus patch: what an absent field means

A source that reports `{hostname, ip}` today and `{hostname}` tomorrow could mean "the IP is gone"
or "this poll did not collect IP." Those are different facts, so the envelope says which:

| `observationMode` | Field in `scope` but absent from `attributes` | Field not in `scope` | Explicit `null` |
|---|---|---|---|
| `snapshot` | Source no longer reports it: the source view **retracts** the field | Unchanged in the source view | Source asserts the value is empty: source view holds an explicit empty value |
| `patch` | Unchanged in the source view | Unchanged in the source view | Same as snapshot |

If `scope` is omitted in snapshot mode, scope is every field the source is registered as allowed to
report. Every registered source declares its default mode; registration fails without one. An
observation may override the source default.

A source view retraction feeds two things: the merge (that source no longer competes for the field)
and a **finding** ("source S used to report field F for this asset and stopped"), which is distinct
from a source that stopped reporting entirely.

### 3.3 Immutability and assignment

The observation item never carries an `assetId`. Which asset it belongs to is recorded in a separate
**assignment** item:

```
observationId, sourceId, assetId
assignedAt, assignedBy (resolver rule name or steward identity), reason
supersededAt, supersededBy   (set when a later assignment replaces this one)
```

Correcting a bad match writes a new assignment and marks the old one superseded. Nothing about the
observation changes, and the history of what Muster believed the observation meant is preserved.

### 3.4 Retention: what is guaranteed

Observations are the evidence the product's provenance claims rest on, so retention is a policy
decision, not a cost optimization.

| Copy | Default | Purpose |
|---|---|---|
| Normalized observation in DynamoDB | 400 days, then expired | Hot copy for API reads, history views, rebuilds |
| Archived observation in S3 (cold storage tier) | Retained indefinitely | Permanent evidence; input to rebuilds beyond the hot window |
| Raw request payload in S3 | Retained indefinitely, cold tier after 90 days | Exact bytes received, for disputes and forensics |
| Change log in the inventory table | Indefinite | Answers "why did we believe X in January" without reading observations |
| Assignment history | Indefinite | Answers "which asset did this observation belong to, and who changed it" |

Every observation is written to S3 at ingestion time, before it is ever eligible to expire from
DynamoDB. The hot window, the archive tier, and whether archival is enabled at all are deployment
configuration. DynamoDB's expiry mechanism is approximate (items typically disappear within a
couple of days of their expiry time); a deployment that must enforce exact retention runs the
scheduled deletion job instead of relying on expiry alone.

## 4. Identity

### 4.1 The asset ID is internal and permanent

`assetId` is a Muster-generated ULID (a sortable 26-character ID; think of it as a UUID that sorts
by creation time). It is never an IP, hostname, ARN, serial, or MAC. Those change; the asset ID does
not. A VM rebuilt from a new image keeps its `assetId` if the organization's rules say it is the same
logical asset; the old cloud ID becomes a historical identifier with an end date.

### 4.2 Identifiers are evidence with a strength

Each identifier type is declared in the schema config with a normalization rule and a strength:

| Strength | Meaning | Examples |
|---|---|---|
| `strong` | Within its namespace, the value denotes exactly one asset incarnation. Two live assets must not hold the same value. | cloud resource ID from an authenticated API, hypervisor VM ID, manufacturer serial within a vendor namespace, source-native ID within a source |
| `weak` | Useful evidence, routinely shared or reused. | IP address, hostname without domain, display name, MAC on virtual NICs |

Each identifier attached to an asset is stored as its own item:

```
type, value, normalized, strength
sourceId, observationId
validFrom, validTo      (validTo set when the identifier moved elsewhere or was retired)
```

### 4.3 Strong identifiers are claimed, not just indexed

The reverse lookup item `ID#<type>#<normalized>` -> `assetId` doubles as a **claim** for strong
types. When the resolver decides an observation describes a new asset, it creates the asset and
claims every strong identifier in the observation with a conditional write that fails if the claim
already exists. If any claim fails, another collector created the asset a moment earlier; the
resolver discards its provisional asset and re-runs resolution against the asset that now owns the
identifier. This prevents concurrent duplicate creation without ever auto-merging two existing
assets. Weak identifiers are indexed the same way but never claimed exclusively.

### 4.4 Resolution has three outcomes, and only three

For each incoming observation, the resolver evaluates the configured correlation rules for its
asset type. Rules are ordered and each names the identifier types it uses, whether the match is
exact or normalized, and a confidence score.

| Outcome | When | What happens |
|---|---|---|
| **Match** | Exactly one asset satisfies a rule at or above the confidence threshold | Assignment written; merge runs |
| **New** | No rule matches any asset | Asset created with curation state `discovered`; strong identifiers claimed; assignment written; merge runs |
| **Ambiguous** | Two or more assets match, or the best match is below threshold | Observation stored and parked in the review queue; **no assignment, no merge**. A steward resolves it (attach to A, attach to B, create new) and the decision is recorded with reason and actor |

Muster never auto-merges two existing assets. Duplicate *detection* produces a finding a steward
acts on; merge and split are manual, audited, and reversible because the observations and their
assignment history still exist.

## 5. Merge (reconciliation)

Merge is a pure function:

```
inputs:  schema version (field definitions incl. per-field merge strategy and source precedence)
         source registry version (default priorities, authoritative-field grants)
         source views for the asset (latest effective report per source)
         manual override items for the asset
output:  current record (value + provenance per field), list of conflicts and findings
```

Per field, the strategy comes from the schema config. Supported strategies in v1:

| Strategy | Behaviour |
|---|---|
| `manual_then_precedence` (default) | Live manual override wins; otherwise walk the field's source precedence list; otherwise fall back to global source priority; ties broken by most recent `observedAt` |
| `precedence` | Same, but manual values are ignored for this field (field is not manually maintainable) |
| `freshest` | Most recent `observedAt` wins regardless of source |
| `authoritative_only` | Only sources explicitly granted authority over this field are considered; others are recorded as conflicts |

A **conflict** is recorded when two sources with different values are both eligible and the rule
picks one. The current record keeps the winner; the conflict finding lists all candidate values with
their sources so the UI can show "other sources say...".

### 5.1 Provenance says which observation and which rule

```
"deviceName": {
  "value": "synthetic-host",
  "sourceId": "example-cmdb",
  "observationId": "obs-01J...",
  "observedAt": "2026-09-07T15:31:20Z",
  "manual": false,
  "rule": "precedence:deviceName",
  "schemaVersion": "1.4",
  "sourceRegistryVersion": "2026-09-01T12:00:00Z",
  "mergeEngineVersion": "1.0"
}
```

The same observations can yield a different current value after a precedence change. The three
version fields make "why is this the current value" answerable with more than "the software
decided": the observation supplied it, this rule under this schema and registry version selected
it, and this engine version applied the rule. The schema version and source registry version are
recorded in the control table; the engine version is the code's own.

### 5.2 Manual values

Manual overrides have explicit lifetime semantics, chosen when the steward sets the value:
`until-released` (permanent until someone clears it), `until <date>` (expires, then precedence
resumes), or `unless <sourceId> reports` (a specific authoritative source may supersede it). The
override never deletes the underlying observations.

### 5.3 When merge runs

On every accepted observation (cheap: it reads source views, not history), on every manual change,
and for every asset when the schema or source registry changes (a batch job that records the new
versions in each field's provenance).

## 6. Storage layout

### 6.1 Three DynamoDB tables, split by lifecycle and blast radius

| Table | Holds | Why separate |
|---|---|---|
| **observations** | Every observation (append-only), assignments, batch receipts | Evidence. Different retention, different growth rate, streams feed processing, the ingestion role gets write here and nowhere else |
| **inventory** | Current records, identifier claims and lookups, source views, manual overrides, change log, field index, type listings | Projections plus manual values. Point-in-time recovery always on; read-mostly |
| **control** | Sources, collectors, schema versions, export profiles and jobs, review queue, findings, audit events | Configuration and workflow state; tighter write permissions; audited |

A single-table design would work technically, but three tables give a sysadmin three clear
lifecycles: back up and restore inventory on its own, expire observations on a schedule, and lock
down who can write configuration, all with plain IAM policies per table instead of key-prefix
conditions.

### 6.2 What lives in S3

| Prefix | Content | Lifecycle |
|---|---|---|
| `raw/<sourceId>/<yyyy>/<mm>/<dd>/<requestId>.json` | Exact request bytes | Cold tier after 90 days, retained |
| `observations/<sourceId>/<yyyy>/<mm>/<dd>/<observationId>.json` | Normalized observation, written at ingestion | Cold tier immediately, retained |
| `artifacts/<assetId>/<sha256>` | Large evidence referenced from DynamoDB | Retained; deduplicated by hash |
| `exports/<jobId>/...` | Generated export files | Expire per export config |
| `audit/<yyyy>/<mm>/<dd>/...` | Audit event stream copy | Per deployment config |

Everything in S3 is encrypted with a customer-managed key when the deployment configures one, and
bucket policies deny unencrypted writes.

### 6.3 Key patterns

All three tables use generic `pk` / `sk` string keys.

**observations**

| Item | pk | sk | Notes |
|---|---|---|---|
| Observation | `SRC#<sourceId>` | `OBS#<observedAt>#<observationId>` | Immutable. No `assetId`. Conditional put on `(pk, sk)` gives idempotency per source. `ttl` from retention config. |
| Assignment | `OBSID#<observationId>` | `ASSIGN#<assignedAt>` | Current one has no `supersededAt`. GSI `byAsset` (`assetId`, `observedAt`) lists an asset's observations in time order. |
| Batch receipt | `BATCH#<sourceId>` | `<receivedAt>#<requestId>` | Per-request outcome for partial-success reporting and replay protection. |

GSI `byObservationId` for direct fetch by ID; GSI `byAsset` on assignment items for history views.

**inventory**

| Item | pk | sk | Notes |
|---|---|---|---|
| Current record | `ASSET#<assetId>` | `CURRENT` | Envelope + `attributes` map with provenance + `identifiers` summary + `quality` + `freshness` + `artifacts` references |
| Identifier claim | `ASSET#<assetId>` | `IDENT#<type>#<normalized>` | One per identifier, with strength and validity window |
| Source view | `ASSET#<assetId>` | `SRC#<sourceId>` | Latest effective report from that source, after snapshot/patch semantics; merge input |
| Manual override | `ASSET#<assetId>` | `MANUAL#<field>` | Actor, timestamps, lifetime semantics |
| Change log | `ASSET#<assetId>` | `CHANGE#<ts>#<seq>` | Field-level diffs produced by each merge, with the selecting observation and rule; the history the UI shows |
| Relationship (reserved) | `ASSET#<assetId>` | `REL#<kind>#<otherAssetId>` | Not used in v1 |
| Identifier lookup / claim | `ID#<type>#<normalized>` | `ASSET#<assetId>` | Reverse index; conditional write on strong types; >1 live item on a weak type = ambiguous |
| Field index | `IDX#<field>` or `IDX#<field>#<shard>` | `<normalizedValue>#ASSET#<assetId>` | Only for fields marked searchable or sortable |
| Index statistics | `IDXSTAT` | `<field>` | Approximate item count and distinct-value count per field index, maintained by the merge and refreshed by the freshness job; used by the query planner |
| Type listing | `TYPE#<assetType>` | `ASSET#<assetId>` | Cheap "all assets of type X" |

GSIs: `byFreshness` (`freshnessStatus`, `lastObservedAt`) for the stale/expiring lists; `byCuration`
(`curationState`, `updatedAt`).

**control**

| Item | pk | sk |
|---|---|---|
| Source | `SOURCE#<sourceId>` | `META` (includes default observation mode, allowed fields, priority) |
| Source health | `SOURCE#<sourceId>` | `HEALTH` |
| Collector | `COLLECTOR#<collectorId>` | `META` |
| Schema version | `SCHEMA` | `V#<version>` (plus `ACTIVE` pointer item) |
| Source registry version | `SOURCEREGISTRY` | `V#<timestamp>` (snapshot of priorities and grants, referenced by provenance) |
| Export profile | `EXPORT#<name>` | `PROFILE` |
| Export job | `EXPORTJOB#<jobId>` | `META` |
| Review item | `REVIEW#<yyyy-mm>` | `<ts>#<reviewId>` with GSI on `status` |
| Finding | `FINDING#<assetId>` | `<kind>#<field>` |
| Audit event | `AUDIT#<yyyy-mm-dd>` | `<ts>#<eventId>` |

Audit events are also streamed to CloudWatch Logs (and optionally S3) so the DynamoDB copy is a
convenience, not the only record.

### 6.4 Item size

Current records carry one provenance block per field. At roughly 300 bytes per field with the
version fields, an asset with 200 fields is 60 KB, well under the 400 KB item limit. The current
record is not a dumping ground: normalized, queryable facts live in DynamoDB; anything large or
raw (scanner results, policy documents, configuration dumps, SBOMs, vendor output) is an
**artifact** in S3, referenced from the record by location, SHA-256, media type, size, source, and
timestamp. An observation whose normalized attributes exceed 300 KB is rejected with a clear error
telling the collector to submit the bulk as an artifact.

### 6.5 The field index, honestly

The `IDX#<field>` pattern gives search and sort over arbitrary configured fields without a
DynamoDB index per field. Because the sort key starts with the normalized value, querying the
partition returns assets **sorted by that field**, and a `begins_with` condition gives prefix
search. Two limits and how they are handled:

1. **Low-variety fields pile into one partition.** `IDX#status` with 100,000 assets all `active`
   is one hot partition. Fields the schema marks `lowCardinality` get a shard suffix
   (`IDX#status#3`) and reads fan out across shards. Configured, not automatic, so it is visible.
2. **Multi-field filters intersect in code, with a planner.** "os = rhel-8.9 AND location =
   bldg-23 AND systemId = ABC" is not three full reads and a blind intersection. The query layer
   consults `IDXSTAT`, starts from the most selective predicate (fewest expected matches), pages
   through that partition, and filters each candidate against the remaining predicates by reading
   its current record in batches. Candidate sets are capped; a query that would exceed the cap
   returns a clear "narrow your filter" error rather than timing out. If an inventory outgrows
   this, a search projection (OpenSearch or Athena over S3 exports) is the documented next step
   and does not change the tables above.

Index items are written in the same transaction as the current record, so they never drift.

## 7. Access patterns the design must satisfy

| # | Question | Table / key |
|---|---|---|
| A1 | Get asset by ID with provenance | inventory `ASSET#id` / `CURRENT` |
| A2 | List assets of a type, paged | inventory `TYPE#type` |
| A3 | Search/sort by a configured field, single or multi-field | inventory `IDX#field` via planner |
| A4 | Which asset has identifier X | inventory `ID#type#norm` |
| A5 | History of an asset | inventory `ASSET#id` / `CHANGE#`; observations GSI `byAsset` |
| A6 | All observations from a source in a time range | observations `SRC#id` / `OBS#from..to` |
| A7 | Did we already receive observation X from source S | observations conditional put |
| A8 | Which asset does observation X belong to, and did that change | observations `OBSID#x` / `ASSIGN#` |
| A9 | Stale / expiring assets | inventory GSI `byFreshness` |
| A10 | Open review items | control GSI on `status` |
| A11 | Rebuild every projection after a rules change | batch job over observations (hot copy, then S3 archive if the window is exceeded) |
| A12 | Audit trail for a day | control `AUDIT#date` |
| A13 | Source stopped reporting, or stopped reporting a field | control `SOURCE#id` / `HEALTH`; findings |

## 8. Freshness and lifecycle

A scheduled job (EventBridge, hourly by default) evaluates every asset against the effective
freshness threshold (global default 24 h, overridable by type, source, field, environment, or
per-asset exception) and sets `freshnessStatus` to `current`, `expiring`, `stale`, or
`unreported`. It also compares each source's expected update frequency to its last successful
submission and sets source health. Assets are never deleted for going quiet; they move through
`active -> stale -> suspected-retired -> retired` by configurable policy, and retired assets keep
their history.

## 9. Backup

Point-in-time recovery is enabled on all three tables. AWS Backup takes a daily snapshot of the
inventory and control tables and of the S3 evidence bucket, with retention set by deployment
configuration. Because every projection is rebuildable, the minimum recovery set is the S3 evidence
bucket plus the control table; the restore runbook covers both the fast path (restore all three
tables) and the evidence-only path (restore control, rebuild inventory from observations).

## 10. What this design deliberately does not do

- No fixed columns for business fields. Adding a field is a schema config change.
- No automatic merge of two existing assets.
- No full-text search engine in v1.
- No relationship graph in v1, but the `REL#` slot is reserved so relationships can be added
  without touching existing items.
- No multi-organization partitioning of keys. Isolation is one deployment per organization. The
  key layout would take an `ORG#` prefix later without rewriting the logic.

## 11. Open items to settle before implementation

- Exact normalization rules per identifier type (hostname case folding, IPv6 canonical form, MAC
  separators). Will live in the schema config with defaults shipped.
- Whether `TYPE#<assetType>` listing should also shard for very large types. Decide from
  measured sizes in Phase 2.
- Correlation rule configuration syntax. Drafted alongside the schema config format.
- The exact shape of the `IDXSTAT` counters and how stale they may be before the planner's choice
  degrades. Measure in Phase 2.
