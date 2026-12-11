# Muster data model

**Status:** Approved direction, revised after two reviews (2026-09-07)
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

**Evidence versus projection.** Evidence is everything a human or collector asserted: observations,
the observation-to-asset assignment history (including steward decisions), manual override
events (set, change, release, expiry), and audit events. Evidence is written to S3 when it is
created, before any projection derived from it: today that is the raw requests, the observations
and processing's decisions (6.2); manual override and audit events in S3 are planned. Evidence is
never edited. Source views, current records, field index items, and type listings are **projections**:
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
| **Artifact** | A large piece of evidence (scanner output, policy document, configuration dump, SBOM) that stays where the collector keeps it. Muster stores only its reference (location, hash, media type, size), never its bytes; an `artifacts/` area of its own is planned (6.2). |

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
    { "kind": "scanner-output", "uri": "https://scanner.example.com/reports/12345", "sha256": "...", "mediaType": "application/json", "bytes": 48213 }
  ]
}
```

**Identity.** The canonical identity of an observation is the pair `(sourceId, observationId)`.
`observationId` is unique per source; resubmitting the same pair is an idempotent no-op even if
other fields (including `observedAt`) differ, for as long as the duplicate window below lasts. Two
sources may reuse the same `observationId` string without colliding. Every reference to an
observation elsewhere in the system (assignments, provenance, findings) carries the pair.

**The duplicate window.** A resubmission is recognised, and the receipt reports it as a
duplicate, while the observation's hot item exists: at least `retention.observationHotDays` from
receipt, and longer, until the item has been archived and actually removed (3.4). After that the
same pair is stored as a new observation, and both are kept as evidence.

**Admission.** Each observation in a request is checked on its own, and a refusal is that
observation's result; the rest of the request is stored. Beyond the schema's rules: `observedAt`
may be at most 5 minutes after the API received the request (compared as UTC instants to the
nanosecond; there is no lower bound). That is the API gateway's own receipt time, or the
function's clock if that is earlier or the gateway gives none, so time spent before the function
reads the body does not lengthen the allowance; the stored `receivedAt` is still the function's
clock. Every number must be one DynamoDB stores exactly (zero, or a magnitude from 1e-130 to
9,007,199,254,740,991; `1e400` parses as infinity and is refused the same way), so larger
integers travel as strings, and a
decimal with more than about 17 significant digits is rounded when parsed (the raw copy keeps
the exact text); and the item as ingestion writes it, and as the archiver later leaves it, must
fit in DynamoDB's 400 KB by a bound that never under-counts (6.4). These are admission rules
only: stored observations are never checked against them again, so rebuilds and restores read
evidence accepted before them unchanged. A refusal message names the rule in Muster's own words,
never the field's settings (allowed values, patterns, bounds), never the value, and never other
text from the observation: an unknown member is reported, unnamed, at the object that holds it,
and a key of `attributes` or `identifiers` that is not a well-formed name (one that meets every
naming rule for its kind, the 64-character limit and the reserved names included) at that
member, without the key. Once an asset type is unknown, or one the source may not report,
nothing about the observation's attributes, identifiers or scope is reported, not even their
shape or nesting: the envelope's other members and the asset type are checked before those are
walked or parsed.

**Frozen interpretation.** At ingestion Muster records, inside the stored observation, everything
needed to interpret it the same way later: the effective `observationMode`, the effective `scope`
(expanded from the source's allowed fields when omitted), the schema version it was validated
against, and the source registry version in force. A rebuild replays each observation under its
own frozen interpretation, never under today's source registration, so changing a source's
allowed fields cannot silently change what an old snapshot retracts.

Everything else about the envelope is documented in the OpenAPI specification; this section
covers only the semantics that affect the data model.

### 3.2 Snapshot versus patch: what an absent field means

A source that reports `{hostname, ip}` today and `{hostname}` tomorrow could mean "the IP is gone"
or "this poll did not collect IP." Those are different facts, so the envelope says which:

| `observationMode` | Field in `scope` but absent from `attributes` | Field not in `scope` | Explicit `null` |
|---|---|---|---|
| `snapshot` | Source no longer reports it: the source view **retracts** the field | Unchanged in the source view | Source asserts the value is empty: source view holds an explicit empty value |
| `patch` | Unchanged in the source view | Unchanged in the source view | Same as snapshot |

If `scope` is omitted in snapshot mode, scope is every field the source is registered as allowed to
report **at ingestion time**, and that expanded list is frozen into the stored observation (see
3.1). Every registered source declares its default mode; registration fails without one. An
observation may override the source default.

**Ordering and late arrivals.** Observations from one source for one asset are totally ordered by
`(observedAt, receivedAt, observationId)`. A source view is defined as the **fold** of that
source's observations for the asset, applied in that order under each observation's frozen mode
and scope. In the common case the incoming observation sorts after the one the view was built
from, and the fold advances incrementally. When an observation arrives **late** (sorting earlier
than the observation the view was built from), the processor does not merely skip it and does
not apply it on top: it re-folds that source's history for the asset from the late observation
forward, reading the assignments in order through the `byAsset` index. The result is identical
to what an in-order arrival would have produced, so worker arrival order cannot change the
inventory, and a rebuild (which is the same fold over the full history) reproduces it exactly.

**Observations from the future.** Ingestion refuses an `observedAt` more than 5 minutes after
receipt (3.1), which keeps a collector with a fast clock from sorting ahead of every later
report. Observations stored with a later date before that rule existed stay, since evidence is
immutable: their values, or a snapshot's retraction of fields, keep winning until an
observation that sorts after them replaces them. The passing of time alone changes nothing.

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
| Normalized observation in DynamoDB | 400 days from receipt, then expired, but only once its S3 archive is confirmed | Hot copy for API reads, history views, rebuilds |
| Archived observation in S3 | Retained indefinitely | Permanent evidence; input to rebuilds beyond the hot window. Objects of 128 KB or more move to the cold tier; smaller ones stay in Standard, because S3 does not transition them by default and the cold tiers bill a 128 KB minimum per object |
| Raw request payload in S3 | Retained indefinitely; cold tier after `retention.rawArchiveAfterDays` (90), except objects under 128 KB, which stay in Standard | Exact bytes received, for disputes and forensics: every request that passed the checks on the whole request (collector, source, size, one source), observations later rejected included. A request refused by those checks, and the problems reported for a rejected observation, are not kept |
| Change log in the inventory table | Indefinite; copied by a repair rebuild, not carried by an evidence restore yet (#102) | Answers "why did we believe X in January" without reading observations |
| Assignment history in DynamoDB | Indefinite; rebuilt from the decisions in S3 (`decisions/auto/`). An S3 archive of its own is planned | Answers "which asset did this observation belong to, and who changed it" |
| Manual override events (DynamoDB item plus S3 archive of every change) | Planned, with manual overrides (5.2) | Steward decisions are evidence, not projection |

Every observation is written to S3 when it is created, before it is ever eligible to expire from
DynamoDB, and so is processing's decision about it (6.2). Assignment and manual override events in
S3 are planned. The archive copy of an observation is written
from the committed DynamoDB item, so both copies always hold the same content; if the archive
write is interrupted, the next submission of the same observation (a duplicate) repairs it from
the item.

Confirmed archival governs expiry (ADR-0011). Ingestion stamps no `ttl`. It writes two
housekeeping attributes beside the evidence: `instance`, a fresh ULID naming this occurrence of
the key, and `archivePending`, a shard label (`P00` to `P15`) that puts the item in the sparse
`byArchivePending` index. The archiver confirms each item from the table's stream, with an hourly
sweep of that index as the safety net. It reads the S3 copy, writes it once if missing, never
overwrites a copy that differs, and then makes the one permitted update of an observation item:
`SET ttl, archivedAt REMOVE archivePending`, for the same `instance`, once. `ttl` counts from
`receivedAt`, so a late confirmation never extends retention. An item whose archive differs is
left without `ttl`, so it never expires until a human resolves it, and it is alarmed. Any future
deletion job may delete only items that carry `archivedAt`. Identity uniqueness of `(sourceId, observationId)` is guaranteed within the hot window;
a resubmission after the hot copy has expired is accepted as a new observation whose archive
lands under its own received date, and both archives remain as evidence. The hot window, the archive tier, and whether archival is enabled at all are deployment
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

Each identifier type is declared in the schema config with a normalization rule, a strength, and
a **namespace rule** that says what makes the value unique. A source-native ID is unique only
within its source, a serial only within its vendor, a hostname within its domain (or globally,
if the organization says so). Cloud resource identifiers are only strong in their **fully
qualified** form: an ARN, or the provider's equivalent that carries partition, account, region,
service, and resource type. A bare resource name such as an RDS instance identifier, which is
unique only within one account and region, is not accepted as a strong identifier on its own;
the collector must submit the qualified form or Muster stores the bare name as weak evidence. The namespace
is part of the identifier's identity: the stored identifier, the lookup key, and the claim key all
carry `type + namespace + normalized value`, so two sources both reporting native ID `123`
never resolve to the same asset.

| Strength | Meaning | Examples |
|---|---|---|
| `strong` | Within its namespace, the value denotes exactly one asset incarnation. Two live assets must not hold the same value. | cloud resource ID from an authenticated API, hypervisor VM ID, manufacturer serial within a vendor namespace, source-native ID within a source |
| `weak` | Useful evidence, routinely shared or reused. | IP address, hostname without domain, display name, MAC on virtual NICs |

Each identifier attached to an asset is stored as its own item:

```
type, namespace, value, normalized, strength
sourceId, observationId
validFrom, validTo      (validTo set when the identifier moved elsewhere or was retired)
```

### 4.3 Strong identifiers are claimed, not just indexed

For strong types the lookup item is a **claim**: exactly one item per identifier value, keyed
`ID#<type>#<namespace>#<normalized>` / `CLAIM`, holding the owning `assetId` as an attribute.
Because the asset ID is an attribute and not part of the key, a conditional write of "create only
if this key does not exist" is a true uniqueness guarantee: two resolvers racing to claim the same
value write the same item, and exactly one wins. When the resolver decides an observation
describes a new asset, it writes the asset's current record and all of its strong claims in one
transaction with that condition on every claim. If the transaction fails, another collector
created the asset a moment earlier; the resolver re-runs resolution against the asset that now
owns the identifier. This prevents concurrent duplicate creation without ever auto-merging two
existing assets.

