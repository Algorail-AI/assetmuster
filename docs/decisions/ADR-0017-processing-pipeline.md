# ADR-0017: The processing pipeline: resolution, source views, merge, recovery, and rebuild

**Status:** Proposed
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
- **Strongly consistent reads.** The control store's existing helpers read with eventual
  consistency. This pipeline must not reuse them where correctness depends on the latest
  committed state.

## Decision

### 0. Conventions

- **Fresh deployments only.** This change does not upgrade a deployment created before it. Such
  a deployment is destroyed and redeployed (decided by the maintainer on 2026-10-12; the only
  existing deployment holds synthetic data). The worker refuses, with an alarm, a hot observation
  that lacks `instance`, and an archive-only occurrence whose S3 object is not version 2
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
- the body is `{format: 2, instance, receivedAt, observation}`.

The archiver compares that object with the hot item. An archive-only occurrence therefore keeps
its full identity after the hot item expires.

An occurrence's content is read from the observation item when that item's `instance` matches.
Otherwise it is read from its S3 object. A reused key never stands in for an older occurrence.

**One validator, at every boundary.** The same bounded stored-observation validator checks
evidence from DynamoDB and from S3. For S3 it first refuses any object larger than 320 KB,
before reading the body. It then checks:
- the shape;
- that `sourceId`, `observationId`, `instance` and `receivedAt` match the occurrence;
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
- the presence of `evidenceDigest`.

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
    `resolverVersion`. The resolver version is a record of which code decided, never fenced or
    compared with the merge engine; the validator accepts every known `decisionFormat`.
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
    `attribute_not_exists(pk)`, or an existing review for this exact occurrence that is still
    `open` with no steward action recorded. A review left behind by a decision lost in a restore
    is therefore reused. A review that a steward has already acted on fails the condition every
    time; after the retries, the occurrence is alarmed and quarantined for an operator, never
    retried forever.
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
| Absent | Present | Not committed | Re-resolve from fresh reads, up to 5 times; then leave it for the sweep |
| Present | Present | Corruption | Alarm; delete the to-do in a transaction that checks the decision exists |
| Absent | Absent | Corruption | Alarm |

**Contention is never classified as ambiguity.**

### 4. Resolution rules

Resolution uses the correlation rules, identifier types and asset types of the observation's
**frozen** `schemaRevision`. They are read strongly from `SCHEMA` / `V#<revision>` and are
immutable, so a worker may cache them by revision. Identifiers are the stored normalized values;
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
40, `receivedAt` 24, `seq` 4, `schemaRevision` a number, and `schemaVersion` 64. That last limit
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
       `blocked: true` and the sizes, with no attributes. The previous record is not kept as the
       current record, so the projection stays a deterministic function of the evidence and a
       rebuild produces the same envelope;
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

Field-index items, `IDXSTAT` statistics and the query planner are **not** part of this pipeline
yet. They arrive with the read API and are filled in by a re-merge pass: adding them is a merge
merge engine version change. The identifiers summary in the current record is likewise deferred.
Identifier queries use claims and lookups.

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

**The merge engine version is activated, not assumed.** It covers the merge only. Deploying new
worker code is followed by a deployment step that writes the new version to `MERGEENGINE` /
`ACTIVE`.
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

### 8. The change log is belief history

Each published merge whose logical content differs from the current record it read appends a
change-log entry. The entry holds the field-level diffs, the selecting occurrence and rule, and
the merge generation. Its keys derive from the committed merge generation, so two merges can
never write the same entry.

A diff larger than one item is split into at most three parts. Beyond that, the entry records the
changed field names only, with a `truncated` flag.

The change log records **what Muster believed, and when**. That includes beliefs a later late
arrival corrected, which is exactly what "why did we believe X in January" asks. It is not a
deterministic projection. A rebuild copies it when the old table is readable (section 13). It is
retained indefinitely and covered by backups. An evidence-only restore loses it, and the restore
runbook says so.

Determinism is asserted on the **logical content** of views and current records: registers
(values, tombstones and origins), attributes, provenance and quality. Housekeeping is excluded:
versions, generations, `updatedAt`, and the pending attributes. A property test checks that random
permutations of the same observations, folded and merged under fixed rules, produce identical
logical content.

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
- Then it removes `archivePending`, and sets `archivedAt` and `ttl` (the observation hot window
  after `archivedAt`), by an update that IAM limits to those attributes. The condition is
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
  such state, **every recovery is an evidence restore**: `rebuild` in restore mode (section 13)
  builds fresh observations and inventory tables from the S3 evidence alone. A restored inventory
  table is used only as a read-only source of belief history. A restored control table is used
  for configuration, after a referential check (section 13).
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

