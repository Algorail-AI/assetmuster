# ADR-0017: The processing pipeline: resolution, source views, merge, and repair rebuild

**Status:** Accepted (2026-10-13); section 14's figures corrected by ADR-0019 (2026-10-24)
**Date:** 2026-10-03

## Context

Ingestion stores each accepted observation as immutable evidence (INV-D1), and the archiver
confirms its S3 copy before it may expire (ADR-0011). Nothing yet turns observations into assets.
`docs/design/data-model.md` describes the intended pipeline:
- resolve each observation to an asset (match, new, or ambiguous);
- fold it into that source's view of the asset;
- merge the views into the current record, with provenance;
- keep every projection rebuildable from evidence (INV-D2).

Codex reviewed a first build plan and five drafts of this record between 2026-10-03 and
2026-10-06, and found the designs unsafe in many places. The findings are summarized here because
they shape every decision below:

- **Write order.** Identity writes happened before the assignment that justifies them. Reused
  `(sourceId, observationId)` keys were ignored.
- **Concurrency.** Weak-identifier matches were not serialized, and the holder read was not
  strongly consistent. Merges were not serialized, and nothing fenced out old code. Text-sorted
  generations could skip work.
- **Limits.** Transaction, item and query-page limits were exceeded or ignored. A source view
  could outgrow its item. A late arrival forced an unbounded replay. An asset could have
  unboundedly many sources.
- **Recovery.** Undelivered observations had no recovery. The S3 archive lacked the occurrence
  identity. A table restore was assumed transaction-consistent. The rebuild could neither
  enumerate its input, stop running workers, nor run under its own role.
- **Schema evolution.** Removing a type or changing a field's type had no defined behavior.
- **IAM.** Writes were granted as a cross-product of actions and prefixes. Automated decisions
  shared a partition with future steward decisions.

Six review rounds later, the core pipeline held, but each round found new problems in the
evidence-only disaster restore. On 2026-10-12 the maintainer moved that restore into its own
record (ADR-0018) and pull request, so it gets a focused design. This record keeps the repair
rebuild, and writes every piece of evidence the restore will need (section 1).

Facts that constrain the design:

- **Streams.** Stream records last 24 hours and may be delivered more than once. At most two
  readers per stream shard are recommended, and the archiver is one.
- **Transactions.** DynamoDB transactions span tables in one account and region. They take at
  most 100 actions on distinct items and 4 MB. A condition gates the whole transaction. Each
  action is authorized as its own IAM action, which `dynamodb:EnclosingOperation` can restrict to
  transactions. AWS documents that key inconsistently for `ConditionCheckItem`, so the live IAM
  test settles the working policy shape. Every transactional action can return the existing item
  on a failed condition unless `dynamodb:ReturnValues` is restricted. Changes from a transaction
  reach backups, streams and indexes gradually, so a backup can hold part of a recent
  transaction.
- **Reads and limits.** GSI reads are eventually consistent. A query page stops at 1 MB. An item
  is at most 400 KB.
- **IAM keys.** `dynamodb:LeadingKeys` constrains partition keys, not sort keys, and cannot
  constrain a `Scan`.
- **Frozen observations.** The stored observation already carries, frozen:
  - normalized, namespaced identifiers with their strength;
  - the effective mode and scope;
  - `schemaVersion`, and the numeric `schemaRevision` that validated it;
  - the source registry version.

  (`shared/src/observation/validate.ts`)
- **Schema limits.** An asset type has at most 250 fields. A stored field value is at most
  1,024 bytes. An identifier is at most 256 bytes. An observation is at most 300 KB
  (`shared/src/schema/definition.ts`).
- **Strongly consistent reads.** When this record was written, the control store's helpers read
  with eventual consistency, so this pipeline did not reuse them where correctness depends on the
  latest committed state. They now read strongly (`DynamoControlStore.get`), so the API's next
  request sees a collector disabled or deleted, a source narrowed, or a schema activated a
  moment ago. A request already in progress was checked when it began and is not stopped; the
  ingest function's 29-second timeout bounds it. Index (GSI) reads stay eventually consistent.

## Decision

### 0. Conventions

- **Scope.** This record covers processing and the **repair** rebuild (section 13): regenerating
  every projection from evidence while the tables are intact. The **evidence-only restore**, which
  rebuilds after losing tables, is ADR-0018 and its own pull request. It remains a Phase 2
  acceptance requirement (data-model section 9): Phase 2 is not complete, and no real data is
  loaded, until it lands. Until then, the evidence this record writes to S3 is kept in full.
- **Fresh deployments only.** This change does not upgrade a deployment created before it. Such
  a deployment is destroyed and redeployed (decided by the maintainer on 2026-10-12; the only
  existing deployment holds synthetic data). The worker refuses, with an alarm, a hot observation
  that lacks `instance` or `hotUntil`, and an archive-only occurrence whose S3 object is not version 2
  (section 1). It never waits for, or probes, S3 when the matching hot item validates. Every
  later change ships a real upgrade path.
- **Canonical bytes.** Every digest and every byte comparison of an observation or decision uses
  one shared encoder: the JSON Canonicalization Scheme (RFC 8785), which fixes nested key order,
  number form and string escaping. An absent attribute is omitted, never written as `null`.
- **Path components.** Every data-derived element of an S3 key is encoded as a single path
  component with the existing encoder in `backend/src/keys.ts`, so an `observationId` containing
  `/` cannot add segments.
- **Strong reads.** Every read this record calls "strong" is a strongly consistent base-table
  read, never an index read.
- **Complete queries.** Every query pages until `LastEvaluatedKey` is absent, with two bounded
  exceptions:
  - **The weak-holder probe** (section 4): a strong base-table `Query` with
    `begins_with(sk, "ASSET#")`, so the guard is never counted, and `Limit 26`. A lookup
    item is at most about 3.2 KB (a key under 1 KB plus eight 256-byte raw spellings), so 26 of
    them fit in one 1 MB page. One page either returns 26 items (overflow), or returns fewer
    with no `LastEvaluatedKey` (the complete set).
  - **The source-registration read** (section 6): a strong `Query` with `Limit 1`, newest first,
    for the latest history item at or before a registry version.
- **Measured items.** Every item is measured with the repository's DynamoDB item-size estimator
  before it is written.
- **Fixed-width numbers.** Every generation in a sort key is a 12-digit zero-padded decimal, so
  byte order is numeric order. The maximum is 999,999,999,999; reaching it is an error.
- **Shards.** A shard label is a letter and two digits, `00` to `15`: the first byte of the
  SHA-256 of the item's identity, modulo 16. To-dos and decisions hash the occurrence; heads
  hash the asset id.

### 1. Occurrences and their evidence

An **occurrence** is `(sourceId, observationId, instance)`. `instance` is the ULID that ingestion
writes beside the evidence (ADR-0011).

Every record this pipeline writes about an observation names the occurrence, together with its
`receivedAt`. That covers decisions, ledger entries, review items, source-view origins, and
provenance. The data model's observation references are amended accordingly.

**The archive carries the occurrence (amends ADR-0011).** Ingestion writes the S3 copy as a
version-2 occurrence object:
- the key is `observations/<received date>/<sourceId>/<observationId>/<instance>.json`, each
  element encoded as one path component (section 0);
- the body is `{format: 2, instance, receivedAt, hotUntil, observation}`.

**The hot window is frozen at ingestion (amends ADR-0011).** Ingestion computes `hotUntil`, in
epoch seconds, as `receivedAt` plus the observation hot window configured at that moment. It writes
`hotUntil` on the observation item and in the archive object. The archiver sets `ttl = hotUntil`
instead of recomputing it from the current setting (today, `backend/src/archive/confirm.ts`). A
later change to the retention setting therefore applies only to new observations, and the evidence
records exactly which occurrences were hot at any moment. The restore (ADR-0018) depends on this:
without it, duplicate detection could not be rebuilt correctly after a retention change.

The archiver compares that object with the hot item. An archive-only occurrence therefore keeps
its full identity after the hot item expires.

An occurrence's content is read from the observation item when that item's `instance` matches.
Otherwise it is read from its S3 object. A reused key never stands in for an older occurrence.

**One validator, at every boundary.** The same bounded stored-observation validator checks
evidence from DynamoDB and from S3. For S3 it first refuses any object larger than 320 KB,
before reading the body. It then checks:
- the shape;
- that `sourceId`, `observationId`, `instance`, `receivedAt` and `hotUntil` match the occurrence;
- that the identifiers and attributes are valid under the frozen `schemaRevision`;
- that the source, at its frozen registry version (`SOURCE#<id>` / `V#<version>`), was allowed to
  report that asset type, mode, scope and fields.

A failure is counted, alarmed, and leaves the work item for retry.

**Decisions pin their evidence.** Every decision records `evidenceDigest`, the SHA-256 of the
canonical occurrence object it was decided from. A rebuild refuses to use an S3 object whose
digest differs, and reports it. A tampered or mismatched archive can therefore never silently
change identity.

**Decisions are validated too.** One bounded decision validator checks every decision read, from
DynamoDB or S3, before it is used for anything, including deleting a to-do or continuing after a
lost response. It checks:
- size;
- canonical form;
- that the key and the payload name the same occurrence;
- the fields allowed for its `kind`;
- the internal asset-id format;
- a known `decisionFormat`, and a `schemaRevision` that exists;
- the presence of `evidenceDigest` and `hotUntil`.

A decision that fails is never used; it is alarmed and stops that work item for operator repair.
Two copies of one decision that differ are never reconciled by choosing a winner.

### 2. The to-do item: written with the observation, removed with the decision

- Ingestion writes the observation and a **to-do** item, `TODO#<sourceId>#<observationId>` /
  `<instance>`, in one transaction.
- The observation's `attribute_not_exists(pk)` condition gates both, so the observation never
  exists without its to-do.
- A cancellation on the observation condition is the existing duplicate outcome.
- The to-do carries `receivedAt` and `archivePending = Txx` (shards `T00` to `T15`). That places
  it in the existing sparse `byArchivePending` index, under shards the archiver cannot read
  (section 11).

**The to-do is the work token.** The decision transaction (section 3) deletes the exact to-do,
with the condition `attribute_exists(pk)`. That makes the decision unique per occurrence, whether
the hot observation still exists, has expired, or has been replaced by a later occurrence. A
to-do is deleted only in a transaction that commits or checks its decision.

**Stream and sweep.** The stream is the fast path. The to-do sweep (section 12) is the guarantee.
A failed, discarded or expired stream record costs latency, never correctness. No dead-letter
redrive is needed for safety.

### 3. One decision per occurrence, committed with every identity change

**Automated and steward decisions live apart.**
- This worker writes only **automated decisions**: `DECAUTO#<sourceId>#<observationId>` /
  `<instance>`.
- A steward's later decision (Phase 3) is a **steward decision**:
  `DECSTEWARD#<sourceId>#<observationId>` / `<instance>#<seq>`, written by a separate role.
- The worker has no grant on `DECSTEWARD#`, or on `decisions/steward/` in S3. A compromised
  worker cannot forge human evidence.
- The current decision for an occurrence is its highest-sequence steward decision, else its
  automated decision. Archived decisions are never edited.

**The decision item.**
- A nested, immutable `decision` map holds the payload:
  - `kind`: `assigned` (with `assetId`) or `parked` (with the candidate summary);
  - `sourceId`, `observationId`, `instance`, `receivedAt`, `observedAt` and `evidenceDigest`;
  - `schemaRevision`, the rule and reasons, `decidedAt`, `decisionFormat` (1) and
    `resolverVersion`;
  - `hotUntil`, in epoch seconds: `decidedAt` plus the observation hot window configured at that
    moment, frozen like the occurrence's (section 1).

  The resolver version is a record of which code decided, never fenced or compared with the merge
  engine; the validator accepts every known `decisionFormat`.
- Top level holds only the keys, `receivedAt` and `archivePending = Dxx` (which put it in the
  archive index, section 10), and later `archivedAt` and `ttl`.
- The S3 copy is the canonical JSON of the payload: sorted keys, no insignificant whitespace.

**Strong reads, guard first.** For each weak value that an applicable rule consults (section 4):
1. Read its **guard** `ID#<type>#<namespace>#<normalized>` / `GUARD` strongly. An absent guard
   has generation 0.
2. Then read its holders with the weak-holder probe: a strong base-table query, never an index.
3. In the decision transaction, check or bump the generation read in step 1.

Every change to a value's holders or their raw spellings bumps its guard in the same
transaction. So an unchanged guard proves that the holder set read after it is still current.
Strong claims and candidate heads are read by strong `GetItem`.

**The decision transaction.** It commits:

- `Delete` the exact to-do, with the condition `attribute_exists(pk)`.
- `Put` the decision, with the condition `attribute_not_exists(pk)`.
- For **assigned**:
  - **Asset head.** `Update` the head `ASSET#<id>` / `HEAD` with `assignGen = :g + 1`, on the
    condition `assignGen = :g`. If the source is new to the asset, also add it to the head's
    `sources` set (section 6).
    - For a new asset, `Put` the head instead, with `attribute_not_exists`. It holds the
      immutable `assetId`, `assetType` and `headShard`, `sources` with this source, and every
      counter at zero except `assignGen = 1`.
    - Either way, set `projectPendingShard` (`Q00` to `Q15`, from the asset id) and
      `projectPendingAt = if_not_exists(projectPendingAt, :now)` (section 12).
  - **Ledger entry.** `Put`
    `ASSET#<id>` / `LEDGER#<sourceId>#<observedAt>#<receivedAt>#<observationId>#<instance>#<seq>`,
    carrying `gen = :g + 1`.
  - **Pending marker.** `Put` `PENDING#<id>` / `<gen, 12 digits>`, naming the source and the
    ledger key.
  - **Strong identifiers.** For each, at `ID#…` / `CLAIM`:
    - absent when read: `Put` the claim on `attribute_not_exists`, with `assetId`, `version = 1`
      and the raw spellings;
    - this asset's, with a raw-spelling change: `Update` it with `version = :read + 1`, on
      `assetId = :asset AND version = :read`;
    - this asset's, unchanged: `ConditionCheck` the same condition.
  - **Weak identifiers.** For each:
    - asset not yet a holder: `Put` the lookup `ID#…` / `ASSET#<id>` with the raw spellings;
    - asset already a holder, with a raw-spelling change: `Update` the lookup;
    - in both cases, `Update` the guard to `generation = :g + 1`, on `generation = :g` (or
      `attribute_not_exists(pk)` when `:g` is 0);
    - when nothing changes, `ConditionCheck` the guard's generation if any applicable rule
      consulted that value.
  - **Type listing.** For a new asset, `Put` `TYPE#<assetType>` / `ASSET#<id>`.
- For **parked**:
  - `Put` the review item, keyed `REVIEW#<yyyy-mm of receivedAt>` / `<receivedAt>#<reviewId>`,
    with `reviewId` derived from the occurrence. It carries the occurrence, `status = open`, and
    `createdAt = updatedAt = decidedAt`, so it enters the `byStatus` queue. Its condition is
    `attribute_not_exists(pk)`. The review and its decision commit together, so a review without
    its decision is corruption (see Cancellation below).
  - `ConditionCheck` every guard consulted, every claim read, and the head of every candidate
    whose source limit was consulted.

**Raw spellings.** A claim or lookup keeps the **byte-smallest 8** distinct raw spellings it has
seen. If more were seen, it sets `rawOverflow`. The result does not depend on arrival order. Under
`match: exact`, a holder qualifies if the observation's raw value is in its set. A holder that
lacks the value but has `rawOverflow` is ambiguous for that rule.

**Action bounds.** At most 24 identifiers per observation (section 4). A weak identifier costs two
actions (lookup and guard); a strong identifier costs one.

| Decision | Actions |
|---|---|
| New | 6 fixed (to-do, decision, head, ledger, pending, type listing) + 2 per weak + 1 per strong. At most 54 |
| Match | 5 fixed + 2 per weak + 1 per strong. At most 53 |
| Parked | 3 (to-do, decision, review) + 1 per identifier + 1 head check. At most 28 |

Decisions and review items stay under 40 KB, because the candidate summary is bounded (section
4). The transaction stays far under 4 MB.

**Cancellation.** Cancellation reasons are logged as diagnostics only, because SDKs report them
inconsistently. After any cancellation or lost response, the worker reads the exact decision and
the exact to-do together, in one `TransactGetItems`, which gives an atomic snapshot. If that read
itself fails, it retries with backoff, and in the end leaves the to-do for the sweep; a failed
read is never classified. A decision that is read must pass the decision validator (section 1).

| Decision | To-do | Meaning | Action |
|---|---|---|---|
| Present | Absent | Committed | Continue from the decision |
| Absent | Present | Not committed | Check for an orphaned review (below); then re-resolve from fresh reads, up to 5 times; then leave it for the sweep |
| Present | Present | Corruption | Alarm; delete the to-do in a transaction that checks the decision exists |
| Absent | Absent | Corruption | Alarm |

**Orphaned review.** The review key is deterministic from the occurrence. When the decision is
absent and the to-do present, the worker reads that review key strongly. A review that exists
without its decision can only come from corruption or an outside write. The worker counts it as
corruption, raises the corruption alarm, and stops that work item without re-resolving it. The
to-do stays. Each later sweep run repeats the same single read, counts it again and moves on, so
the item never blocks other work and never retries a transaction. An operator repairs it.

**Contention is never classified as ambiguity.**

### 4. Resolution rules

Resolution uses the correlation rules, identifier types and asset types of the observation's
**frozen** `schemaRevision`. They are read strongly from `SCHEMA` / `V#<revision>` and are
immutable, so a worker may cache them by revision. That is a trust assumption, not something the
code checks: nothing changes or deletes a revision item in place, and a restore copies the same
revisions back (ADR-0018). The ingest, administration and read functions rely on it too: each
function instance caches up to eight revisions, as stored and compiled, and reads the active
pointer strongly on every request (`backend/src/store/schema-revisions.ts`). Identifiers are the stored normalized values;
they are never re-normalized. A schema activation therefore cannot change how an
already-accepted observation resolves. The decision records the revision.

**Confidence.** The schema compiler refuses any correlation rule below the confidence threshold,
so every rule is eligible to match automatically. Review-only rules do not exist in this version.
Data-model section 4's below-threshold sentence and the compiler's comment are amended to say so.

**Candidate sets.** For the observation's asset type, every applicable rule whose identifier
types are all present on the observation yields a candidate set. A rule's set is the
**intersection**, over its identifier types, of the assets holding that value:

- A strong value is held by its claim's owner, if any.
- A weak value is held by its lookup items, read with the weak-holder probe. More than 25 holders
  parks the observation unconditionally. A truncated set is never intersected.
- Under `match: exact`, a holder qualifies only as described under raw spellings (section 3).

**Candidates** are the union of every applicable rule's set, plus the owner of every strong
identifier the observation carries, whether or not a rule names that type. An existing claim is
mandatory identity evidence.

**Every weak value consulted by any applicable rule** has its guard checked or bumped in the
decision transaction. That includes non-winning rules and rules that found nothing. A decision
therefore commits only if the candidate set it computed is still the candidate set at commit.

| Candidates | Outcome |
|---|---|
| None, and the asset type is not retired in the frozen revision | **New** |
| None, and the asset type is retired in the frozen revision | **Parked** |
| Exactly one, of the observation's asset type, and the source fits within that asset's source limit | **Match** |
| Exactly one, but the source would exceed that asset's limit of 20 sources (section 6) | **Parked**, reason `source-limit` |
| Two or more, one of another asset type, any holder overflow, or any ambiguous raw set | **Parked** |

**What a decision records.**
- **Match.** The first rule in configured order whose set is non-empty. If no rule produced the
  match, `strong-claim:<type>` for the byte-smallest strong identifier type that did.
- **Parked.** Up to 25 candidates in asset-id byte order, plus, per applicable rule, its name,
  holder count and flags.
  - When every holder set was read completely: the total count, and the SHA-256 of the full
    sorted list.
  - When any probe overflowed: `truncated: true` and `countAtLeast: 26` for that value, and no
    full-list hash.

Consequences:
- A strong identifier owned by asset B, on an observation that otherwise matches asset A, parks
  it. Muster never moves a claim and never merges assets automatically (INV-D4).
- Weak-only rules may match automatically, serialized by guards.
- Weak lookups are not retired in this version, so weak-only rules park more as values move
  between assets. That is the safe direction; identifier lifecycle is a follow-up.
- Ingestion rejects an observation with more than **24 identifiers**.
- The cloud-identifier guarantee, that a strong cloud ID is fully qualified, is the deployment
  schema's responsibility. The compiler cannot verify it. A test validates the shipped example
  schema.

### 5. Schema compatibility

Activation of a new schema revision **refuses incompatible changes** with a clear error. This
applies to re-activating an older revision too.

**Activation is fenced.** It commits on the condition that the active pointer still names the
exact revision it compared against. On any conflict it rereads the active revision and repeats
the whole compatibility check; it never reuses an earlier check. Two concurrent activations that
add the same field under different types therefore cannot both succeed.

**Incompatible (refused):**
- removing or renaming an asset type or field (a rename is a removal plus an addition);
- narrowing a field's `appliesTo`;
- changing stored shape: field `type`, scalar-or-list cardinality, or list `items`, except the
  widening below;
- changing a field's normalization or canonical encoding;
- tightening validation so that an existing value or default could fail it: removing enum
  values, adding or replacing a pattern, raising a minimum, lowering a maximum, or reducing a
  length;
- making an existing field searchable or sortable, unless the old definition already
  guarantees, by its type and constraints, that every value fits the 256-byte index limit;
- removing, renaming or retiring an identifier type, or changing its strength, namespace rule,
  normalization or key encoding;
- retiring or changing a field that any identifier type uses as its namespace.

**Compatible (allowed):**
- new asset types, fields and identifier types;
- widening `appliesTo`;
- adding enum values, removing constraints, lowering minimums or raising maximums;
- `integer` to `number`, for a field or for list `items`, where the stored representation is
  unchanged;
- labels, descriptions, display and export settings, freshness, defaults, `required`, merge
  strategy, source priority and authority;
- correlation-rule changes of any kind, and identifier admission patterns, which affect only
  observations accepted under the new revision;
- security-classification changes. These are data-compatible, but any reduction is surfaced as
  security-reducing.

**Retirement replaces removal.** It is persistent schema state, available for asset types and
fields. Identifier types cannot be retired in this version.
- **A retired asset type** stays fully defined. New observations may match its existing assets,
  but an unmatched observation is parked instead of creating an asset. Existing heads, views,
  current records, re-merge and rebuild proceed normally. Observations accepted under an earlier
  revision resolve under that revision, so a queued observation may still create an asset of a
  type retired after it arrived.
- **A retired field** stays defined, with its storage contract unchanged. Historical frozen scopes
  still fold it, and existing values stay readable and mergeable. New observations cannot supply
  it, and default snapshot scope excludes it. It is read-only, and excluded from new defaults
  and completeness requirements.
- Retired fields and types still count toward the schema limits. Every field ever applicable to a
  type therefore stays within its 250-field budget, which bounds the source view (section 6).

**Old revisions stay immutable** while anything references them. Decisions keep their frozen
`schemaRevision`, and activation never re-resolves them.

**Clean breaks are not a rebuild.** Rebuild replays recorded decisions and frozen observations, so
it cannot re-type or re-identify data. A clean break needs a separately specified, audited
migration. That is out of scope.

**Reads across revisions: lineage (2026-12, security batch 2).** Activation does not refuse
incompatible changes yet (section 13), and even once it does, revisions activated before then stay
in the history. The read path therefore never assumes a field's name meant the same thing in every
revision. For the active revision R, each asset type T and field f that applies to T under R has
a lineage (`backend/src/read/lineage.ts`):

- **since**: the earliest revision from which, in every revision up to R, T exists, f is defined
  and applies to T, and f's stored shape is compatible with the one before: the same type, list
  item type and normalization, or `integer` to `number` (scalar or list items).
- **unbroken** when the pair never applied before `since` (f introduced, T added, or `appliesTo`
  widened to T at `since`); **broken** when it applied before under a definition that ended
  (removed and added again, its type removed and added again, or changed incompatibly).
- A revision that is missing, mislabelled or does not compile is unknown history: every pair is
  broken from the revision after it. The read function logs a fixed warning when the walk applies
  such a revision, which happens once per revision and function instance (revisions are applied
  in order and never twice, so nothing is kept to remember it), with the revision's number and a
  reason code (`missing`, `mislabelled` or `does-not-compile`), never the stored item or the
  compiler's text, so an operator can tell why old values are masked and search refused.

ADR-0012's masking rule uses it: a value of a broken pair is shown only if the revision it was
recorded under (the observation's `frozenSchemaRevision` in its provenance, or a genuine default's
`schemaRevision`) lies between `since` and R. A broken pair says only that the history cannot
show every value was recorded under the current definition, so a withheld value is one that
cannot be verified, not one known to be older. The lineage is computed once per function instance
and active revision, walking forward from revision 1 with individual strongly consistent reads of
the revision items, eight at a time, under the request's deadline. The first read of a round to
fail cancels the rest of the round and is the failure reported; the revisions before it are kept.
A failed read is not recorded and is read again by the next request, and a new activation reads
only the new revisions. Time is checked after every round, the last included, and again before
the schema is returned: a request whose schema read or walk ends past its deadline answers `503`,
and the next one uses what it read. Only the running result is kept: at most 100,000 pairs. A
longer history is not trimmed, since forgetting a removed name would make it look unbroken: every
pair is then treated as broken from the active revision, so only values recorded under the active
revision itself are shown and every search on a field is refused, and the function logs a warning
naming the limit.

**Trust assumption.** The same as for resolution (section 4): revision items are immutable, and
the revision in a value's provenance is the one processing froze from the observation. The read
path checks that the revision is written as Muster writes it and lies in the one canonical range
that processing also checks stored evidence against (1 to 999,999,999,
`backend/src/store/schema-revisions.ts` `isRevision`), and that the provenance names an
observation or a genuine default; it does not re-validate a stored value against an older
definition.

### 6. Projection: fold, then merge, each fenced by generations

The head carries:

| Attribute | Meaning |
|---|---|
| `assetId`, `assetType`, `headShard` | Immutable identity, and the `byHead` index keys |
| `sources` | The sources with a view of this asset, at most 20 |
| `assignGen` | Decisions committed to this asset |
| `foldedGen` | Every decision up to this generation is durably reflected in the source views |
| `viewsVersion` | Increments with every view write |
| `mergeGen` | Increments with every merge transaction, published or blocked |
| `mergedState` | `{viewsVersion, foldedGen, targetKey}` of the last merge |
| `mergeBlocked` | Absent, or the `{viewsVersion, foldedGen, targetKey}` a merge refused to publish |