Weak identifiers are indexed with one item per asset (`ID#<type>#<namespace>#<normalized>` /
`ASSET#<assetId>`) and never claimed exclusively; several live assets may share one.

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
inputs:  evaluation time (passed in, never read from the clock inside the function)
         schema version (field definitions incl. per-field merge strategy and source precedence)
         source registry version (default priorities, authoritative-field grants)
         source views for the asset (latest effective report per source)
         manual override items for the asset
output:  current record (value + provenance per field), list of conflicts and findings
```

Per field, the strategy comes from the schema config. Supported strategies in v1:

| Strategy | Behaviour |
|---|---|
| `manual_then_precedence` (default) | Live manual override wins; otherwise walk the field's source precedence list; otherwise fall back to global source priority; remaining ties broken by the observation ordering in 3.2 (`observedAt`, then `receivedAt`, then `observationId`) and finally by `sourceId` in byte order, so the comparison is total across sources and the result is deterministic |
| `precedence` | Same, but manual values are ignored for this field (field is not manually maintainable) |
| `freshest` | Latest observation by the ordering in 3.2 wins regardless of source; equal tuples fall through to `sourceId` byte order |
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
when a manual override reaches its expiry (the scheduled freshness job re-merges every asset whose
override expired since the last run, so a quiet asset cannot keep an expired override), and for
every asset when the schema or source registry changes (a batch job that records the new versions
in each field's provenance).

## 6. Storage layout

### 6.1 Three DynamoDB tables, split by lifecycle and blast radius

| Table | Holds | Why separate |
|---|---|---|
| **observations** | Every observation (append-only), assignments, batch receipts | Evidence. Different retention, different growth rate; the table's change stream is the hand-off to processing (an item can never exist without triggering it); the ingestion role can create and read items here and nowhere else |
| **inventory** | Current records, identifier claims and lookups, source views, manual overrides, change log, field index, type listings | Projections plus manual values. Point-in-time recovery always on; read-mostly |
| **control** | Sources, collectors, schema versions, export profiles and jobs, review queue; findings and audit events are planned | Configuration and workflow state; tighter write permissions; audited |

A single-table design would work technically, but three tables give a sysadmin three clear
lifecycles: back up and restore inventory on its own, expire observations on a schedule, and lock
down who can write configuration, all with plain IAM policies per table instead of key-prefix
conditions.

### 6.2 What lives in S3

| Prefix | Content | Lifecycle |
|---|---|---|
| `raw/<sourceId>/<yyyy>/<mm>/<dd>/<requestId>.json` | Exact request bytes of every request that passed the checks on the whole request, rejected observations included, written before any observation is validated (3.4) | Retained; cold tier after `retention.rawArchiveAfterDays` (90) for objects of 128 KB or more |
| `observations/<received date>/<sourceId>/<observationId>/<instance>.json` (each element percent-encoded as one path component, so `/` in an id cannot add segments) | One occurrence's version-2 archive object (ADR-0017 section 1): canonical JSON (RFC 8785) of `{format: 2, instance, receivedAt, hotUntil, observation}`, written at ingestion | Retained; cold tier for objects of 128 KB or more |
| `decisions/auto/<sourceId>/<observationId>/<instance>.json` | The decision processing made for one occurrence (ADR-0017 section 10). The worker commits the decision to the observations table, then writes this file, then updates the projections; the decision archive sweep retries a write that failed for a passing reason, while a decision that fails its checks, or whose file already holds something else, stops for an operator. An alarm fires when the oldest decision still waiting for its file gets too old | Retained |
| `assignments/<sourceId>/<observationId>/<assignedAt>.json` | Assignment record, written when created or superseded: planned. Today an assignment lives only in the tables and is rebuilt from the decisions | Retained |
| `manual/<assetId>/<field>/<ts>.json` | Manual override event: planned, with manual overrides (5.2) | Retained |
| `artifacts/<assetId>/<sha256>` | Large evidence referenced from DynamoDB: planned. Today an artifact's bytes stay with the collector, and Muster keeps only the reference | Retained; deduplicated by hash |
| `exports/<jobId>/...` | Generated export files: planned. When built they go to a bucket of their own: exports expire after `retention.exportExpiryDays`, but this bucket and its copy keep their files forever (ADR-0020) | Expire per export config |
| `audit/<yyyy>/<mm>/<dd>/...` | Audit event stream copy: planned. Today the audit records are log lines in CloudWatch Logs, not files here (6.3) | Per deployment config |

Everything in the evidence bucket is encrypted at rest: with the customer-managed key when the
deployment configures one, and otherwise with S3's own keys (SSE-S3). Its bucket policy refuses
requests that do not use TLS and any upload that names another kind of encryption, and S3 blocks
keys the caller supplies (SSE-C). An upload that names no encryption gets the bucket's default.

Nothing but evidence is written to this bucket: with `evidenceCopy` on, S3 replication copies
every file encrypted with S3's own keys, forever, to the evidence copy (ADR-0020; section 9 says
which files that leaves out). One shape of key is **reserved** for the IAM
probe (`scripts/verify-archiver-iam.sh`): `<area>/iam-check-<yyyymmddHHMMSS>-<4 hex>/<name>.json`
directly under `observations/`, `raw/` or `decisions/auto/`. Those files are deliberately invalid,
and the probe deletes them afterwards, but their copies remain. No real key has that shape:
occurrence archives start with a date, request payloads have four more path parts, and decision
archives are named by their occurrence. A copy-back leaves them out
(`backend/src/evidence-copy/copy-back.ts`, `PROBE_KEY`).

### 6.3 Key patterns

All three tables use generic `pk` / `sk` string keys. Wherever a key is composed from values
with `#` as the separator, each value is percent-encoded first (`%` becomes `%25`, `#` becomes
`%23`), so two different component lists can never produce the same key.