**Worker: observations table**

| Grant | Actions and prefixes |
|---|---|
| Reads | `GetItem` on `SRC#*`, `TODO#*` and `DECAUTO#*`; `Query` on `index/byArchivePending` for partitions `T*` and `D*` only |
| Transaction only | `PutItem` on `DECAUTO#*`; `DeleteItem` on `TODO#*` |
| Condition checks | `ConditionCheckItem` on `DECAUTO#*` |
| Standalone | `UpdateItem` on `DECAUTO#*`, limited by `dynamodb:Attributes` to `pk`, `sk`, `archivePending`, `archivedAt` and `ttl`, with `ReturnValues` `NONE` |

There is no update or delete on `SRC#*`, so INV-D1 is unchanged. `TransactGetItems` is authorized
as its `GetItem`s.

**Worker: inventory table**

| Grant | Actions and prefixes |
|---|---|
| Reads | `GetItem` and `Query` on `ASSET#*`, `ID#*` and `PENDING#*`; `Query` on `index/byHead` and `index/byProjectPending` |
| Transaction only | `PutItem` and `UpdateItem` on `ASSET#*` and `ID#*`; `PutItem` on `TYPE#*`; `PutItem` and `DeleteItem` on `PENDING#*` |
| Condition checks | `ConditionCheckItem` on `ASSET#*` and `ID#*` |
| Standalone | None |

A pending-marker delete always travels with a check of `head.foldedGen >= :gen`, so no marker
above `foldedGen` can disappear.

**Worker: control table**

| Grant | Actions and prefixes |
|---|---|
| Strong reads | `GetItem` on `SCHEMA`, `SOURCEREGISTRY` and `MERGEENGINE`; `GetItem` and `Query` on `SOURCE#*` |
| Transaction only | `PutItem` on `REVIEW#*` |
| Condition checks | `ConditionCheckItem` on `SCHEMA`, `SOURCEREGISTRY` and `MERGEENGINE` |
| Standalone | `GetItem` and `PutItem` on `SWEEP#process-*` |

**Worker: S3 and KMS**
- `PutObject` on `decisions/auto/*`, only with `s3:if-none-match: *`.
- `GetObject` on `decisions/auto/*` and `observations/*`, granted on object ARNs only. No
  `ListBucket`: every normal operation
  knows its exact key, so a denied read is treated as missing-or-denied and retried.
- The four named KMS actions on the customer-managed key, when one is configured.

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
  `pk`, `sk`, `version` and `activatedAt`, with `ReturnValues` `NONE`, plus KMS where configured.
- The version it writes is the worker code's asset hash, baked into the activation function's
  environment by the same deploy. It ignores any version in the invoking event, so old code
  cannot be reactivated by invocation.
- Its resource policy allows invocation only by the CloudFormation service for this stack
  (`aws:SourceAccount` and `aws:SourceArn`). No application or administrator role holds
  `lambda:InvokeFunction` on it, or `iam:PassRole` for its role.

The live test proves a direct invocation fails, and that the role is denied every other key.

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
- every standalone write to `ASSET#`, `ID#`, `TYPE#`, `PENDING#` and `REVIEW#` is denied;
- a standalone `PutItem` or `DeleteItem` on `DECAUTO#` is denied, and so is an update touching
  any attribute beyond the housekeeping ones or asking for return values; the exact housekeeping
  update succeeds;
- a transactional action requesting `ALL_OLD` on a failed condition is denied;
- a standalone delete of a to-do is denied;
- every update or delete of `SRC#` is denied;
- writes to `DECSTEWARD#`, `MANUAL#` and `decisions/steward/` are denied;
- index queries outside each role's shard letters are denied, for the worker and the archiver,
  against real GSI partition values;
- the worker cannot list the bucket;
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

| Sweep | Every | Cutoff | Covers |
|---|---|---|---|
| To-do | 15 minutes | 15 minutes before start | `T` shards of `byArchivePending` |
| Decision archive (its own function) | 5 minutes | 5 minutes before start | `D` shards of `byArchivePending` |
| Projection | 15 minutes | 15 minutes before start | `Q` shards of the new sparse index `byProjectPending` (`projectPendingShard`, `projectPendingAt`) |