`targetKey` is `<schemaRevision>|<registryVersion>|<mergeEngineVersion>` (section 7). Every head
write is transactional.

**At most 20 sources per asset.** An observation that would add a 21st source to an asset is
parked with reason `source-limit` (section 4). Merge input is therefore bounded at 20 views.

**A source view is a set of last-writer-wins registers.** Each observation has an **order key**:
data-model 3.2's ordering on the stored, key-encoded forms of `(observedAt, receivedAt,
observationId)`, then `instance` and `seq`. That key is unique and total. An observation
**touches**:
- under **patch**: each field present in its attributes, including an explicit null;
- under **snapshot**: each field in its frozen scope. A field that is present is set; a field in
  scope but absent becomes a **tombstone** (retracted);
- the **artifact list**, under snapshot always (absent means empty), and under patch only when it
  carries `artifacts`;
- the **latest-observation register**, always, whatever it carries.

Each register keeps the touch with the greatest order key. That result is the same as replaying
the observations in order, whatever order they arrive in. A late arrival therefore changes only
the registers where it is the latest touch. **No replay is ever needed.**

Each source's view is three items, written together:

| Item | Sort key | Holds | Maximum |
|---|---|---|---|
| Values | `SRC#<sourceId>#VALUES` | Per field: the value (stored JSON) or a tombstone, and the winning occurrence's `instance` | 250 × (64 + 1,024 + 26 + overhead) ≈ 290 KB |
| Origins | `SRC#<sourceId>#ORIGINS` | A map keyed by `instance` of each referenced occurrence: `observationId`, `observedAt`, `receivedAt`, `seq`, and its frozen `schemaRevision` and `schemaVersion`. Also the latest-observation register | 252 (250 field winners, one artifact winner, one latest observation) × about 400 bytes ≈ 100 KB |
| Artifacts | `SRC#<sourceId>#ARTIFACTS` | The winning artifact list and its origin | One observation's list, under 300 KB |

The origins map is keyed by occurrence, so it is canonical: equal register states produce
identical items whatever the arrival order. Unreferenced origins are dropped.

Every origin member has a validator limit: `instance` 26 bytes, `observationId` 200, `observedAt`
40, `receivedAt` 30 (the shared normalizer's fixed nine-digit fraction, checked by the shared
canonical-timestamp validator), `seq` 4, `schemaRevision` a number, and `schemaVersion` 64. That last limit
is new: the schema compiler gains a 64-byte maximum for `schemaVersion`. The implementing work
builds the maximum object of each item from the real validators and measures it with
`backend/src/store/item-size.ts`, as a test that gates the pull request. Every view item therefore fits with margin, and no
eviction is needed.

**Fold.** It proceeds in chunks of at most 100 generations, so each step is bounded and resumable.
1. Read the head strongly: `G = assignGen`, `F = foldedGen`. If `G = F`, there is nothing to
   fold. Let `F' = min(G, F + 100)`.
2. Query `PENDING#<id>` from generation `F + 1` to `F'`, strongly. A missing generation is
   corruption: alarm, and leave the asset for repair by rebuild.
3. For each source with markers in the chunk, read its view items strongly. Load each marker's
   occurrence (section 1) and apply it to the registers. Applying is idempotent.
4. Write each changed source in one transaction:
   - `Put` each changed view item, on its read `version` (or `attribute_not_exists`), with
     `version + 1`;
   - `Update` the head with `ADD viewsVersion 1`, on `foldedGen = :F`.
5. After every view write for the chunk lands, advance the head to `foldedGen = :F'`, on
   `foldedGen = :F AND assignGen >= :F'`. Then repeat from step 1.

Any failed write restarts from step 1. Two concurrent folders converge, because each view write is
a compare-and-swap and registers are idempotent. A folder advances `foldedGen` only if all its
writes for the chunk landed.

**Marker clean-up.** A pending marker is deleted only in a transaction that also checks
`head.foldedGen >= :gen`. One head check covers up to 99 markers.

**Merge** (data-model 5): a pure function of the views, the rules, and an evaluation time passed
in.
1. Read the head strongly: `G`, `F`, `V = viewsVersion`, `M = mergeGen`. If `G ≠ F`, fold first.
   Every caller, including the re-merge pass, folds before it merges.
2. Query every view item (`SRC#` prefix) strongly: at most 60 items. Read the current record
   strongly.
3. Read the rules strongly:
   - the active schema pointer, and its revision item `R` (immutable, so cacheable by revision);
   - the registry pointer `Reg`, and for each source in the views, its latest registration at or
     before `Reg` (the source-registration read);
   - the active merge engine version, `MERGEENGINE` / `ACTIVE`.

   A missing expected item is a retryable failure, never "use the previous one". If the active
   merge engine version is not this code's, the merge stops and retries later.
4. Compute the current record, the change-log diff against the current record read, and the
   complete findings. Measure every item.