**observations**

| Item | pk | sk | Notes |
|---|---|---|---|
| Observation | `SRC#<sourceId>` | `OBS#<observationId>` | Immutable. No `assetId`. The key is the canonical `(sourceId, observationId)` identity, so a conditional put is exact idempotency regardless of timestamps. Carries `instance`, `hotUntil` (the hot window frozen at ingestion, ADR-0017 section 1) and `archivePending` until the archiver confirms the S3 copy and sets `ttl = hotUntil` (ADR-0011). |
| To-do | `TODO#<sourceId>#<observationId>` | `<instance>` | The processing work token (ADR-0017 section 2), written in the same transaction as the observation and deleted with its decision. Carries `receivedAt` and `archivePending = T00`..`T15`, so it sits in `byArchivePending` under shards the archiver cannot read. |
| Assignment | `OBS#<sourceId>#<observationId>` | `ASSIGN#<assignedAt>` | Current one has no `supersededAt`. GSI `byAsset` (`assetId`, `observedAt`) lists an asset's observations in time order. |
| Batch receipt | `BATCH#<sourceId>` | `<receivedAt>#<requestId>` | Per-request outcome for partial-success reporting and replay protection. |

GSI `bySourceTime` (`sourceId`, `observedAt`) gives a source's observations in time order (A6);
GSI `byAsset` on assignment items gives an asset's history (A5, A8). Sparse GSI `byArchivePending`
(`archivePending`, `receivedAt`; keys plus `instance`) lists observations whose archive is not yet
confirmed, so the archiver's sweep costs follow the backlog, not the table (ADR-0011). Its shard
letter says whose entry it is: `P` observations (the archiver), `T` to-dos (the processing to-do
sweep), `D` decisions awaiting archive (the decision-archive sweep, ADR-0017); IAM limits each
role to its own letter.