Because the classes never share a run, a backlog in one cannot starve another.

`projectPendingAt` is set with `if_not_exists`, so continuous traffic cannot keep an old dirty
asset looking young. It is removed only by a merge transaction that commits for the exact
generation it read. Overlapping runs are safe, because every step is conditional.

**Re-merge pass**, as in section 7.

**Metrics** (EMF, namespace `Muster/Processing`, no dimensions beyond the metric name), 15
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
- re-merge pass completion.

**Alarms** (9):
- oldest to-do age;
- oldest unarchived decision age, at 10 minutes;
- oldest unarchived observation age, at 10 minutes, on ADR-0011's existing metric;
- oldest pending-projection age;
- archive mismatches;
- validation failures;
- missing pending markers and corruption cases;
- failures;
- re-merge incomplete for more than 24 hours.

**Gate.** Processing is deployed only when `processing.enabled` is true. It defaults to false.
Enabling it sets the observation sweep's timing (section 10).

### 13. Rebuild

`rebuild` regenerates every projection from evidence (INV-D2). It ships in the same pull request
as the pipeline, so no deployment ever holds projections it cannot rebuild. Its only evidence
input is S3. It has two modes:

| Mode | When | Ingestion | Observations table | Inventory table |
|---|---|---|---|---|
| **Repair** | The tables are intact, but projections are wrong, or a pipeline-incompatible change is deploying (section 7) | Continues | Kept as is | A fresh, empty table |
| **Restore** | Any recovery from loss or a backup (section 10) | Paused until hot observations are rehydrated | A fresh, empty table | A fresh, empty table |

Fresh tables are selected by `observations.tableGeneration` and `inventory.tableGeneration`
settings. Previous tables are retained, never deleted, until the operator verifies the result.

**Runner and trust.** The rebuild runs as a dedicated Lambda function that exists only while
`rebuild.enabled` is set, driven by `scripts/rebuild.sh`, which invokes it repeatedly until its
checkpoint says done. Each invocation stays within Lambda's 15 minutes. Its role trusts only the
Lambda service, with `aws:SourceArn` set to that function. No application or administrator role
holds `lambda:InvokeFunction` on it or `iam:PassRole` for its role; only the operator's own
deployment credentials can invoke it. Deploying with `rebuild.enabled` false removes the function
and the role. Deployed-policy tests check all of this.

**Repair mode.**
1. **Quiesce.** Set `processing.enabled` false and deploy. That removes the event source mapping,
   the to-do and projection sweeps and the re-merge pass, and sets the worker's reserved
   concurrency to zero. Wait 15 minutes, the Lambda maximum, and confirm the worker's
   concurrent-executions metric is zero.
2. **Cutoff.** Write `REBUILD#<runId>` / `RUN`, with the mode and the cutoff time. No decision can
   commit after it.
3. **Drain.** Wait until the decision-archive function (section 11) has emptied the `D` shards,
   and the observation archiver has emptied every `P` entry received before the cutoff. Every
   decision, and every observation a decision refers to, is then in S3. Observations received
   after the cutoff are not needed, and wait for normal processing after the switch.
4. Run the phases below.
5. **Switch.** Deploy with the new inventory generation and `processing.enabled` true.

**Restore mode.**
1. **Quiesce workers**, as in repair mode.
2. **Pause ingestion.** Set `ingestion.paused` true and deploy. The ingest API answers `503` with
   `Retry-After`, and the ingest function's reserved concurrency is zero. Wait out the ingest
   function's timeout. No writer now touches S3 evidence.
3. **Fresh tables.** Deploy with new observations and inventory generations, still paused.
4. **Cutoff**, as in repair mode.
5. **Configuration check** and **enumeration** (phases 1 to 3 below).
6. **Rehydrate hot observations.** For every S3 occurrence still inside the hot window, put its
   observation item into the fresh table: the original `instance` and `receivedAt`, its index
   attributes, `archivedAt` (the S3 copy is the source, so it is confirmed), and `ttl` computed
   from the original `receivedAt` as ADR-0011 does. An undecided occurrence gets its to-do in the
   same transaction. Each write is conditioned on `attribute_not_exists(pk)`. Two occurrences of
   one key inside the hot window cannot arise normally; if found, the rebuild stops and reports
   them. An undecided occurrence outside the hot window gets a to-do alone.