5. Commit one transaction.
   - **Published:**
     - `Update` the head: `mergeGen = :M + 1`, `mergedState = {V, G, targetKey}`, remove
       `mergeBlocked`, `projectPendingShard` and `projectPendingAt`. Condition:
       `mergeGen = :M AND viewsVersion = :V AND assignGen = :G AND foldedGen = :G`.
     - `Put` the current record.
     - `Put` the change-log parts `CHANGE#<M+1, 12 digits>#<part>` (section 8), if the logical
       content changed.
     - `Put` the findings item, `ASSET#<id>` / `FINDINGS`.
     - `ConditionCheck` the schema pointer (`revision = R`), the registry pointer
       (`version = Reg`), and the merge engine item (`version = ` this code's).
   - **Blocked** (an output would exceed its budget):
     - the same head update and conditions, but setting `mergeBlocked = {V, G, targetKey}`;
     - the same three checks;
     - `Put` the current record as a bounded **blocked envelope**: the asset's identity,
       `blocked: true` and the sizes, with no attributes. It still carries the system attributes
       that key the current-record indexes (`freshnessStatus`, `lastObservedAt`, `curationState`
       and `updatedAt`, computed by the merge as for a published record), so a blocked asset
       stays listed. The previous record is not kept as the current record, so the projection
       stays a deterministic function of the evidence and a rebuild produces the same envelope.
       This amends data-model section 6.4, which kept the previous record;
     - a findings item holding only `record-too-large`, with the sizes;
     - a change-log entry noting the block, so belief history keeps what was displaced.

   A blocked asset is retried when a new decision, a view write, or a target change produces a
   different `{V, G, targetKey}`. Folding is never suppressed.

**Current-record envelope.** `lastObservedAt` and per-source freshness come from each source's
latest-observation register. They are computed by the merge from its inputs, like every other
field.

**Transaction bounds.**
- **Published merge:** 1 head, 1 current record (at most 380 KB), at most 3 change-log parts (at
  most 350 KB each), 1 findings item (at most 350 KB), and 3 checks. That is at most 9 actions
  and under 2 MB.
- **View write:** at most 4 actions and under 700 KB.

**Phase 3 note.** A register keeps only its winner. When a steward moves a winning observation to
another asset, the old asset's previous winner cannot be recovered from a compensating marker
alone. Phase 3 must refold the affected source of the losing asset from its ledger, or define its
own bounded protocol.

**As built (2026-10-26): field-index items** (data-model 6.5) are written by the merge, in the
transaction that publishes the current record, from `backend/src/field-index.ts`; the merge reads
the published record to work out which entries to replace, and the merge engine version moved to
`merge-2`. The repair rebuild and the evidence restore write the same entries on publish. Until
the re-merge pass existed (2026-10-27), an asset got its entries on its next merge; since then the
pass gives every other asset its entries within the hour. `IDXSTAT` statistics and
the query planner arrive with the search read API. The identifiers summary in the current record
is still deferred. Identifier queries use claims and lookups.

### 7. Re-merge after a rules change

**What makes a merge stale.** A merge is stale when its `targetKey` differs from the active one:
- `schemaRevision` is the active schema revision;
- `registryVersion` is the registry pointer's version;
- `mergeEngineVersion` is the active version in `MERGEENGINE` / `ACTIVE`.

Every registry change, including a collector-only change, therefore triggers a full re-merge.
Registry changes are rare administrative acts, and a full re-merge costs about $2 per 100,000
assets (section 14). In exchange, the merge needs no derived configuration to maintain, and the
admin API is unchanged. Provenance records `registryVersion`, so two merges under the same rules
produce identical logical content.

**The merge engine version is activated, not assumed.** It covers the merge only. Every deploy
that changes worker code runs a deployment step that writes the new version to `MERGEENGINE` /
`ACTIVE` (its lifecycle is in section 11).
- Until then, the new code's merges stop at step 3 and retry.
- After it, old code still running fails the check, and the merge is redone by new code.

Every published merge was therefore computed by the active merge engine. Merge reads only views
and rules, so an old merge leaves nothing behind.

**Resolution and fold are not version-fenced; their semantics change only by rebuild.** A decision
and a view write are durable, so a fence on them could not undo what old code already landed.
Instead:
- An ordinary deploy may change resolution or fold code only if every observation produces the
  same decision and the same registers under both versions. Tests compare the two.
- A change that alters resolution or fold results is a **pipeline-incompatible change**. It
  deploys only through the quiesced rebuild (section 13): stop processing, wait out running
  workers, deploy, rebuild, resume. Already-recorded decisions are replayed as recorded, never
  re-resolved.

**Enumeration.** A new sparse index, `byHead` (`headShard`, `assetId`), projects `mergedState`
and `mergeBlocked`. Every head carries both keys from creation, so enumeration covers every asset,
including assets of retired types. Type listings are not used for it.

**The pass.** It runs hourly, plus immediately after a target change is detected:
- It pages every shard of `byHead`. It merges (folding first) every asset that is not current
  under the active `targetKey` and not blocked under that same target.
- Its checkpoint names the target it was computed for. A target change discards the checkpoint
  and starts over.
- An asset that fails is left for the next pass, which re-enumerates everything. The cursor never
  makes skipping permanent.
- It is time-budgeted with shard rotation, like the archiver's sweep (ADR-0011).

**Completion is best-effort, and labeled so.** The index is eventually consistent, so a pass
cannot prove completeness. A pass records **complete (as indexed)** when a full enumeration finds
no stale, unblocked entry. Hourly passes continue after that, and the backlog alarms stay in
force.

**The window.** Until the pass completes, assets differ in which rules merged them, and each
current record's provenance says which. The merge's checks guarantee that nothing publishes under
rules or code that were replaced while it ran.

**As built (2026-10-27): the re-merge pass** is `backend/src/processing/remerge.ts`, its own
function (`<prefix>-<env>-remerge`) and role, run hourly by an EventBridge schedule, one run at a
time (reserved concurrency 1; 0 and the schedule disabled while `processing.paused`). The `byHead`
index projects `mergedState` and `mergeBlocked`, so a fold or a decision, which change neither,
writes nothing to it. It differs from this section as follows:
- **Hourly only.** Nothing runs it "immediately after a target change": starting it from the
  admin API would give the admin role the right to invoke a function. `scripts/remerge-now.sh`
  runs it on demand, and the schema-activation and source screens say records follow within
  about an hour.
- **The merge engine version is the code's constant; `MERGEENGINE` / `ACTIVE` and its activation
  role are not built.** Without the marker, a worker still running the previous code during a
  deploy can publish a merge under the old engine. Its head then carries the old target key, so
  the next pass merges it again (and the pass itself never downgrades, below). The guarantee "every published merge was computed by the active
  engine" becomes "within an hour of a deploy". The marker returns when a merge engine change
  needs the stronger guarantee.
- **One checkpoint item** (`SWEEP#process-remerge` / `CHECKPOINT`) holds the target, the shards
  this pass finished, a cursor for each shard part-way, and when a pass was last clean. It is
  saved after every page, so a run that dies loses one page per shard at most. No projection
  starts after 10 minutes. At 13, a projection still running stops before its next occurrence
  load, before its merge reads the source registrations, or just before the merge's transaction
  (a fold chunk writes only after loading all of its occurrences, each chunk commits on its own,
  and a merge writes only in that one transaction) and is left for the next run. Only a request
  already in flight can outlast the stop, so a run ends inside Lambda's 15.
- **Four merges at once, with backoff.** Every merge transaction condition-checks the schema and
  registry pointers, and DynamoDB cancels concurrent transactions that include the same item. At
  16 at once, a dev catch-up of 2,600 assets met about 3,000 cancellations and a few assets lost
  all eight attempts. A lost race now waits a random time (up to 50 ms, doubling, at most 2 s)
  before retrying. The worker's own merges meet the same contention during a catch-up, and the
  stream retries them. The pointers' own writes (a source edit, a schema activation) meet the same
  conflicts during a catch-up: in dev a source save failed with a 500. They now wait a random
  time (up to 50 ms, doubling, at most 1 s) and retry, up to eight attempts.
- **A checkpoint that does not parse**, or claims a time to come, is corruption: only the pass
  writes it. The run counts `Corruption`, starts a new pass, and dates the last clean pass at the
  epoch, so the backlog alarm fires until a pass is clean.
- **Never a downgrade.** A run of the previous code still going during a deploy would see every
  record the new engine merged as stale. The pass leaves a head merged, or blocked, under a newer
  engine than its own, both when it picks assets and again inside the merge (`keepNewerEngine`).
  The worker has no such guard; an old-engine merge it publishes is caught by the next pass.
  Such heads are counted (`newerEngine` in the run's report), whether the index or only the live
  head shows the newer engine, and keep the pass unclean, because
  after a **rollback** of a merge engine they stay as the newer engine left them: rolling back
  a merge engine needs a repair rebuild, and the backlog alarm fires until one runs.
- **Quiesce.** `scripts/rebuild.sh` also requires the pass's reserved concurrency to be zero and
  its `ConcurrentExecutions` metric idle; `scripts/restore.sh` waits after the freeze until that
  metric shows no run for five minutes (at most 20).
- **Its index is built after the deploy.** CloudFormation reports a deploy finished while
  DynamoDB is still building a new index; until it is built, each run fails every shard and
  tries again the next hour.
- **Clean, as indexed:** a full pass that merged, blocked and failed nothing. An entry the index
  still shows as stale but whose head is current is a no-op, not a merge. A pass that merged
  something and failed nothing is followed at once by one more pass, to confirm it left nothing
  behind. The backlog age, alarmed past 24 hours, is the time since the last clean pass.
- **An asset whose first merge never happened** (decided, then the worker stopped) has no
  `mergedState`, so the pass merges it. An asset with unfolded generations but a current target
  is left to the projection sweep, as designed.
- **Its role** (section 11, projection roles) also reads decisions (`DECAUTO#`) and to-dos
  (`TODO#`): fold reads an occurrence's decision together with its to-do in one consistent read.
  It reads and lists `decisions/auto/` as well as `observations/`, for decisions no longer hot.
  It has no grant on `MERGEENGINE`. `scripts/verify-archiver-iam.sh` probes it.
- **Monitoring** is two series in `Muster/Processing`, `RemergeRuns` and
  `RemergeBacklogAgeSeconds`, and two alarms, `processing-remerge-heartbeat` (no completed run in
  three hours) and `processing-remerge-incomplete`. The worker's own series (`MissingMarkers`,
  `ValidationFailures`, `BlockedMerges`) count the pass's projections too.

### 8. The change log is belief history

Each published merge whose logical content differs from the current record it read appends a
change-log entry. The entry holds the field-level diffs, the selecting occurrence and rule, and
the merge generation. Its keys derive from the committed merge generation, so two merges can
never write the same entry.

A diff larger than one item is split into at most three parts. Beyond that, the entry records the
changed field names only, with a `truncated` flag.

The change log records **what Muster believed, and when**. That includes beliefs a later late
arrival corrected, which is exactly what "why did we believe X in January" asks. It is not a
deterministic projection. A repair rebuild copies it from the previous table (section 13). It is
retained indefinitely and covered by backups. An evidence-only restore (ADR-0018) loses whatever
the backups do not hold, and that record says so.

Determinism is asserted on the **logical content** of views and current records: registers
(values, tombstones and origins), attributes, provenance and quality. Housekeeping is excluded:
versions, generations, `updatedAt`, and the pending attributes. A property test checks that random
permutations of the same observations, folded and merged under fixed rules, produce identical
logical content.

**As built (2026-11-03, #76).** The change log follows this section with three amendments.
- **What counts as a change.** An entry is written when a field's value changes, or the basis of
  the belief does: a different source wins, a different rule selects it, or it falls back to the
  schema default. Also when the record is created, a source starts or stops reporting the asset,
  artifacts are added or removed, the record becomes blocked or unblocked, or its curation state
  changes. A newer report that repeats the same value under the same source and rule is **not** a
  change, though the record then cites it. Neither are `lastObservedAt`, per-source receipt times
  or the rule-version stamps. Read literally, "logical content differs" would count every report,
  since every report becomes the provenance of what it repeats: about 4,000 entries a day at
  2,000 assets with two daily sources, nearly all saying nothing changed, and 30 to 60 times the
  storage. The `AssetHistory` artboard already shows the narrower version. Logical content is
  still what determinism is asserted on; this definition is the change log's alone.
- **Layout.** An entry is `CHANGE#<assetId>` / `<generation, 12 digits>#<part>`, in a partition
  of its own rather than under `ASSET#<assetId>`. The read role then lists history without being
  able to list an asset's views or ledger, and the processing roles' only grant on it is a
  transactional put, so nothing in the pipeline can update or delete history (INV-D8). Each part
  is put on `attribute_not_exists(pk)`; an existing entry at the generation a merge commits, with
  the head's conditions holding, is corruption and is thrown, not retried. An entry carries
  `kind` (`merge`, `rebuild` or `restore`), `at` (the wall-clock time of the publish: the merged
  record still reads no clock), `created` on an asset's first record, the changed fields with
  `before` and `after` (value and provenance), source, artifact, block and curation changes, and
  the rule versions the merge applied. Parts are packed by field in name order; the first carries
  the rest. An artifact is recorded by its hash, source and kind only (its media type has no
  length limit), so the first part without its fields is always small; a truncated entry lists as
  many changed field names as fit and counts the rest (`changedFieldsOmitted`). An existing entry
  at a merge's generation is counted as `Corruption`.
- **Blocked envelopes** carry no attributes, sources or artifacts. Entering a block records every
  value it displaced; leaving one, every value it restores. Sources and artifacts are compared only
  between two published records.

The merge engine version is unchanged (`merge-2`): the record is not, so no re-merge is needed.
During the deploy that introduces it, a merge by the old code writes no entry; the next merge's
entry is still against the record that merge published. Assets merged before have no history
until their next change. Every role that can read an asset may read its history (maintainer
decision, 2026-11-03), masked by the record's rule. Cost: under $0.25 a month after a year at
2,000 assets reported daily, about $1 at 10,000 (ADR-0019 section 2).

### 9. Merge semantics

Each field's strategy comes from the schema. The ranking keys are:
- **list position:** the field's `sourcePriority` list, earlier first;
- **priority:** the source's `defaultPriority`, where a **higher number wins** (default 100, range
  0 to 1000);
- **order key:** the later observation wins;
- **source id:** byte order, smaller first.

| Strategy | Eligible values | Winner, by these keys in turn |
|---|---|---|
| `manual_then_precedence` (default) | A live manual override, else every source's value | The override; else list position, priority, order key, source id |
| `precedence` | Every source's value | List position, priority, order key, source id |
| `freshest` | Every source's value | Order key, then source id. **No priority comparison** |
| `authoritative_only` | Values from the field's `authoritativeSources`, plus any source whose registration lists the field in `authoritativeFields` | List position, priority, order key, source id. Other sources' values are recorded as conflicts |

- **Manual overrides** do not exist until Phase 3. The merge receives an empty list, so
  `manual_then_precedence` behaves as `precedence`.
- **Explicit null** from a source is a value, "this is empty", and it competes like any other. A
  tombstone is no value.
- **Schema `default`** applies only when no eligible source supplies the field. Its provenance is
  `{default: true, rule: "default:<field>", schemaRevision}`.
- **Retired fields** stay in views and current records, and merge like any other field. **Retired
  asset types** merge like any other.
- **Provenance** names the occurrence `(sourceId, observationId, instance, receivedAt)`, the rule,
  the frozen and active `schemaRevision` and `schemaVersion`, `registryVersion`, and
  `mergeEngineVersion`.
- **Artifacts.** References are ordered by the full tuple `(sha256, uri, kind, mediaType, bytes)`,
  with an absent element sorting first. Duplicates by SHA-256 keep the smallest tuple. The current
  record lists the first 50.
- **Findings** are recomputed in full by every merge into one item per asset, `ASSET#<id>` /
  `FINDINGS`, written in the merge transaction. Findings live in the inventory table, so a rebuild
  into a new table leaves none behind.
  - `conflict`: per field, at most 3 candidates, sorted by the merge's own ranking;
  - `field-retracted`: per source and field, from tombstones;
  - `completeness`: required fields missing after merge;
  - `record-too-large`.

  The fields are sorted by name. If the item would exceed 350 KB, entries are dropped from the end
  and an overflow count is kept. A finding absent from the latest merge is closed by omission.
  Duplicate detection, freshness and stale-source findings are later batches.

### 10. Evidence reaches S3 from the committed item, with a stated recovery point

**Archival.** Decisions are committed to DynamoDB first, inside the transaction that justifies
them. The worker then archives the payload to
`decisions/auto/<sourceId>/<observationId>/<instance>.json`, with each id encoded as a single path
component, using `If-None-Match`.
- On `409`, it retries with backoff.
- On `412`, it reads the existing object, validates it, and compares canonical bytes. A
  difference is never overwritten; it is counted and alarmed.
- Then it removes `archivePending`, and sets `archivedAt` and `ttl = hotUntil` (the decision's
  frozen value, so the immutable S3 copy records exactly when the hot copy expires), by an update that IAM limits to those attributes. The condition is
  `attribute_exists(pk) AND attribute_not_exists(archivedAt) AND archivePending = :shard`. If the
  condition fails, a strong reread that finds `archivedAt` means the work is already done.

A decision whose worker died after the commit stays in `byArchivePending` under its `D` shard,
and the archive sweep (section 12) confirms it. A decision expires from DynamoDB only after its
archive is confirmed, like an observation (ADR-0011).

**Recovery-point objective.** Identity and projections take effect when the decision transaction
commits. They do not wait for the S3 copies of the observation and the decision. This is a
deliberate trade-off, accepted by the maintainer on 2026-10-04.
- **Evidence-only restore** loses the work whose S3 copies had not landed. Both copies are
  normally written within seconds of the commit. The objective, in normal operation, is
  **15 minutes**:
  - when processing is enabled, configuration validation sets the observation sweep's
    eligibility delay to 5 minutes and its interval to at most 10;
  - the decision-archive sweep has a 5-minute delay and a 5-minute interval;
  - alarms fire when the oldest unarchived observation or decision is older than 10 minutes.

  This is an objective, not a guarantee. Throttling, a backlog or a permissions failure can
  exceed it, which is why the backlog and failure alarms exist.
- **Table backups are not used to restore evidence or projections.** A backup is not
  transaction-consistent: it can hold part of a recent transaction, an item marked archived whose
  S3 object is missing, or a to-do whose decision exists only in S3. Rather than reconcile every
  such state, **every recovery from lost tables is an evidence restore** into fresh tables, from
  the S3 evidence plus a restored control table. That procedure is ADR-0018. This record
  guarantees its inputs: the version-2 occurrence objects with their frozen hot window (section
  1), every decision in S3 within the objective above, and the control table's existing backups.
- **A mismatched archive** is caught by the decision's `evidenceDigest` (section 1). Rebuild
  reports every decision whose evidence no longer matches, and does not apply it silently.

Data-model section 1's "written to S3 … before any projection derived from it" and the minimum
recovery set are amended to state this objective.

### 11. Roles

Grants are exact pairs of action and prefix, never a cross-product. Every grant except a `Scan`
uses `ForAllValues:StringLike` on `dynamodb:LeadingKeys`.
- **Transaction-only** writes (`PutItem`, `UpdateItem`, `DeleteItem`) are granted in statements
  conditioned on `dynamodb:EnclosingOperation = TransactWriteItems`.
- `ConditionCheckItem` is granted in its own statement, on its exact prefixes. Whether that
  statement can also carry the `EnclosingOperation` condition is settled by the live test, and
  the working shape is documented. `ConditionCheckItem` has no standalone API, so little rides
  on it.
- Every transactional grant, for the worker, ingest and rebuild roles alike, carries
  `StringEqualsIfExists: {"dynamodb:ReturnValues": "NONE"}`. A failed condition therefore cannot
  return an item the role may not read.
- A `Scan` cannot be row-limited, so it appears only in the temporary rebuild role. Its
  projection is enforced with `dynamodb:Select = SPECIFIC_ATTRIBUTES` and an exact
  `dynamodb:Attributes` list, as ADR-0011's conversion role does.

**Worker roles.** Every processing function has its own role (INV-S3). The two **resolver**
functions, the stream consumer and the to-do sweep, resolve and then fold and merge; each role
holds the worker grants in the tables below. Only the stream consumer's role has the stream grant,
and only the to-do sweep's role has the `T*` index query and `SWEEP#process-todo`. The two
**projection** functions, the projection sweep and the re-merge pass, only fold and merge. Their
roles hold the projection subset, listed after the tables.

**Worker: observations table**

| Grant | Actions and prefixes |
|---|---|
| Reads | `GetItem` on `SRC#*`, `TODO#*` and `DECAUTO#*`; `Query` on `index/byArchivePending` for partitions `T*` only |
| Stream | `GetRecords`, `GetShardIterator` and `DescribeStream` on the observations table's stream ARN; `ListStreams`, which supports no resource restriction, on `*` (a documented INV-S3 exception) |
| Transaction only | `PutItem` on `DECAUTO#*`; `DeleteItem` on `TODO#*` |
| Condition checks | `ConditionCheckItem` on `DECAUTO#*` |
| Standalone | `UpdateItem` on `DECAUTO#*`, limited by `dynamodb:Attributes` to `pk`, `sk`, `archivePending`, `archivedAt` and `ttl`, with `ReturnValues` `NONE` |

There is no update or delete on `SRC#*`, so INV-D1 is unchanged. `TransactGetItems` is authorized
as its `GetItem`s. The worker archives its own decisions inline after each commit, but never
queries the `D` shards; the decision-archive function alone sweeps them.


**Worker: inventory table**

| Grant | Actions and prefixes |
|---|---|
| Reads | `GetItem` and `Query` on `ASSET#*`, `ID#*` and `PENDING#*`. No index queries: `byHead` belongs to the re-merge pass and `byProjectPending` to the projection sweep |
| Transaction only | `PutItem` and `UpdateItem` on `ASSET#*` and `ID#*`; `PutItem` on `TYPE#*`; `PutItem` and `DeleteItem` on `PENDING#*`; `PutItem` and `DeleteItem` on `IDX#*`, the field index the merge replaces (added 2026-10-26, data-model 6.5) |
| Condition checks | `ConditionCheckItem` on `ASSET#*` and `ID#*` |
| Standalone | None |

A pending-marker delete always travels with a check of `head.foldedGen >= :gen`, so no marker
above `foldedGen` can disappear.

**Worker: control table**

| Grant | Actions and prefixes |
|---|---|
| Strong reads | `GetItem` on `SCHEMA`, `SOURCEREGISTRY` and `MERGEENGINE`; `GetItem` and `Query` on `SOURCE#*`; `GetItem` on `REVIEW#*`, for the orphaned-review check (section 3) |
| Transaction only | `PutItem` on `REVIEW#*` |
| Condition checks | `ConditionCheckItem` on `SCHEMA`, `SOURCEREGISTRY` and `MERGEENGINE` |
| Standalone | To-do sweep only: `GetItem` and `PutItem` on exactly `SWEEP#process-todo` |

**Worker: S3 and KMS**
- `PutObject` on `decisions/auto/*`, only with `s3:if-none-match: *`.
- `GetObject` on `decisions/auto/*` and `observations/*`, granted on object ARNs only. No
  `ListBucket`: every normal operation
  knows its exact key, so a denied read is treated as missing-or-denied and retried.
  *Amended by ADR-0018 section 6:* the worker also holds `ListBucket` limited to the
  `observations/` prefix, so a missing occurrence archive answers 404 rather than 403 when it
  reads an occurrence that is no longer hot.
- The four named KMS actions on the customer-managed key, when one is configured.

**Projection roles** (projection sweep, re-merge pass) hold only what fold and merge use:
- observations table: `GetItem` on `SRC#*`, to load an occurrence's content;
- S3: `GetObject` on `observations/*`;
- inventory table: `GetItem` and `Query` on `ASSET#*` and `PENDING#*`, plus `Query` on
  `index/byProjectPending` (projection sweep) or `index/byHead` (re-merge pass); transaction-only `PutItem` and
  `UpdateItem` on `ASSET#*`, `DeleteItem` on `PENDING#*`, and `PutItem` and `DeleteItem` on
  `IDX#*` (the merge's field index); `ConditionCheckItem` on `ASSET#*`;
- control table: the strong reads and condition checks on `SCHEMA`, `SOURCEREGISTRY`,
  `MERGEENGINE` and `SOURCE#*`; and `GetItem` and `PutItem` on exactly its own checkpoint,
  `SWEEP#process-project` or `SWEEP#process-remerge`;
- KMS where configured.

They cannot write decisions, reviews, claims, lookups, guards or type listings, delete to-dos, or
read the stream.

**Decision-archive function.** The decision-archive sweep (section 12) is its own function with
its own role, so it can keep running while the worker is stopped (section 13). The worker keeps its
grants for archiving inline after each commit. The sweep's role holds only:
- `Query` on `index/byArchivePending` for partitions `D*`;
- `GetItem` on `DECAUTO#*`, and the standalone housekeeping `UpdateItem` on `DECAUTO#*` exactly as
  the worker has it;
- `PutObject` on `decisions/auto/*`, only with `s3:if-none-match: *`, and `GetObject` on
  `decisions/auto/*` for the `412` comparison;
- `GetItem` and `PutItem` on `SWEEP#process-archive`;
- KMS where configured.

**Ingest role.** Narrowed from today's table-wide observations grant. Everything it keeps is
listed:
- **Observations table:**
  - `PutItem` on `SRC#*` and `TODO#*`, transaction only;
  - `PutItem` on `BATCH#*`;
  - `GetItem` on `SRC#*`.
- **Control table (unchanged):**
  - `GetItem` on `SOURCE#*`, `COLLECTOR#*`, `CLIENT#*`, `SCHEMA` and `SOURCEREGISTRY`;
  - `UpdateItem` on `HEALTH#*`.
- **S3 (unchanged):** `PutObject` on `raw/*` and `observations/*`, only with
  `s3:if-none-match: *`.
- **KMS (unchanged):** its existing key grants.

**Archiver role.** Its `byArchivePending` query is narrowed to partitions `P*`. It cannot read
to-do or decision-archive entries.

**Engine-activation role.** A deployment custom resource writes `MERGEENGINE` / `ACTIVE`. The
marker has its own partition, so the grant covers nothing else.
- Its role has only `PutItem` on leading key `MERGEENGINE`, limited by `dynamodb:Attributes` to
  `pk`, `sk`, `version` and `activatedAt`, with `ReturnValues` `NONE`, plus KMS where
  configured.
- **Lifecycle.** CloudFormation re-runs a custom resource only when its properties change, so
  the worker code's asset hash is a property of the resource. Every worker code change therefore
  re-runs it.
- **The marker is an assertion, not a transition.** The activation function writes exactly one
  value: the worker asset hash baked into its own environment by the same deploy. It ignores any
  version in the invoking event. For a CloudFormation request it first checks that the request's
  hash property equals its baked hash, and refuses a mismatch, which is a stale request from a
  superseded deploy or rollback. After a rollback, CloudFormation has already restored the
  function's environment, so the function asserts the rolled-back hash.
  - The physical resource id is fixed, so an update never triggers a replacement and its delete.
  - **Delete** does nothing. A deleted stack's function no longer exists, so it cannot write.
  - **Self-healing.** An EventBridge schedule also invokes the function every 15 minutes, and it
    re-asserts its baked hash. Any stale write that slips through (for example an invocation that
    began before a deploy and finished after it) is therefore corrected within 15 minutes. Until
    then, merges stop and retry; they never publish under the wrong engine.
- Its resource policy allows invocation only by the CloudFormation service for this stack and by
  that one schedule rule (`aws:SourceAccount` and `aws:SourceArn`). No application or
  administrator role holds `lambda:InvokeFunction` on it, or `iam:PassRole` for its role.

Tests cover duplicate delivery, two consecutive deploys, a rollback, a stale request refused after
a rollback, a wrong marker corrected by the schedule, and stack deletion. The live test proves a direct invocation fails, and that the role is denied every
other key.

**Admin role.** The exact-grant rule above applies to the roles this record creates or narrows.
The existing admin role keeps its table-wide control grant in this batch, with an explicit deny on
`MERGEENGINE`, `SWEEP#*` and `REBUILD#*`, written with `ForAnyValue:StringLike` so that a
transaction mixing allowed and denied keys is still denied, so an administrator cannot fake engine activation, sweep
progress or rebuild state. The residual risk is stated plainly: an authenticated administrator
can still write other control items, including `REVIEW#`. Narrowing the admin role to exact
prefixes is a follow-up.

**Steward evidence.** No role in this record can write `DECSTEWARD#*`, `decisions/steward/*`, or
`MANUAL#*`. Manual overrides (Phase 3) live at `MANUAL#<assetId>`, instead of the data model's
`ASSET#<id>` / `MANUAL#<field>`, because `LeadingKeys` cannot see sort keys.

IAM cannot require a write's condition expression; the code supplies those conditions, and tests
prove it.

**Live verification** is a gate: a failing check blocks the pull request, and there is no
fallback to an unscoped grant. A script like `verify-archiver-iam.sh` proves:
- every standalone write to `ASSET#`, `ID#`, `TYPE#`, `PENDING#`, `IDX#` and `REVIEW#` is denied;
- a standalone `PutItem` or `DeleteItem` on `DECAUTO#` is denied, and so is an update touching
  any attribute beyond the housekeeping ones or asking for return values; the exact housekeeping
  update succeeds;
- a transactional action requesting `ALL_OLD` on a failed condition is denied;
- a standalone delete of a to-do is denied;
- every update or delete of `SRC#` is denied;
- writes to `DECSTEWARD#`, `MANUAL#` and `decisions/steward/` are denied;
- index queries outside each role's shard letters are denied, for the worker and the archiver,
  against real GSI partition values;
- no worker role can list the bucket (except `observations/`, ADR-0018 section 6), query the `D`
  shards, or write `SWEEP#process-archive`;
- the stream consumer's role can read the observations stream and no other stream;
- each worker role holds only its own function's grants: only the stream consumer reads the
  stream, the resolver roles cannot query `byHead` or `byProjectPending`, and the projection
  roles cannot write decisions, reviews or identity items;
- the admin role cannot write `MERGEENGINE`, `SWEEP#` or `REBUILD#`;
- S3 overwrites of decisions are denied;
- the permitted transactions, including those with condition checks, succeed;
- the ingest role can no longer write outside its prefixes.

### 12. Triggers and operations

**Stream.** A second event source mapping on the observations stream, filtered to `INSERT` of
`TODO#` items. It reports partial batch failures and bisects on error. A failed record is logged
and left to the sweep. The stream now has two readers; a third consumer needs a different fan-out.

**Sweeps.** Three independent schedules. Each has its own checkpoint (`SWEEP#process-todo`,
`-archive`, `-project`), time budget, and shard rotation as in ADR-0011. Each run uses a fixed
cutoff computed when it starts, and pages each shard from the oldest entry to the cutoff. An item
that fails is counted and skipped for that run, and revisited by the next.

**Each class runs in its own function.** The stream consumer, the to-do sweep, the projection
sweep, the re-merge pass and the decision-archive sweep are five Lambda functions built from one
code bundle. Each sweep function has its own reserved concurrency of 1. The stream consumer has
its own reserved concurrency, sized by the dev measurement. Reserved concurrency is set aside per
function, so a stream backlog can throttle only the stream consumer; it cannot take the capacity a
sweep needs. Each scheduled invocation is asynchronous, with two retries and a maximum event age
of 15 minutes; a lost run is simply replaced by the next. Every sweep writes its checkpoint's
`lastRunAt` at the end of each run and emits its own completed-runs metric. Each sweep has its own
alarm, which fires when it has completed no run in three of its intervals, with missing data
treated as breaching, so a sweep that never starts still alarms.

| Sweep | Every | Cutoff | Covers |
|---|---|---|---|
| To-do | 15 minutes | 15 minutes before start | `T` shards of `byArchivePending` |
| Decision archive (its own function) | 5 minutes | 5 minutes before start | `D` shards of `byArchivePending` |
| Projection | 15 minutes | 15 minutes before start | `Q` shards of the new sparse index `byProjectPending` (`projectPendingShard`, `projectPendingAt`) |

Because the classes never share a run or a function, a backlog in one cannot starve another. A
live test holds a sustained stream backlog in dev and shows the to-do sweep's checkpoint still
advancing.

`projectPendingAt` is set with `if_not_exists`, so continuous traffic cannot keep an old dirty
asset looking young. It is removed only by a merge transaction that commits for the exact
generation it read. Overlapping runs are safe, because every step is conditional.

**Re-merge pass**, as in section 7.

**Metrics** (EMF, namespace `Muster/Processing`, one total per installation: the only dimensions
are `Prefix` and `Environment`, so installations sharing an account never share a series), 19
series:
- resolutions: new, matched, parked;
- parked for the source limit;
- retries;
- failures;
- archive mismatches;
- validation failures;
- oldest to-do age;
- oldest unarchived decision age;
- oldest pending-projection age;
- missing pending markers;
- corruption cases;
- blocked merges;
- re-merge pass completion;
- completed runs, one series per sweep: to-do, decision archive, projection and re-merge.

**Alarms** (13):
- oldest to-do age;
- oldest unarchived decision age, at 10 minutes;
- oldest unarchived observation age, at 10 minutes, on ADR-0011's existing metric;
- oldest pending-projection age;
- archive mismatches;
- validation failures;
- missing pending markers and corruption cases;
- failures;
- re-merge incomplete for more than 24 hours;
- one per sweep (four), for no completed run in three of its intervals.

**Gate.** Processing is deployed only when `processing.enabled` is true. It defaults to false.
Enabling it sets the observation sweep's timing (section 10).

**As built (2026-10-31, #74): the to-do sweep** is `backend/src/processing/todo-sweep.ts`, its own
function (`<prefix>-<env>-todosweep`) and role, run every 15 minutes by an EventBridge schedule,
one run at a time (reserved concurrency 1; 0 and the schedule disabled while
`processing.paused`), asynchronously with two retries and a maximum event age of 15 minutes. It
puts each to-do through `processTodo`, the stream consumer's own code. In detail:
- **Role.** The stream consumer's grants of section 11 come from one method that builds both
  roles, so they cannot drift. The sweep adds exactly `Query` on `index/byArchivePending` with
  leading keys `T*`, and `GetItem` and `PutItem` on `SWEEP#process-todo` with `ReturnValues`
  `NONE`. It has no stream grant; the stream consumer has neither addition.
- **Shared core.** The shard walk (cutoff per pass, per-shard item and time slices, resume after
  the last entry tried, rotation) is `backend/src/sweep.ts`, taken out of the archiver's sweep,
  whose behaviour is unchanged. Two options serve the to-do sweep only: one cutoff, 15 minutes
  before the run starts, for every pass the run starts; and a retry list.
- **Checkpoint layout.** `SWEEP#process-todo` / `SHARD#Txx` (the pass's cutoff and cursor, the
  retry list, `lastPassCompletedAt`, `lastRunAt`) and `ROTATION`, read strongly.
- **"Revisited by the next" run, not pass.** A to-do that fails with no decision in hand goes on
  its shard's retry list (at most 25 keys) and is tried first, by key, on the shard's next turn,
  so it is retried by the next run even part-way through a pass that spans several runs; a key is
  never worked on twice in one run. A commit whose response was lost also lands here; retrying it
  continues from the decision it finds (section 3). A to-do stopped for an operator is not
  listed; it is met again on the next pass and counted again.
- **Work left unfinished after its decision** (`processTodo` outcome `unfinished`: archiving or
  projection failed, and the decision removed the to-do) is counted and left for the
  decision-archive and projection sweeps, which this sweep cannot stand in for. The stream
  consumer retries it as before.
- **Time.** No to-do starts after 7 minutes. At 10 minutes every AWS request the work makes is
  refused before it is sent (SDK middleware at the `initialize` step), and projection stops at the
  same time through the deadline the re-merge pass uses; stopping between any two requests is safe
  by the compare-and-swap design. Every request is bounded (`connectionTimeout` 3 s,
  `requestTimeout` 10 s that throws, `socketTimeout` 5 s for a stalled body), and each S3 read as a
  whole within 15 s. Checkpoints use a separate client without the hard stop. A request already in
  flight at the hard stop still finishes, so a run normally ends by about 10.6 minutes; one that
  meets requests timing out for minutes can still reach Lambda's limit and save nothing, which the
  next run redoes and the heartbeat alarm counts.
- **Retries cannot starve the walk.** A shard's retries get at most half its items and half its
  time slice, and its index walk then gets at least half a slice after them, so a slow retry that
  keeps failing cannot stop the shard reaching new to-dos.
- **A failed read is not "not deployed".** The quiesce scripts refuse when they cannot read the
  sweep's or the re-merge pass's name (restore treats only a missing stack as absent), and re-read
  each one's concurrency and resource after the wait.
- **Metrics and alarms.** `TodoSweepRuns` (the heartbeat, emitted only when every shard walk and
  the oldest-to-do read finished) and `OldestTodoAgeSeconds` (stuck to-dos included).
  `processing-todo-heartbeat` fires on no run in three 15-minute periods, missing data breaching;
  `processing-todo-age` on a to-do over an hour old. A failed shard walk, the rotation, or the
  oldest read each add one to `Failures`.
- **Quiesce.** `scripts/rebuild.sh` and `scripts/restore.sh` require the sweep's and the re-merge
  pass's reserved concurrency to be 0, then wait until 16 minutes after each one's CloudFormation
  resource last changed, before the concurrency metric check: the metric arrives late, and a
  missing datapoint reads as zero.
- **Live tests.** `make smoke-todo-sweep` stalls the stream (disables the consumer's mapping),
  shows the sweep deciding a report past its cutoff, and shows the late stream record changing
  nothing. The test of a *saturated* stream consumer while the sweep's checkpoint advances (the
  isolation test above) is moved to the release batch (#87); isolation rests on the sweep's own
  function and reserved concurrency, which the infrastructure tests check.

**As built (2026-11-02, #75): the decision-archive and projection sweeps.** Both run the to-do
sweep's shard walk and bookkeeping (`backend/src/processing/sweep-run.ts`, shared by all three:
the run-level cutoff, the retry list of at most 25 keys per shard, the hard stop on the work's
clients, bounded requests, failures outside an item added to `Failures`, the heartbeat only when
every walk and the age read finished). In detail:
- **Decision-archive sweep** (`backend/src/processing/decision-archive-sweep.ts`, function
  `<prefix>-<env>-decisionarchive`): every 5 minutes, over the `D` shards of `byArchivePending`.
  - *Cutoff against arrival.* That index's sort key is the occurrence's `receivedAt`, so the
    5-minute cutoff is measured against arrival, not commit. During a stream backlog the sweep
    may reach a decision the stream is archiving that moment; the race is safe (write-once copy,
    then the conditional housekeeping update, section 10).
  - *The work.* Each decision is read strongly. Absent or already archived is done (the index
    lags archives and TTL expiry, and a restore can copy a retry key into a fresh table). It is
    validated structurally (`validateDecision`) and its `archivePending` must be its identity's
    shard; then `archiveDecision`, the stream's own code, copies it and marks it. The evidence
    digest is not checked: that needs observation reads, which this role deliberately lacks. A
    copy that differs is counted (`ArchiveMismatches`) and left; it is met again every pass.
  - *Age from commit.* `OldestUnarchivedDecisionAgeSeconds` counts from each decision's
    `decidedAt`, so a backlog of old reports decided now does not raise it. Each shard is read
    oldest-arrival first; since a decision is never decided before it arrives, the read stops once
    an entry's arrival age is no larger than the oldest commit age found. A shard needing more
    than 100 item reads, or a read past 4 minutes, is a failed read (no heartbeat, one
    `Failures`), never a smaller age.
  - *Time.* No work starts after 2 minutes; hard stop at 3; Lambda timeout 5. Asynchronous with
    two retries and a **maximum event age of 5 minutes**, not 15: a queued run older than one
    interval is replaced by the next.
  - *Pause.* It keeps running while processing is paused (sections 11 and 13), except in an
    evidence restore: with `rebuild.mode` `restore` (both stages) its reserved concurrency is 0
    and its schedule disabled, because a copy landing part-way through would make the restore's
    readings of the evidence disagree. `scripts/restore.sh` lets it drain first, then waits 6
    minutes after the observations-stage deploy stops it; the switch starts it again.
  - *Role.* Exactly section 11's list; the housekeeping statement is built by the code that
    builds the resolver roles' one.
  - *Alarms.* `processing-decision-archive-heartbeat` (no completed run in three 5-minute
    periods, missing data breaching) and `processing-decision-archive-age` (over 600 seconds).
- **Projection sweep** (`backend/src/processing/projection-sweep.ts`, function
  `<prefix>-<env>-projectionsweep`): every 15 minutes, over the `Q` shards of `byProjectPending`
  (keys only, on every inventory generation), cutoff 15 minutes against `projectPendingAt`.
  - *The work.* The head is read strongly first: no head, or no `projectPendingAt`, is done (the
    index was behind a merge, or a retry key names an asset a fresh generation never had).
    Otherwise `project()` as the stream calls it, with the hard stop as its deadline. Its log
    line carries `project()`'s result.
  - *Missing markers checked first.* `fold` now rereads the head strongly before reporting a
    missing marker: another projector that folded and deleted the markers between `fold`'s head
    read and its marker query advanced the head first, so the fold starts again from it. Only a
    marker still needed and still missing is counted, as `MissingMarkerError`. This applies to
    every caller.
  - *Time and pause.* The to-do sweep's limits (7, 10 and 15 minutes); paused with the pipeline.
    Four projections at once, as the re-merge pass.
  - *Role.* The re-merge pass's grants come from one method (`projectionGrants`), each function
    adding its own index shards and checkpoint (`Q*` of `byProjectPending` and
    `SWEEP#process-project` here); the re-merge role's statements are unchanged.
  - *Alarms.* `processing-projection-heartbeat` (three 15-minute periods) and
    `processing-projection-age` (over an hour).
- **Checkpoints.** `SWEEP#process-archive` and `SWEEP#process-project`, each `SHARD#<shard>` and
  `ROTATION`, read strongly. Section 11's role lists already name them.
- **Drain.** `scripts/rebuild.sh` (repair mode only) starts the runner once the `D` shards are
  empty, waiting up to 30 minutes, and refuses otherwise (step 3 above). `scripts/restore.sh`
  waits for decisions as well as observations in its freeze, then warns and goes on.
- **Live test.** `make smoke-unfinished` denies both resolver roles their decision copies,
  shows each sweep finishing its half of a report left undone, and replays the report's stream
  record to show it changes nothing.

**As built (2026-11-27, #87 part 1): the gate is lifted, and the isolation live test ran.**
- **Gate.** `processing.enabled` may be set in any environment; it still defaults to false. The
  dev-only refusal (maintainer decision, 2026-10-17) waited for the release checks, the three
  sweeps, the change log, the evidence copy and field clearance (#74 to #78), all built.
- **Isolation live test** (the saturated consumer, above). It is `make smoke-saturation`
  (`scripts/smoke-saturation.sh`), run in a temporary `test` deployment, because its load stays
  as evidence that every later rebuild and restore test would replay.
  - *The load.* Ordinary batches of reports keep the backlog about 20 minutes deep, at the
    measured drain rate.
  - *Pass conditions.* While the backlog lasts, in every minute from the first sweep run that
    starts with work past its cutoff until a second such run completes:
    - to-dos are outstanding;
    - the worker's `IteratorAge` is above a minute;
    - its concurrency reaches its reservation at least once.

    The first two sweep runs that start with work past the cutoff must both complete, each with
    a heartbeat and a checkpoint inside the run, and the sweep must commit at least one decision
    for the load inside that interval. Once the backlog drains, sampled reports and assets must be fully
    processed, and the integrity counters must be zero.
  - *Result (2026-11-28).* Passed, in a temporary `test` deployment: worker reserved concurrency
    2, 4 open stream shards, 2,000 synthetic assets.
    - *The load.* 52,000 reports in 46 minutes. The worker and the sweep together drained about
      12 reports a second.
    - *The qualifying interval,* 01:48:25 to 02:06:17 UTC (about 18 minutes):
      - 12,662 to 17,767 to-dos outstanding in every sample;
      - the stream 21 to 32 minutes behind (`IteratorAge`) in every minute;
      - the worker at its reserved concurrency of 2, throttled 98 times.
    - *The sweep runs.* The two qualifying runs, started 01:48:25 and 02:03:25, completed in 4 min
      49 s and 2 min 52 s and decided 1,719 and 1,000 load reports. The next run, during the
      drain, decided 1,357. Each run's checkpoint and heartbeat fell inside it.
    - *After the drain.* 50 sampled reports were each decided with no to-do left, sampled assets
      showed the last round's value, and `Corruption`, `ValidationFailures`, `ArchiveMismatches`
      and `MissingMarkers` were all zero. `Retries` was 6,820: the stream and the sweep racing for the
      same to-dos. `Failures` was 3, each a transaction cancelled for `TransactionConflict` after
      its decision had committed (two writers on the same items at once); each was retried, and
      the drain and samples show every one finished.
    - *Cost.* About $3 at list prices.
    - *Verdict rules.* The run was judged by the pass conditions as first written, then again,
      on the same recorded data, by the corrected ones above (each qualifying run must itself
      start with work past its cutoff, and a run that crashed cannot drop out). Both passed.

### 13. Rebuild

`rebuild` regenerates every projection from evidence (INV-D2) while the tables are intact. It ships
in the same pull request as the pipeline, so no deployment ever holds projections it cannot
rebuild. It is used when projections are wrong, and to deploy a pipeline-incompatible change
(section 7). The observations and control tables are kept as they are. The inventory table is
replaced by a fresh, empty one, selected by the `inventory.tableGeneration` setting. The previous
inventory table is retained, never deleted, until the operator verifies the result. Recovery after
losing tables is the evidence-only restore, ADR-0018.

**Runner and trust.** The rebuild runs as a dedicated Lambda function that exists only while
`rebuild.enabled` is set, driven by `scripts/rebuild.sh`, which invokes it repeatedly until its
checkpoint says done. Each invocation stays within Lambda's 15 minutes. Its role trusts only the
Lambda service, with `aws:SourceArn` set to that function. No application or administrator role
holds `lambda:InvokeFunction` on it or `iam:PassRole` for its role; only the operator's own
deployment credentials can invoke it. Deploying with `rebuild.enabled` false removes the function
and the role. Deployed-policy tests check all of this.

**One run owns a target table (added 2026-12-30).** The caller makes a random token, reads the
target's `TableId`, and saves both in a private receipt before the run exists. Starting a run is
one transaction: it creates the run's record in the control table and an owner item
(`REBUILD#OWNER` / `RUN`) in the target, each only where there is none, both carrying the run, the
token and the table id. Every invocation brings the token and id, reads both items strongly, and
works only if all three agree. The items decide, never the answer to a write, so a lost answer, two
callers with one run ID, two runs into one table, and a table made again under the same name each
end in one owner or a refusal. Each invocation also asks
the table itself for its id (`DescribeTable`), before a claim and whenever it checks the owner, so
a run whose table was made again is refused. The record carries
`version: 2`; a record without it is refused, not migrated. The runner's stack states the same
version (`RebuildProtocol`), the script works only with its own, and a deploy that would replace a
runner by another version's must be told to. The owner item stays in the table after a switch, as metadata no live role can read or
write. In an evidence restore, the observations stage may not touch the target, so it creates the
run unclaimed, and the first invocation of the inventory stage claims it (ADR-0018 section 5).

**Procedure.**
1. **Quiesce.** Set `processing.paused` true, keeping `processing.enabled` true (corrected
   2026-12-31: a rebuild runner is part of the processing stack, so disabling that would remove it),
   and deploy, with the fresh inventory generation and the runner. The pause disables the event
   source mapping and the to-do, projection and re-merge functions' schedules, and sets their
   reserved concurrency to zero. Wait 15 minutes, the Lambda maximum, and confirm every processing
   function's concurrent-executions metric is zero. Ingestion and both archivers keep running.
2. **Cutoff.** Write `REBUILD#<runId>` / `RUN`, with the cutoff time. No decision can commit after
   it, because no worker runs.
3. **Drain.** Wait until the decision-archive function (section 11) has emptied the `D` shards,
   and the observation archiver has emptied every `P` entry received before the cutoff. Every
   decision, and every observation a decision refers to, is then in S3. Observations received
   after the cutoff are not needed, and wait for normal processing after the switch.
4. **Estimate.** The dry-run estimator projects the cost from the counts it reads (section 14).
   Above `rebuild.confirmAboveUsd` (default $100), `scripts/rebuild.sh` stops until the operator
   confirms.
5. Run the phases below.
6. **Prove** (added 2026-12-30). Set the runner's reserved concurrency to zero, wait 16 minutes for
   an invocation that had started to end, check that the runner is still the same and still stopped,
   and only then compare. The proof does not rest on the original: the run's record, the owner item
   and every head must name this run; assets and ledger entries must be as many as the run counted;
   every asset must be listed under its type, and no item may belong to an asset that is not there;
   and the field-index entries must equal those derived from every rebuilt record under the run's own
   frozen rules. Only then is it compared with the original. Neither prints a key: keys hold values.
7. **Switch.** Deploy with the new inventory generation live, the old one retained and the runner
   removed, processing still paused. Once every stack uses the new table, a second deploy sets
   `processing.paused` false.

**Phases.** Each phase is checkpointed in `REBUILD#<runId>` and finishes completely before the
next starts. Every write is idempotent, so a lost response or a resumed run repeats it harmlessly.
1. **Configuration check.** The live control table must be usable with the evidence:
   - the active schema pointer and its revision exist, and the active revision passes the
     section 5 compatibility check against every revision named by an occurrence or decision;
   - the registry pointer exists, is at or after every frozen registry version named by the
     evidence, and every source-history version that a merge or a frozen registry version needs
     exists.

   A failure stops the rebuild and names what is missing.
2. **Enumerate decisions.** List `decisions/auto/` and `decisions/steward/` in S3 completely, and
   validate every object (section 1). Also scan the observations table's decision items with
   `ConsistentRead`; workers are stopped and the drain is done, so the scan sees a stable set.
   Every table decision must equal its S3 copy, canonical byte for canonical byte. A difference, or
   a table decision without an S3 copy, stops the rebuild. No winner is ever chosen. An S3
   decision without a table copy is normal: its hot copy expired.
3. **Current decisions.** For each occurrence, the highest-sequence steward decision, else the
   automated one. Each is checked against its evidence by `evidenceDigest`. A mismatch stops the
   rebuild for an operator decision.
4. **Identity.** For each assigned current decision, write its identity effects:
   - the ledger entry;
   - the claims and lookups (owner, the byte-smallest 8 raw spellings, and `rawOverflow`), as
     set merges;
   - the type listing.

   The original decisions were mutually consistent, so no claim can conflict. Heads, guards and
   generations are written afterwards, from counts. Generations are housekeeping, numbered in
   ledger order.
5. **Reviews, verified only.** Review items live in the control table, which the rebuild never
   rewrites. It checks both directions:
   - **Missing:** for each parked current decision, it reads the deterministic review key
     strongly, and reports any that is missing.
   - **Extra:** it pages every `REVIEW#<yyyy-mm>` partition, strongly, from the month of schema revision 1's `activatedAt` through the cutoff month.
     Ingestion refuses every observation until a schema is active, so no review can be older.
     *Correction, 2026-10-26:* ingestion stamps `receivedAt` before it reads the schema, so a
     request in flight across the first activation can carry the previous month. The walk also
     pages the month before the activation month, last, so a run resumed partway through the
     check after an upgrade still reaches it; nothing can be older than that month. A run that
     had already finished the check reports that month as unchecked (`unchecked-reviews`).
     That bound does not depend on any decision existing. For each open review, it finds
     the occurrence's current decision from the deterministic S3 decision keys (after the drain,
     every decision is in S3) and reports the review if that decision is absent or not parked.
     Such an orphan would otherwise stay available for steward action.
6. **To-dos.** Untouched, because the live table's transactions are atomic. The rebuild verifies
   that no to-do has a decision, and reports any that does.
7. **Views.** Heads are enumerated by paging every `TYPE#<assetType>` partition of the new table
   with strongly consistent base-table queries, for every asset type in the active schema
   revision. Section 5 never removes a type, only retires it, so that list covers every asset.
   The checkpoint holds the type and the last key. For each head, fold its whole ledger directly
   into its views, in chunks, without pending markers. The head is written with
   `foldedGen = assignGen`.
8. **Belief history.** Copy every `CHANGE#` entry of each asset from the previous inventory table,
   and set the head's `mergeGen` to the highest copied generation.
9. **Publish.** Using the same enumeration, merge every asset under the active rules, with a
   rebuild-specific publish. It writes the current record (or the blocked envelope), the
   findings, and exactly one `rebuilt` change entry at the next generation. It sets
   `rebuiltBy = runId` on the head, on the condition that `rebuiltBy` is absent. If a response is
   lost, a reread that finds `rebuiltBy = runId` means it is done.

**Rebuild role**, temporary. Every write grant carries `dynamodb:ReturnValues = NONE`.
- **New inventory table:** `GetItem` and `Query` on `ASSET#*`, `ID#*` and `TYPE#*`; standalone
  `PutItem` and `UpdateItem` on `ASSET#*`, `ID#*` and `TYPE#*`, for the idempotent identity, view
  and history phases; transaction-only `PutItem` and `UpdateItem` on `ASSET#*`, transaction-only
  `PutItem` on `IDX#*` (the field index, added 2026-10-26), and condition checks on `ASSET#*`,
  for the publish; `GetItem` and transaction-only `PutItem` on exactly `REBUILD#OWNER`, for the
  claim (added 2026-12-30); and `DescribeTable`, for the table's id
  (added 2026-12-31; it returns no item).
- **Previous inventory table:** `Query` on `ASSET#*`, read-only, for belief history.
- **Observations table:** `Scan` restricted to `dynamodb:Select = SPECIFIC_ATTRIBUTES` and the
  exact attributes it needs (keys, `instance`, `receivedAt`, and the decision payload). A
  table-wide key scan is unavoidable, because decisions are not enumerable any other way. Also
  `GetItem` on `SRC#*`, `TODO#*`, `DECAUTO#*` and `DECSTEWARD#*`. No writes.
- **S3:** `ListBucket` on the bucket ARN, conditioned on `s3:prefix` of `decisions/`;
  `GetObject` on the object ARNs under `decisions/` and `observations/`. No writes.
- **Control:** `GetItem` and `Query` on `SCHEMA`, `SOURCEREGISTRY`, `SOURCE#*` and `MERGEENGINE`;
  condition checks on `SCHEMA`, `SOURCEREGISTRY` and `MERGEENGINE`; `GetItem` and `Query` on
  `REVIEW#*`; `GetItem` and `PutItem` on `REBUILD#*`. Nothing on `SWEEP#`, and no write to `REVIEW#`.
- **KMS**, where configured.

**Acceptance.** A test runs a repair rebuild of a synthetic deployment into a fresh inventory table
and compares the logical content of **every** projection with the original's:
- source views, and current records or blocked envelopes;
- findings;
- claims and lookups, with owners and raw spellings;
- type listings;
- heads' identity and source sets;
- the set of ledger entries;
- the copied belief history.

Only documented housekeeping (versions, generations, guard counters, timestamps) is excluded. It
also asserts that every occurrence ends with exactly one of a decision or a to-do. It exercises:
- reused keys;
- an orphaned review and a missing review, both reported, including an orphan older than every
  decision and an orphan in a deployment with no decisions;
- archive-only observations whose hot items have expired;
- occurrences that were never decided;
- a blocked asset;
- a retired asset type, and a type listing longer than one query page;
- a lost response during publish;
- a table decision that differs from its S3 copy, which must stop the rebuild.

The evidence-only restore test, which data-model section 9 names as a Phase 2 acceptance check,
belongs to ADR-0018. `make smoke` runs a repair rebuild in dev using only the rebuild role:
1. process the data;
2. rebuild into a fresh table;
3. compare the results.

**As built (PR 1c, 2026-10-18).** The first implementation follows this section with these
differences, each because the piece it depends on does not exist yet or because the code found a
simpler equivalent. Each is to be revisited when its dependency lands.
- **No drain step.** Phase 2 already requires every table decision to equal its S3 copy, which
  is what the drain guarantees. Observations still awaiting archive confirmation keep their hot
  items (expiry is set only on confirmation), so the rebuild reads those from the table.
- **Steward decisions and findings** are not rebuilt, and the role has no grant on `DECSTEWARD#`
  or `MERGEENGINE`: neither exists yet.
- **Belief history (as built 2026-11-03, #76)** is phase `history`, between `views` and
  `publish`, repair mode only. It copies every `CHANGE#<assetId>` item from the live table into the
  target with standalone puts, unchanged, each only where its key is absent (a taken key is read
  back and must hold exactly the same item, else the run stops), resuming a long history from its
  checkpoint, and sets the head's `mergeGen` to the highest copied generation. The publish then writes one `rebuild` entry
  at the next generation (conditioned on the head's `mergeGen`), its diff against the live current
  record: empty when the rebuild reproduced the record, and otherwise what the rebuild corrected.
  The role's grants on the live table are `Query` on `CHANGE#*` and `GetItem` on `ASSET#*`
  projected to a current record's own attributes, both read-only, instead of the `Query` on
  `ASSET#*` planned above; on the target, `PutItem` and reads on `CHANGE#*`, never an update or
  delete. The comparison requires every original entry in the rebuild unchanged, and for each
  asset exactly one `rebuild` entry: every part present, from one run, above all its copied
  history, at the head's `mergeGen`. An evidence restore (ADR-0018) reads no live table: its publish writes one
  `restore` entry per asset, the first of that asset's history; carrying the earlier history from
  a point-in-time recovery is #102.
- **Guards are not written.** An absent guard reads as generation 0, which the worker handles;
  guard counters are housekeeping.
- **Views and heads are one phase.** Each asset's ledger is folded once, and its head written
  with `assignGen = foldedGen` from the count. Assets are enumerated by the asset types the
  identity phase listed, not the active schema's, so an asset can never be missed if a type was
  ever removed (section 5 compatibility is not enforced at activation yet, so phase 1 cannot run
  that check either).
- **Trust.** The role's trust policy conditions on `aws:SourceAccount` and `aws:SourceArn` (the
  rebuild function). `make smoke` showed Lambda creating and invoking the function under it in
  dev (2026-10-18), and `scripts/verify-archiver-iam.sh` checks the deployed trust shape.
- **Manual values.** The rebuild is denied `MANUAL#`, and a switch can delete the previous table.
  Before anything writes manual values or steward state into the inventory table (Phase 3), the
  rebuild must carry them over, or they must live elsewhere.
- **Archive reads** are bounded at 1 MiB before the body is read, so an oversized object stops
  the run instead of exhausting the function's memory. Every occurrence loaded while folding is
  checked against its decision's digest again, since its hot item may expire between phases.
- **Listing** is also granted on `observations/`, so a read of a missing occurrence archive
  answers `404` rather than `403`, as ADR-0011 verified for the archiver.
- **Quiesce** is `processing.paused`, a deployed state, rather than `processing.enabled` false:
  CDK does not delete a stack that drops out of the app, so "not enabled" would not stop a
  running worker.
- This section's "ships in the same pull request as the pipeline" is superseded by the thin-slice
  plan (2026-10-17): the pipeline shipped as 1a and 1b, with processing allowed only in `dev`
  until this rebuild, the to-do sweep and the change log exist.

### 14. Cost

> **Corrected by ADR-0019 (2026-10-24).** This section's example reports every asset **hourly**,
> which is not the planning basis: Muster plans for daily reporting, the requirements' default.
> ADR-0019 section 2 has the per-observation model as the code runs today (about 89 write units,
> not 104: `byFreshness`, `byProjectPending` and findings writes are not built yet; `byHead` is,
> since 2026-10-27, at about one write unit per merge),
> measured dev figures, and monthly costs at daily and hourly reporting. The arithmetic below is
> kept as the record of what was priced when this ADR was accepted.

Prices are us-east-1 on-demand list prices, as used in ADR-0011:
- DynamoDB: $0.625 per million write units, $0.125 per million read units, $0.25 per GB-month
  stored, and about $0.20 per GB-month for point-in-time recovery. A transactional write costs
  two write units per KB. A transactional condition check is counted here as two read units,
  because AWS describes a prepare and a commit for every item; dev measurement confirms it. Each
  GSI copy is a separate ordinary write, and a changed index key costs a delete plus a put.
- S3: $5 per million PUTs, $0.40 per million GETs, $0.023 per GB-month.
- Lambda on arm64: $0.0000133 per GB-second, $0.20 per million requests.
- CloudWatch: $0.30 per custom metric series a month, $0.10 per alarm a month.

**Request processing, typical observation.** A 5 KB observation from one source, with one strong
and two weak identifiers, matching an existing asset whose current record is 5 KB. The current
record is in both full-copy indexes, `byFreshness` and `byCuration`, and both index keys change on
every merge.

| Step | Write units | Read units |
|---|---|---|
| Ingest: observation (10) and to-do (2), transactional; `bySourceTime` insert (5); two archive-index inserts (2); the archiver's confirming update (5), its `bySourceTime` update (5) and index removal (1) | 30 | — |
| Resolution reads: claim, two guards, two holder probes, head | — | 6 |
| Decision: to-do delete and index removal (3); decision and index insert (5); head and `byProjectPending` insert (3); ledger (2); pending marker (2); three condition checks | 15 | 6 |
| Fold: head, markers, three view items and the observation, read strongly; view write with the head (16); `foldedGen` advance (2); marker clean-up (2, plus one check) | 20 | 10 |
| Merge: head, views, current record, schema, registry, source history and engine, read strongly; head with its two index updates (4); current record (10); `byFreshness` delete and put (10); `byCuration` delete and put (10); findings (2); three checks | 36 | 17 |
| Decision archive confirmation and index removal | 3 | — |
| **Total** | **About 104** | **About 39** |

That is about $65 per million observations in writes and $5 in reads. Three S3 PUTs (raw,
observation and decision) add $15 per million. Lambda adds about $2 per million, assuming 512 MB
functions, stream batches of 10, and 150 ms of compute per observation across all steps.
**Request processing totals about $90 per million observations.** About $35 of that is ingestion
and archiving that exist today. Storage, monitoring and rebuilds follow separately.

**Worst case.** About 8,400 write units per observation, roughly **$5.20 per thousand
observations**:
- a 300 KB observation and its index copies;
- a 54-action decision;
- a full view (about 690 KB across its three items);
- a 380 KB current record in both full-copy indexes;
- three 350 KB change-log parts;
- a 350 KB findings item.

Canceled transactions consume capacity too, so contention adds cost in proportion to how often
workers collide on one asset.

**Example.** 10,000 assets reported hourly by three snapshot sources is about 22 million
observations a month.

| Item | Monthly cost | Source |
|---|---|---|
| Request processing | About $2,000 | This record. Most of it is rewriting the current record and its two index copies for `lastObservedAt`; moving freshness to the head is a measured follow-up |
| Hot observations and their `bySourceTime` copy, at the 400-day window | About $715 at steady state (about 2.9 TB) | ADR-0011, existing |
| Point-in-time recovery on the observations base table (PITR covers base tables, not indexes) | About $290 at steady state (about 1.45 TB) | Existing |
| Decisions, until they expire with the hot window | About $110 at steady state (about 430 GB), plus about $86 of point-in-time recovery | This record |
| Ledger entries, which do not expire in this version | Grows about $5 a month, every month, including point-in-time recovery | This record |
| Belief history | Small; entries are written only when content changes | This record |
| S3 decision copies | Grows about $0.50 a month, every month | This record |

**A cost the maintainer must see: backing up small evidence objects.** Data-model section 9
requires a daily AWS Backup plan for the evidence bucket. It is not built yet. AWS Backup bills
each S3 object under 128 KiB as 128 KiB. This record adds one roughly 1 KB decision object per
observation, and observations are already small objects. In the example, each retained month of
decision objects alone would bill as about 2.7 TiB of backup storage, about $140 a month, and
observation objects as much again. This record does not choose the backup method. The batch
that builds the evidence backup must account for small-object billing, for example by bundling
objects or by using replication instead of AWS Backup. It needs the maintainer's decision then.
*Settled by ADR-0020 (2026-11-23): S3 replication to a second bucket, about $3 a month at 2,000
assets and $12 at 10,000, daily.*

**Fixed cost.**
- The re-merge pass reads the `byHead` index hourly: about 6,000 read units per 100,000 assets
  per pass, or about $0.55 a month.
- A full re-merge after a rules or registry change costs about 30 write units per asset, about
  $2 per 100,000 assets.
- The three sweeps read only their backlogs.
- Monitoring: 19 metric series and 13 alarms, about $7 a month.
- Five processing functions instead of one add no request cost; idle functions are free.

**Repair rebuild**, an occasional operation: about $3.50 per million decisions replayed (mainly
non-transactional identity and ledger writes, and S3 GETs), plus about 60 write units per asset
for views and merge, plus the observations-table key scan. For the example, a year of history
(about 260 million decisions) costs about $900 to rebuild. The old and new inventory tables
coexist until the operator verifies the result, so inventory storage is briefly doubled. A dry-run
estimator runs before every rebuild, and above `rebuild.confirmAboveUsd` the operator must confirm
(section 13). The evidence-only restore costs considerably more, because it recreates hot
observation items and may read evidence from colder S3 storage classes; ADR-0018 estimates it.

The implementing work measures consumed capacity in dev and reports it against these figures.

## Alternatives considered

- **An upgrade path for existing deployments.** Archives written before this change lack the
  occurrence identity, and old ingest code can race the conversion. The only deployment holds
  synthetic data. Rejected for a fresh deployment, on 2026-10-12.
- **Resolve under the active schema.** Today's correlation rules would apply to a backlog. But the
  decision would need to condition on the active pointer, and resolution would no longer follow
  the frozen interpretation every other step uses. Rejected. A correction to correlation rules is
  applied by steward review, or by a future audited re-resolution migration.
- **Assignment first in S3 as the linearization point.** A decision committed in S3 can fail to
  obtain its claims in DynamoDB, which strands evidence that the projection cannot honor.
  Rejected.
- **Hold identity and projections until both S3 copies are confirmed.** That gives a zero recovery
  point for evidence-only restores. But it adds a pending-then-activate stage to every step and
  slows processing. Rejected, for the objective in section 10.
- **A per-asset lock or lease.** It is simpler to reason about. But it outlives a crashed holder
  until timeout, and it does not serialize resolution across assets. Rejected.
- **Forbid weak-only automatic matches.** It needs no guards, but every hostname-only system would
  wait for a person. Rejected; guards make it safe.
- **Replay a source's ledger on a late arrival.** The work grows without bound with the source's
  history. Rejected for last-writer-wins registers, which give the same result.
- **Evict fields from oversized views.** It made view content depend on schema history, and raced
  schema activation. Rejected; retirement keeps every view within a measured bound.
- **A maintained hash of merge-relevant registry settings.** It avoids re-merging on
  collector-only changes, but needs a fenced read-modify-write in the admin API. Rejected for
  re-merging on every registry change, which is rare and cheap.
- **Automatic schema migration.** It complicates identity, evidence replay and recovery before
  the basic rebuild path exists. Rejected for refusal plus retirement (section 5).
- **A streaming merge over unlimited sources.** It needs a checkpointed accumulator. Rejected for
  a limit of 20 sources per asset.
- **A deterministic change log rewritten by late arrivals.** Rewriting "what we believed" destroys
  the answer the log exists for. Rejected.
- **Field indexes now.** They make every merge transaction larger before anything reads them.
  Deferred to the read API.
- **An S3 on-failure destination and dead-letter redrive.** Superseded by to-dos. Recovery no
  longer depends on keeping copies of failed stream payloads, which would be confidential
  observation content.
- **Enumerate assets through type listings, for the re-merge pass.** It needs the type names, and
  `byHead` also projects each head's merge state. Rejected for the re-merge pass, which uses
  `byHead`. The repair rebuild does page type listings, because it needs a strongly consistent,
  complete list, and it takes the type names from the active schema.
- **Design the evidence-only restore in this record.** Six review rounds kept finding new problems
  in it while the core pipeline held. Deferred to ADR-0018 by the maintainer on 2026-10-12, with
  this record writing every input it needs.
- **One combined sweep.** A backlog in one work class could starve the others. Rejected for three
  schedules.

## Consequences

**Product decisions confirmed by the maintainer** (2026-10-12 and 2026-10-13), each as written
above:
- weak-only correlation rules may match automatically (section 4);
- the change log is belief history, appended to and never rewritten (section 8);
- a higher source-priority number wins (section 9);
- for `authoritative_only`, a source is authoritative for a field if either the schema names it
  on the field or its registration names the field (section 9);
- an observation carries at most 24 identifiers (section 4).

**Data-model amendments,** made in the implementing work:
- assignments become automated and steward decisions under separate prefixes, keyed by
  occurrence and pinned to their evidence by digest;
- references and provenance carry `instance` and `receivedAt`;
- new items: to-do, head, ledger, pending marker, guard, three-item source views, findings in the
  inventory table, and the merge engine version;
- new indexes: `byHead` and `byProjectPending`;
- the observations table's `byAsset` index is removed, because decisions keep `assetId` inside
  their payload. A5 (an asset's observation history) uses the inventory ledger. A8 (which asset an
  observation belongs to) reads the occurrence's exact decision keys, steward first, then
  automated, while they are hot, and the deterministic S3 decision keys after they expire;
- section 6.4: an oversized merge publishes a blocked envelope instead of keeping the previous
  record;
- correlation rules below the confidence threshold are refused, not review-only;
- claims and lookups carry raw spellings;
- manual overrides move to `MANUAL#<assetId>`;
- section 1's evidence-ordering sentence and the minimum recovery set state the recovery-point
  objective;
- section 9's evidence-only restore path and its Phase 2 test are delivered by ADR-0018; this
  record's rebuild is the repair path;
- schema evolution is refusal plus retirement;
- a limit of 20 sources per asset;
- deferred: IDENT items, field indexes, `IDXSTAT` and the identifiers summary;
- the change log is reclassified as belief history;
- the retention table's assignment row becomes decisions.

**ADR-0011 amendments:** the version-2 occurrence archive object and key; `hotUntil`, frozen at
ingestion, which the archiver uses as `ttl`; the observation sweep's timing when processing is
enabled; the archiver's index query narrowed to `P` shards.

**Behavior changes:**
- this change requires a fresh deployment;
- ingestion writes the observation and its to-do in one transaction, freezes `hotUntil`, writes
  the version-2 archive, and rejects more than 24 identifiers per observation;
- a change to the observation hot window applies only to observations received afterwards;
- schema activation refuses incompatible changes, and gains retirement;
- every registry change triggers a re-merge;
- evidence-only restores (ADR-0018) have a recovery-point objective of about 15 minutes, and
  every recovery from lost tables is an evidence restore into fresh tables, never a table-backup
  restore;
- a change to resolution or fold results deploys only through a quiesced rebuild.

**Security.**
- Each new processing function has its own role. The two resolver roles write the inventory table
  and automated decision and review items; the two projection roles write only heads, views,
  current records, findings, the change log and pending-marker deletions; the decision-archive and
  engine-activation roles hold one narrow job each. Every grant is exact and, for writes,
  transaction-fenced where the table says so.
- The ingest and archiver roles are **narrowed**, and the admin role gains explicit denies.
- No role here can write steward evidence.
- INV-D1 is unchanged.

**Delivery.** One approved batch and one pull request: sections 1 to 14, including the repair
rebuild and its test. Within the pull request the work lands in stages, each reviewed by Codex.
ADR-0018, the evidence-only restore, follows as its own record and pull request, before Phase 2
is declared complete and before any real data is loaded.

**Out of scope:**
- the evidence-only restore (ADR-0018);
- the read API and masking (ADR-0012, ADR-0015);
- steward decisions, manual overrides, merge and split (Phase 3);
- clean-break schema migration and re-resolution;
- identifier lifecycle and identifier-type retirement;
- duplicate detection;
- freshness and source health;
- further narrowing of the admin role.

**Verification**, in the implementing work.
- Unit tests of resolution, fold and merge, including the permutation property test and all four
  merge strategies.
- Unit tests of schema compatibility: every incompatible change refused, every compatible change
  accepted, and concurrent activations.
- A test that builds each maximum view item and measures it.
- Store tests of every transaction shape and cancellation path.
- Live dev tests of what a fake cannot model:
  - **Duplicate delivery and lost responses:** concurrent deliveries of one occurrence; a lost
    transaction response.
  - **Occurrences:** a reused key after expiry; an expired, archive-only occurrence; a tampered
    or oversized S3 object.
  - **Resolution races:** new-asset races with and without strong identifiers; a weak race on a
    non-winning rule; a holder added between guard read and commit; candidate overflow; a partial
    multi-claim conflict; the 21st source.
  - **Projection:** one asset from two stream shards; a late arrival against a long history;
    pending results over 1 MB; generation 10 after 9; concurrent merges at the same
    `viewsVersion`; a full-size view.
  - **Re-merge:** a target change during a pass; a transient per-asset failure; a retired asset
    type; old code running after engine activation.
  - **Recovery:** decision-archive crash recovery through the real index; a missing pending
    marker; an orphaned review; a repair rebuild that finds a table decision differing from its
    S3 copy; a retention change between ingestion and archiving, which must keep the frozen
    `hotUntil`.
  - **Isolation and activation:** a sustained stream backlog while the to-do sweep still
    advances; duplicate, consecutive, rolled-back and stale engine activations.
  - **Boundaries:** S3 `409` and `412` (matching and differing); the exact action and item-size
    limits.
- The live IAM script, as a gate.
- `make smoke`, extended:
  - two sources reporting one asset;
  - precedence, `freshest`, and provenance;
  - retraction;
  - a late arrival compared with an in-order baseline;
  - a parked observation;
  - a replayed worker invocation;
  - process, rebuild into a fresh table under the rebuild role, and compare.