**inventory**

| Item | pk | sk | Notes |
|---|---|---|---|
| Current record | `ASSET#<assetId>` | `CURRENT` | Envelope + `attributes` map with provenance + `identifiers` summary + `quality` + `freshness` + `artifacts` references |
| Identifier | `ASSET#<assetId>` | `IDENT#<type>#<namespace>#<normalized>` | One per identifier, with strength and validity window |
| Source view | `ASSET#<assetId>` | `SRC#<sourceId>` | Latest effective report from that source, after snapshot/patch semantics; merge input |
| Manual override | `ASSET#<assetId>` | `MANUAL#<field>` | Actor, timestamps, lifetime semantics |
| Change log | `CHANGE#<assetId>` | `<mergeGen, 12 digits>#<part>` | Field-level diffs produced by each merge that changed belief, with the selecting observation and rule; the history the UI shows. Its own partition (ADR-0017 section 8, as built 2026-11-03), so reading history cannot list the asset's views; append-only (INV-D8) |
| Relationship (reserved) | `ASSET#<assetId>` | `REL#<kind>#<otherAssetId>` | Not used in v1 |
| Strong identifier claim | `ID#<type>#<namespace>#<normalized>` | `CLAIM` | Exactly one item per value; `assetId` is an attribute; created with a not-exists condition (4.3) |
| Weak identifier lookup | `ID#<type>#<namespace>#<normalized>` | `ASSET#<assetId>` | One item per asset holding the value; >1 live item = ambiguous |
| Field index | `IDX#<assetType>#<field>`, or `…#<0-7>` for a `lowCardinality` field | `=<indexed value>#ASSET#<assetId>`, or `~#ASSET#<assetId>` for a sortable field with no value | Searchable or sortable scalar fields only (6.5); carries `assetId`. Written by the merge in the current record's transaction (`backend/src/field-index.ts`) |
| Index statistics | `IDXSTAT` | `<field>` | **Not built.** Approximate counts per field index, for the query planner; whether the planner needs them is decided with the search read API (6.5) |
| Type listing | `TYPE#<assetType>` | `ASSET#<assetId>` | Cheap "all assets of type X" |