7. **Resume ingestion.** Set `ingestion.paused` false and deploy. Duplicate detection works again,
   because the hot keys are back. New observations and to-dos land in the fresh table, and wait.
8. Run the remaining phases below.
9. **Switch.** Deploy with `processing.enabled` true.

During a restore, Muster cannot accept observations until step 7. Collectors retry, as they do for
any `503`.

**Phases.** Each phase is checkpointed in `REBUILD#<runId>` and finishes completely before the
next starts. Every write is idempotent, so a lost response or a resumed run repeats it harmlessly.
1. **Configuration check.** The restored or live control table must be usable with the evidence:
   - the active schema pointer and its revision exist, and the active revision passes the
     section 5 compatibility check against every revision named by an occurrence or decision;
   - the registry pointer exists, is at or after every frozen registry version named by the
     evidence, and every source-history version that a merge or a frozen registry version needs
     exists.

   A failure stops the rebuild, with the instruction to recover the control table at a later,
   consistent point.
2. **Enumerate decisions.** List `decisions/auto/` and `decisions/steward/` in S3 completely, and
   validate every object (section 1). In repair mode, also scan the observations table's decision
   items with `ConsistentRead`; workers are stopped, so the scan sees a stable table. Every table
   decision must equal its S3 copy, canonical byte for canonical byte. A difference, or a table
   decision without an S3 copy, stops the rebuild. No winner is ever chosen.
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
5. **Reviews.** Parked current decisions recreate review items, under the same condition as the
   decision transaction (section 3). Existing review items, and any steward state on them, are left
   untouched. A review whose decision was lost in a restore is reused if its occurrence is decided
   again and parks; if a steward had acted on it, the occurrence is quarantined (section 3).
6. **To-dos in repair mode.** Untouched, because the live table's transactions are atomic. The
   rebuild verifies that no to-do has a decision, and reports any that does.
7. **Views.** For every head, fold its whole ledger directly into its views, in chunks, without
   pending markers. The head is written with `foldedGen = assignGen`.
8. **Belief history.** When a previous inventory table is readable, copy every `CHANGE#` entry of
   each asset, and set the head's `mergeGen` to the highest copied generation.
9. **Publish.** Merge every asset under the active rules, with a rebuild-specific publish. It
   writes the current record (or the blocked envelope), the findings, and exactly one `rebuilt`
   change entry at the next generation. It sets `rebuiltBy = runId` on the head, on the condition
   that `rebuiltBy` is absent. If a response is lost, a reread that finds `rebuiltBy = runId`
   means it is done. After an evidence-only restore, the `rebuilt` entry is the asset's only
   history.

**Rebuild role**, temporary. Every write grant carries `dynamodb:ReturnValues = NONE`.
- **New inventory table:** `GetItem` and `Query` on `ASSET#*` and `ID#*`; standalone `PutItem`
  and `UpdateItem` on `ASSET#*`, `ID#*` and `TYPE#*`, for the idempotent identity, view and
  history phases; transaction-only `PutItem` and `UpdateItem` on `ASSET#*`, and condition checks
  on `ASSET#*`, for the publish.
- **Previous inventory table:** `Query` on `ASSET#*`, read-only, for belief history.
- **Observations table, repair mode:** `Scan` restricted to `dynamodb:Select =
  SPECIFIC_ATTRIBUTES` and the exact attributes it needs (keys, `instance`, `receivedAt`, and the
  decision payload). A table-wide key scan is unavoidable, because decisions are not enumerable
  any other way. Also `GetItem` on `TODO#*`, `DECAUTO#*` and `DECSTEWARD#*`.
- **Observations table, restore mode:** transaction-only `PutItem` on the fresh table's `SRC#*`
  and `TODO#*`.
- **S3:** `ListBucket` on the bucket ARN, conditioned on `s3:prefix` of `decisions/` or
  `observations/`; `GetObject` on the object ARNs under those prefixes. No writes.
- **Control:** `GetItem` and `Query` on `SCHEMA`, `SOURCEREGISTRY`, `SOURCE#*` and `MERGEENGINE`;
  condition checks on `SCHEMA`, `SOURCEREGISTRY` and `MERGEENGINE`; `GetItem` and `PutItem` on
  `REBUILD#*`; transaction-only `PutItem` on `REVIEW#*`. Nothing on `SWEEP#`.