GSIs: `byFreshness` (`freshnessStatus`, `lastObservedAt`) for the stale/expiring lists; `byCuration`
(`curationState`, `updatedAt`); sparse `byHead` (`headShard` `H00`..`H15`, `assetId`; keys plus
the merge states) on asset heads, for the re-merge pass (ADR-0017 section 7); and sparse, keys-only
`byProjectPending` (`projectPendingShard` `Q00`..`Q15`, `projectPendingAt`) on heads with a
decision not yet merged, for the projection sweep (ADR-0017 section 12).

**control**

| Item | pk | sk |
|---|---|---|
| Source | `SOURCE#<sourceId>` | `META` (includes default observation mode, allowed fields, priority, and the registry version it was written under) |
| Source health | `SOURCE#<sourceId>` | `HEALTH` |
| Collector | `COLLECTOR#<collectorId>` | `META` |
| Schema version | `SCHEMA` | `V#<version>` (plus `ACTIVE` pointer item) |
| Source history | `SOURCE#<sourceId>` | `V#<registryVersion>` (immutable copy of the record as written at that version, in the same transaction as `META`) |
| Collector history | `COLLECTOR#<collectorId>` | `V#<registryVersion>` (as above; a deletion leaves a tombstone). Updates and deletes are conditioned on the version the caller read and on the client link, so a stale partial update can neither undo a change that landed in between (a revocation, say) nor touch a re-created collector of the same id; the caller gets a conflict and re-reads. A deletion first writes the record disabled and `deleting` under the version read (claiming it before any credential is revoked; ordinary updates refuse a claimed record, so nothing can re-enable it), then deletes the app client, then removes the record under the claimed version, so every partial failure leaves a claimed record that a repeated delete resumes |
| Source registry version | `SOURCEREGISTRY` | `CURRENT` (the latest registry version, advanced in the same transaction as every source or collector write and only ever forward: a write that finds a newer committed version retries with a newer one, so history is append-only in version order and the registry at any version T, the latest history copy of each record at or before T, can never change after T is committed). Versions are ULIDs, unique per write and time-ordered. Each source record carries the version it was written under, and ingestion freezes that value, so an observation's frozen version always matches the configuration that validated it |
| Export profile | `EXPORT#<name>` | `PROFILE` |
| Export job | `EXPORTJOB#<jobId>` | `META` |
| Review item | `REVIEW#<yyyy-mm>` | `<ts>#<reviewId>` with GSI on `status` (`byStatus`, sorted by `updatedAt`) |
| Finding | `FINDING#<assetId>` | `<kind>#<field>` |
| Audit event (planned) | `AUDIT#<yyyy-mm-dd>` | `<ts>#<eventId>` |

The `AUDIT#` items are planned, not built. Today the audit records are log lines in CloudWatch
Logs: the administration, read and export functions' `audit` lines, the API access log and the
people pool's sign-in events. Those log groups keep them for the longer of
`logging.retentionDays` and `retention.auditHotDays`. They are not in the evidence bucket, so they
are neither copied nor restorable. Removing a deployment with `removalPolicy: destroy` deletes
them; under `retain` the log groups stay (deployment guide, Audit records).

### 6.4 Item size

Current records carry one provenance block per field. At roughly 300 bytes per field with the
version fields, an asset with 200 fields is 60 KB, well under the 400 KB item limit. The current
record is not a dumping ground: normalized, queryable facts live in DynamoDB; anything large or
raw (scanner results, policy documents, configuration dumps, SBOMs, vendor output) is an
**artifact**: it stays where the collector keeps it, and the record holds only its reference
(location, SHA-256, media type and size). Because a current record merges values from many sources, limiting each observation is not
enough; the record itself has a budget, enforced in three places:

- The schema validator caps a schema at **250 fields per asset type**, and ingestion caps every
  field's **serialized value at 1 KB regardless of type**: a string, a number, a list, or an
  object all count by their serialized size, so a list is bounded by its total bytes rather than
  by entry count. Anything larger is an artifact (`type: artifact`: a reference in the record; the
  content stays with the collector). With roughly 300 bytes of provenance per field the worst case is about
  330 KB, under the 400 KB item limit.
- Fields marked searchable or sortable have a tighter cap of **256 bytes on the normalized
  value**, because that value is the prefix of a DynamoDB sort key that also carries
  `#ASSET#<26-character id>` and must stay under the 1,024-byte key limit. The schema validator
  refuses to mark a field indexable without that cap; ingestion rejects values that exceed it.
- Ingestion rejects an observation containing any value over the field's cap, with an error that
  names the field and points the collector at artifacts.
- The observation item itself must fit. Ingestion builds the item it is about to write (one
  function, `backend/src/store/observation-item.ts`, that the store also writes from), adds the
  largest `ttl` and `archivedAt` the archiver could set, and refuses that observation when either
  form is over 400 KB by an upper bound: a number counts as its decimal text plus 2 bytes, a name
  or string as its UTF-8 length, a list or map as 3 bytes plus 1 per element
  (`admissionItemBytes` in `backend/src/store/item-size.ts`). DynamoDB stores about one byte per
  two digits, so the bound is generous: an observation a little under the limit by DynamoDB's
  own count can be refused, one over it never reaches DynamoDB. The 300 KB JSON cap does not
  bound this, since nested lists and short negative numbers cost DynamoDB nearly twice their
  JSON size. Processing and the rebuild keep their own estimator for the records they write.