- **KMS**, where configured.

**Acceptance.** A test restores a synthetic deployment from evidence alone and compares the
logical content of **every** projection with the original's:
- source views, and current records or blocked envelopes;
- findings;
- claims and lookups, with owners and raw spellings;
- type listings;
- heads' identity and source sets;
- the set of ledger entries;
- the rehydrated hot observation items.

Only documented housekeeping (versions, generations, guard counters, timestamps) is excluded. It
also asserts that every occurrence ends with exactly one of a decision or a to-do. It exercises:
- reused keys;
- archive-only observations;
- decisions archived just before the loss;
- occurrences that were never decided;
- a blocked asset;
- a review left behind by a lost decision;
- a resubmitted observation after the restore, which must be refused as a duplicate.

That is the Phase 2 acceptance check in data-model section 9. `make smoke` runs a repair-mode
rebuild in dev using only the rebuild role:
1. process the data;
2. rebuild into a fresh table;
3. compare the results.

### 14. Cost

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

**Fixed cost.**
- The re-merge pass reads the `byHead` index hourly: about 6,000 read units per 100,000 assets
  per pass, or about $0.55 a month.
- A full re-merge after a rules or registry change costs about 30 write units per asset, about
  $2 per 100,000 assets.
- The three sweeps read only their backlogs.
- Monitoring: 15 metric series and 9 alarms, about $5.40 a month.

**Rebuild**, an occasional operation: about $3.50 per million decisions replayed (mainly
non-transactional identity and ledger writes, and S3 GETs), plus about 60 write units per asset
for views and merge. For the example, a year of history (about 260 million decisions) costs
about $900 to rebuild. The implementing work runs a dry-run estimator before any rebuild.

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
- **Enumerate assets through type listings.** Querying a listing needs its type name. Rejected for
  the `byHead` index.
- **One combined sweep.** A backlog in one work class could starve the others. Rejected for three
  schedules.

## Consequences

**Data-model amendments,** made in the implementing work:
- assignments become automated and steward decisions under separate prefixes, keyed by
  occurrence and pinned to their evidence by digest;
- references and provenance carry `instance` and `receivedAt`;
- new items: to-do, head, ledger, pending marker, guard, three-item source views, findings in the
  inventory table, and the merge engine version;
- new indexes: `byHead` and `byProjectPending`;
- the observations table's `byAsset` index is removed, because decisions keep `assetId` inside
  their payload. The inventory ledger is the asset-history access path, and A5 and A8 are amended
  to use it;
- correlation rules below the confidence threshold are refused, not review-only;
- claims and lookups carry raw spellings;
- manual overrides move to `MANUAL#<assetId>`;
- section 1's evidence-ordering sentence and the minimum recovery set state the recovery-point
  objective;
- schema evolution is refusal plus retirement;
- a limit of 20 sources per asset;
- deferred: IDENT items, field indexes, `IDXSTAT` and the identifiers summary;
- the change log is reclassified as belief history;
- the retention table's assignment row becomes decisions.

**ADR-0011 amendments:** the version-2 occurrence archive object and key; the observation sweep's
timing when processing is enabled; the archiver's index query narrowed to `P` shards.

**Behavior changes:**
- this change requires a fresh deployment;
- ingestion writes the observation and its to-do in one transaction, writes the version-2
  archive, and rejects more than 24 identifiers per observation;
- schema activation refuses incompatible changes, and gains retirement;
- every registry change triggers a re-merge;
- an `ingestion.paused` setting makes the ingest API answer `503` with `Retry-After`, used only
  during a restore-mode rebuild;
- evidence-only restores have a recovery-point objective of about 15 minutes, and every recovery
  is an evidence restore into fresh tables, never a table-backup restore;
- a change to resolution or fold results deploys only through a quiesced rebuild.

**Security.**
- A new worker role writes the inventory table and automated decision and review items, with
  exact, transaction-fenced grants.
- The ingest and archiver roles are **narrowed**, and the admin role gains explicit denies.
- No role here can write steward evidence.
- INV-D1 is unchanged.

**Delivery.** One approved batch and one pull request: sections 1 to 14, including the rebuild
and its restore test. Within the pull request the work lands in stages, each reviewed by Codex.

**Out of scope:**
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
    marker; a restore-mode rebuild with decisions archived just before the loss; a repair-mode
    rebuild that finds a table decision differing from its S3 copy.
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