- Merge computes the serialized size of the record it is about to write. If a schema change or
  an edge case pushes it over 380 KB, merge publishes a bounded **blocked envelope** in its
  place: the asset's identity and sizes, no attributes (ADR-0017 section 6, which amended this
  section; the previous record is not kept, so a rebuild reproduces the envelope). No finding is
  written yet; findings are Phase 2. This is expected to be unreachable under the caps above.
- The 256-byte cap holds under the schema revision an observation was accepted under. A field
  made searchable later can still hold a longer value, so the index cuts every value at 256
  bytes (6.5).

### 6.5 The field index, honestly

The `IDX#<assetType>#<field>` pattern gives search and sort over arbitrary configured fields
without a DynamoDB index per field. It is keyed per asset type because every list and export is
per type. Because the sort key starts with the indexed value, querying the partition returns
assets **sorted by that field**, and a `begins_with` condition gives equality and prefix search.

**The indexed value** (`backend/src/field-index.ts`) is the stored value, which is already
normalized, with text folded to lower case so matching ignores case; numbers as 16 hex digits
whose byte order is numeric order; dates and datetimes as stored, which are fixed-width and sort
as text; booleans as `false`/`true`. Every character up to `%` is escaped, so the `#` ending a
value sorts before any continuation of it. A value is cut at 256 bytes. Lists, objects and
artifacts are not indexed. A sortable field with no value gets a `~` entry, so such assets sort
last instead of disappearing from a sorted list; a blocked envelope has only those.

Two limits and how they are handled:

1. **Low-variety fields pile into one partition.** `IDX#<type>#status` with 100,000 assets all
   `active` is one hot partition. Fields the schema marks `lowCardinality` are spread over eight
   partitions (`…#status#0` to `#7`), chosen from the SHA-256 of the asset id, and reads fan out
   across them. Configured, not automatic, so it is visible.
2. **Multi-field filters intersect in code, with a planner** (`backend/src/read/search.ts`).
   "os = rhel-8.9 AND location = bldg-23 AND systemId = ABC" is not three full reads and a blind
   intersection. The planner walks one partition: the sort field's when there is a sort,
   otherwise the filter likely to be narrowest, by rule while `IDXSTAT` is deferred (an `equals`
   on an ordinary field, then a `startsWith` on one, then a `lowCardinality` field's). It reads
   each candidate's current record in batches and keeps it only if the entry is still the
   record's own and every predicate matches the record's whole value (an entry holds only its
   first 256 bytes). Each request reads at most 500 records and, after 10 seconds, starts no
   further index query or batch of records beyond its first, so every request makes progress
   (20 seconds after the request starts, nothing more starts and any read still running is
   cancelled, and a request that read nothing answers 503); a page not full by then is returned as
   `partial`, with a cursor to continue, rather than refused, so a narrow filter under a sort on
   another field still works, a page at a time. If an inventory outgrows this, a search
   projection (OpenSearch or Athena over S3 exports) is the documented next step and does not
   change the tables above.

Index items are written in the same transaction as the current record, so they never drift.
The merge reads the published record after the head, works out its entries under the schema
revision it was merged with, and deletes and puts only the difference: a report that changes no
indexed value changes no entry. DynamoDB allows 100 actions per transaction, and a changed
indexed value costs two (delete the old item, put the new one). The schema validator therefore
refuses a schema with more than **40 searchable-or-sortable fields per asset type**, which bounds
a full change at 80 index actions plus the merge's own 4. Raising the bound means changing the
consistency mechanism (for example, a two-phase write with an index repair sweep) and gets its
own decision record.

Records merged before the index existed (`mergeEngineVersion` `merge-1`) have no entries; their
next merge puts every entry. An asset that never reports again gets its entries from the re-merge
pass (ADR-0017 section 7), within the hour, or from a repair rebuild. During the deploy that introduces the index, a
worker still running the old code can publish a record without touching its entries, which can
leave an entry for a value since replaced. Readers check every candidate against its current
record, so such an entry costs a read, never a wrong answer, and a rebuild removes it.

## 7. Access patterns the design must satisfy

| # | Question | Table / key |
|---|---|---|
| A1 | Get asset by ID with provenance | inventory `ASSET#id` / `CURRENT` |
| A2 | List assets of a type, paged | inventory `TYPE#type` |
| A3 | Search/sort by a configured field, single or multi-field | inventory `IDX#field` via planner |
| A4 | Which asset has identifier X | inventory `ID#type#norm` |
| A5 | History of an asset | inventory `CHANGE#id`, newest first; observations GSI `byAsset` |
| A6 | All observations from a source in a time range | observations GSI `bySourceTime` |
| A7 | Did we already receive observation X from source S | observations `SRC#s` / `OBS#x` conditional put |
| A8 | Which asset does observation X from source S belong to, and did that change | observations `OBS#s#x` / `ASSIGN#` |
| A9 | Stale / expiring assets | inventory GSI `byFreshness` |
| A10 | Open review items | control GSI `byStatus`, partition `open`, review items only. `status = open` is reserved for review items: the read role may query that partition (it lists the queue), so another kind that used `open` would show its keys and timestamps to it. A new kind needs its own status value |
| A11 | Rebuild every projection after a rules change | batch job over observations (hot copy, then S3 archive if the window is exceeded) |
| A12 | Audit trail for a day | control `AUDIT#date`: planned. Today, a CloudWatch Logs query over the audit log groups (6.3) |
| A13 | Source stopped reporting, or stopped reporting a field | control `HEALTH#id` / `STATUS`; findings |

## 8. Freshness and lifecycle

A scheduled job (EventBridge, hourly by default) evaluates every asset against the effective
freshness threshold (global default 24 h, overridable by type, source, field, environment, or
per-asset exception) and sets `freshnessStatus` to `current`, `expiring`, `stale`, or
`unreported`. A grace period (6 hours by default) follows the threshold: an asset is `expiring`
once the threshold has passed and `stale` once the grace has too (ADR-0019 section 1, which also
lists what the evaluation must handle: overrides, old schema revisions, per-source checks). It also compares each source's expected update frequency to its last successful
submission and sets source health. Assets are never deleted for going quiet; they move through
`active -> stale -> suspected-retired -> retired` by configurable policy, and retired assets keep
their history.

## 9. Backup

Point-in-time recovery is enabled on all three tables when `backups.pointInTimeRecovery` is set,
as the example configuration does. The S3 evidence bucket is copied by S3 replication to a second
bucket, in the account and region `evidenceCopy` names, optionally locked with S3 Object Lock
(ADR-0020). AWS Backup is not used: it bills every object under 128 KB as 128 KB. An hourly
checker and two alarms watch the copy. `scripts/evidence-copy-back.sh` refills an evidence
bucket from it, taking each file's first version and never overwriting.

The copy holds only files encrypted with S3's own keys. A deployment without the customer-managed
key refuses an upload that names any other encryption, so every upload started since is copied.
The configuration refuses the copy with the key for now, so a deployment with the key has no copy
(#162). Not in the copy: a file uploaded with KMS encryption before uploads were limited this way,
including a multipart upload started before then and finished after. A file someone later switches to KMS with `s3:UpdateObjectEncryption` (no Muster role holds it,
#167) keeps the copy already made, but S3 does not copy the change, and a later backfill cannot
copy that file again.

The **minimum recovery set** is the evidence bucket's `raw/`, `observations/` and
`decisions/auto/` areas plus the control table (sources, schema versions, source registry
versions, review decisions). From those, the rebuild command regenerates every projection: source
views, current records, identifier claims and lookups, field indexes, and type listings, and
restores each asset's current assignment from the recorded decisions. Manual overrides are planned
(5.2). Audit records are not part of the set: they are log lines (6.3), and no restore brings them
back.
Table backups are never put back in place, because a backup is not transaction-consistent
(ADR-0017 section 10): every recovery from lost tables is the evidence restore of ADR-0018, from
the evidence and a recovered control table, and the deployment guide is its runbook. The rebuild
and the restore are tested against a synthetic deployment, so the claim above is verified, not
assumed.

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
- Whether the query planner needs `IDXSTAT` counters at all, or can probe each predicate's
  partitions with a capped keys-only read. Decided with the search read API.
