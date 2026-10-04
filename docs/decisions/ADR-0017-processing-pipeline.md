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

Codex reviewed a first build plan and two drafts of this record on 2026-10-03, and found the
designs unsafe in many places. The findings are summarized here because they shape every decision
below:

- **Write order.** Identity writes happened before the assignment that justifies them. Reused
  `(sourceId, observationId)` keys were ignored.
- **Concurrency.** Weak-identifier matches were not serialized, and the guard was read in the
  wrong order. Late arrivals were folded from an eventually consistent index. Merges were not
  serialized. Text-sorted generations could skip work.
- **Limits.** Transaction, item and query-page limits were exceeded or ignored. A source view
  could outgrow its item. A late arrival forced an unbounded replay.
- **Recovery.** Re-merge had no complete-pass protocol. Recovery for undelivered observations
  was missing. There was no rebuild command. The rebuild could not enumerate its input.
- **Schema evolution.** Removing a type or changing a field's type had no defined behavior.
- **IAM.** Writes were granted as a cross-product of actions and prefixes. Automated decisions
  shared a partition with future steward decisions.

Facts that constrain the design:

- **Streams.** Stream records last 24 hours and may be delivered more than once. At most two
  readers per stream shard are recommended, and the archiver is one.
- **Transactions.** DynamoDB transactions span tables in one account and region. They take at
  most 100 actions on distinct items and 4 MB. A condition gates the whole transaction. Each
  action is authorized as its own IAM action (`PutItem`, `UpdateItem`, `DeleteItem`,
  `ConditionCheckItem`), which `dynamodb:EnclosingOperation` can restrict to transactions.
- **Reads and limits.** GSI reads are eventually consistent. A query page stops at 1 MB. An item
  is at most 400 KB.
- **IAM keys.** `dynamodb:LeadingKeys` constrains partition keys, not sort keys. On an index
  query, it constrains the index's partition key.
- **Frozen observations.** The stored observation already carries, frozen:
  - normalized, namespaced identifiers with their strength;
  - the effective mode and scope;
  - `schemaVersion`, and the numeric `schemaRevision` that validated it;
  - the source registry version.

  (`shared/src/observation/validate.ts`)
- **Schema limits.** An asset type has at most 250 fields. A stored field value is at most
  1,024 bytes. An observation is at most 300 KB (`shared/src/schema/definition.ts`).
- **Strongly consistent reads.** The control store's existing helpers read with eventual
  consistency. This pipeline must not reuse them where correctness depends on the latest
  committed state.

## Decision

### 0. Conventions

- **Strong reads.** Every read this record calls "strong" is a strongly consistent base-table
  read.
- **Complete queries.** Every query pages until `LastEvaluatedKey` is absent. There is one
  exception, the weak-holder probe (section 4). It uses `Limit 26` on items under 1 KB each, so
  one page either returns 26 items (overflow) or returns fewer with no `LastEvaluatedKey`
  (the complete set).
- **Measured items.** Every item is measured with the repository's DynamoDB item-size estimator
  before it is written.
- **Fixed-width numbers.** Every generation in a sort key is a 12-digit zero-padded decimal, so
  byte order is numeric order. The maximum is 999,999,999,999; reaching it is an error.
- **Shards.** A shard label is a letter and two digits, `00` to `15`: the first byte of the
  SHA-256 of the item's identity, modulo 16. To-dos and decisions hash the occurrence; heads
  hash the asset id.

### 1. Occurrences

An **occurrence** is `(sourceId, observationId, instance)`. `instance` is the ULID that ingestion
writes beside the evidence (ADR-0011).

Every record this pipeline writes about an observation names the occurrence, together with its
`receivedAt`, which locates the occurrence's S3 archive. That covers decisions, ledger entries,
review items, source-view origins, and provenance. The data model's observation references are
amended accordingly.

An occurrence's content is read from the observation item when that item's `instance` matches.
Otherwise it is read from the S3 archive at the occurrence's received date. A reused key never
stands in for an older occurrence.

**S3 is an untrusted boundary.** An archived observation is validated in full before use: the
stored-observation shape, `sourceId`, `observationId`, `instance` and `receivedAt` all matching
the occurrence, and the frozen identifiers and attributes valid under the frozen
`schemaRevision`. A failure is counted, alarmed, and leaves the work item for retry. Archived
decisions are validated the same way.

### 2. The to-do item: written with the observation, removed with the decision

**The to-do.**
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
to-do is never deleted except in a transaction that commits or checks its decision (section 11).

**Stream and sweep.** The stream is the fast path. The to-do sweep (section 12) is the guarantee.
A failed, discarded or expired stream record costs latency, never correctness. No dead-letter
redrive is needed for safety.

**Upgrade.** A one-time upgrade runs under a temporary role (section 11) that is removed
afterwards. It is fail-closed: any check that fails stops the upgrade with a report, and
processing stays disabled.

1. **Preflight.** It reads the configured `observationHotDays` and ADR-0011's legacy-conversion
   state, and refuses to continue unless the conversion is complete. It then enumerates every
   occurrence: a projected `Scan` of the observations table, plus a listing of `observations/` in
   S3. It refuses if any occurrence has more than 24 identifiers, lacks `instance` or
   `receivedAt`, or fails S3 validation.
2. **Backfill.** For every occurrence, hot or archive-only, it writes a to-do in a transaction
   that:
   - puts the to-do with `attribute_not_exists`;
   - condition-checks that the occurrence's automated decision does not exist;
   - for a hot occurrence, condition-checks that the observation's `instance` is the one
     scanned.

   A decision committed in the meantime can therefore never gain a second to-do. Because
   archive-only occurrences are covered too, the upgrade does not depend on nothing having
   expired.
3. **Registry hash.** It computes the merge configuration hash (section 7) on the registry
   pointer.

### 3. One decision per occurrence, committed with every identity change

**Automated and steward decisions live apart.**
- This worker writes only **automated decisions**: `DECAUTO#<sourceId>#<observationId>` /
  `<instance>`.
- A steward's later decision (Phase 3) is a **steward decision**:
  `DECSTEWARD#<sourceId>#<observationId>` / `<instance>#<seq>`, written by a separate role. It
  names the decision it supersedes, and Phase 3 writes compensating ledger entries for both
  affected assets.
- The worker has no grant on `DECSTEWARD#`, or on `decisions/steward/` in S3. A compromised
  worker cannot forge human evidence.
- The current decision for an occurrence is its highest-sequence steward decision, else its
  automated decision. Archived decisions are never edited.

**The decision item.**
- A nested, immutable `decision` map holds the payload:
  - `kind`: `assigned` (with `assetId`) or `parked` (with the candidate summary);
  - `sourceId`, `observationId`, `instance`, `receivedAt` and `observedAt`;
  - `schemaRevision`, the rule and reasons, `decidedAt`, and the engine version.
- Top level holds only the keys, `receivedAt` and `archivePending = Dxx` (which put it in the
  archive index, section 10), and later `archivedAt`.
- The S3 copy is the canonical JSON of the payload: sorted keys, no insignificant whitespace.

**Strong reads, guard first.** For each weak value that an applicable rule consults (section 4):
1. Read its **guard** `ID#<type>#<namespace>#<normalized>` / `GUARD` strongly. An absent guard
   has generation 0.
2. Then query its holders (the weak-holder probe).
3. In the decision transaction, check or bump the generation read in step 1.

Every change to a value's holders or their raw spellings bumps its guard in the same
transaction. So an unchanged guard proves the holder set read after it is still current. Strong
claims and candidate heads are read by strong `GetItem`.

**The decision transaction.** It commits:

- `Delete` the exact to-do, with the condition `attribute_exists(pk)`.
- `Put` the decision, with the condition `attribute_not_exists(pk)`.
- For **assigned**:
  - **Asset head.** `Update` the head `ASSET#<id>` / `HEAD` with `assignGen = :g + 1`, on the
    condition `assignGen = :g`.
    - For a new asset, `Put` the head instead, with `attribute_not_exists`. It holds the
      immutable `assetId`, `assetType` and `headShard`, and every counter at zero except
      `assignGen = 1`.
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
  - `Put` the review item on `attribute_not_exists`, keyed `REVIEW#<yyyy-mm of receivedAt>` /
    `<receivedAt>#<reviewId>`, with `reviewId` derived from the occurrence. It carries
    `status = open`, and `createdAt = updatedAt = decidedAt`, so it enters the `byStatus` queue.
  - `ConditionCheck` every guard consulted, and every claim read.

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
| Parked | 3 (to-do, decision, review) + 1 per identifier. At most 27 |

Decisions and review items stay under 40 KB, because the candidate summary is bounded (section
4). The transaction stays far under 4 MB.

**Cancellation.** Cancellation reasons are logged as diagnostics only, because SDKs report them
inconsistently. After any cancellation or lost response, the worker strongly reads the exact
decision and the exact to-do:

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

**Candidate sets.** For the observation's asset type, every applicable rule whose identifier
types are all present on the observation yields a candidate set. A rule's set is the
**intersection**, over its identifier types, of the assets holding that value:

- A strong value is held by its claim's owner, if any.
- A weak value is held by its lookup items, read with the weak-holder probe (section 0). More
  than 25 holders parks the observation unconditionally. A truncated set is never intersected.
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
| Exactly one, whose head's immutable `assetType` equals the observation's | **Match** |
| Two or more, more than 25 in total, one of another asset type, any holder overflow, or any ambiguous raw set | **Parked** |

**What a decision records.**
- **Match.** The first rule in configured order whose set is non-empty. If no rule produced the
  match, `strong-claim:<type>` for the byte-smallest strong identifier type that did.
- **Parked.** The first 25 candidates in asset-id byte order, the total count, and the SHA-256 of
  the full sorted list. Also, per applicable rule: its name, holder count, and any overflow or
  ambiguous-raw flag.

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
applies to re-activating an older revision too, since activation is always checked against the
revision currently active. Compatible changes activate normally. Automatic migration is not
offered in this version.

**Incompatible (refused):**
- removing or renaming an asset type or field (a rename is a removal plus an addition);
- narrowing a field's `appliesTo`;
- changing stored shape: field `type`, scalar-or-list cardinality, or list `items`;
- changing a field's normalization or canonical encoding;
- tightening validation so that an existing value or default could fail it: removing enum
  values, adding or replacing a pattern, raising a minimum, lowering a maximum, or reducing a
  length;
- making a field searchable or sortable, unless activation proves every stored value fits the
  index limit;
- changing or removing a field used to namespace an identifier;
- removing or renaming an identifier type, or changing its strength, namespace rule,
  normalization or key encoding.

**Compatible (allowed):**
- new asset types and fields;
- widening `appliesTo`;
- adding enum values, removing constraints, lowering minimums or raising maximums;
- `integer` to `number`, where the stored representation is unchanged;
- labels, descriptions, display and export settings, freshness, defaults, `required`, merge
  strategy, source priority and authority;
- correlation-rule changes of any kind, and identifier admission patterns, which affect only
  observations accepted under the new revision;
- security-classification changes. These are data-compatible, but any reduction is surfaced as
  security-reducing.

**Retirement replaces removal.** It is persistent schema state.
- **A retired asset type** stays fully defined. New observations may match its existing assets,
  but an unmatched observation is parked instead of creating an asset. Existing heads, views,
  current records, re-merge and rebuild proceed normally. Observations accepted under an earlier
  revision resolve under that revision, so a queued observation may still create an asset of a
  type retired after it arrived.
- **A retired field** stays defined, with its storage contract unchanged. Historical frozen scopes
  still fold it, and existing values stay readable and mergeable. New observations cannot supply
  it, and default snapshot scope excludes it. It is read-only, and excluded from new defaults
  and completeness requirements.
- Retiring a namespace field also requires retiring or replacing every identifier type that
  depends on it.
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
| `assignGen` | Decisions committed to this asset |
| `foldedGen` | Every decision up to this generation is durably reflected in the source views |
| `viewsVersion` | Increments with every view write |
| `mergeGen` | Increments with every merge transaction, published or blocked |
| `mergedState` | `{viewsVersion, foldedGen, targetKey}` of the last merge |
| `mergeBlocked` | Absent, or the `{viewsVersion, foldedGen, targetKey}` a merge refused to publish |

`targetKey` is `<schemaRevision>|<mergeConfigHash>|<mergeEngineVersion>` (section 7). Every head
write is transactional.

**A source view is a set of last-writer-wins registers.** Each observation has an **order key**:
data-model 3.2's ordering on the stored, key-encoded forms of `(observedAt, receivedAt,
observationId)`, then `instance` and `seq`. That key is unique and total. An observation
**touches**:
- under **patch**: each field present in its attributes, including an explicit null;
- under **snapshot**: each field in its frozen scope. A field that is present is set; a field in
  scope but absent becomes a **tombstone** (retracted);
- the **artifact list**, under snapshot always (absent means empty), and under patch only when it
  carries `artifacts`.

Each touched register keeps the touch with the greatest order key. That result is the same as
replaying the observations in order, whatever order they arrive in. A late arrival therefore
changes only the registers where it is the latest touch. **No replay is ever needed.**

Each source's view is two items:
- **Fields:** `ASSET#<id>` / `SRC#<sourceId>#FIELDS`. A map of field name to value (the stored
  JSON) or tombstone, plus an index into an `origins` list. `origins` holds each referenced
  occurrence and order key once; unreferenced origins are dropped.
- **Artifacts:** `ASSET#<id>` / `SRC#<sourceId>#ARTIFACTS`. The winning artifact list and its
  origin.

**Size bound.** The fields item holds at most 250 fields (section 5). Each is at most 64 bytes of
name, 1,024 bytes of value, and a few bytes of index. Each origin is at most about 310 bytes.
That totals under 360 KB. The artifacts item holds one observation's list, which is under
300 KB. **No eviction is needed,** and a view always fits.

**Fold.** It proceeds in chunks of at most 100 generations, so each step is bounded and resumable.
1. Read the head strongly: `G = assignGen`, `F = foldedGen`. If `G = F`, there is nothing to
   fold. Let `F' = min(G, F + 100)`.
2. Query `PENDING#<id>` from generation `F + 1` to `F'`, strongly. If any generation is missing,
   alarm, and reconstruct the chunk from the ledger by its `gen` attribute. The ledger is written
   in the decision transaction, so a strong ledger query is complete. The `byAsset` index is never
   used for correctness.
3. For each source with markers in the chunk, read both view items strongly. Load each marker's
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
2. Query every view item (`SRC#` prefix) strongly, and read the current record strongly.
3. Read the rules strongly:
   - the active schema pointer, and its revision item `R` (immutable, so cacheable by revision);
   - the registry pointer's `mergeConfigHash` `H`, and the immutable merge configuration
     `SOURCEREGISTRY` / `MERGECFG#<H>` (section 7).

   A missing expected item is a retryable failure, never "use the previous one".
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
     - `Put` the findings item.
     - `ConditionCheck` the schema pointer (`revision = R`) and the registry pointer
       (`mergeConfigHash = H`).
   - **Blocked** (an output would exceed its budget):
     - the same head update and conditions, but setting `mergeBlocked = {V, G, targetKey}` and
       leaving `mergedState` as it was;
     - the same pointer checks;
     - a findings item holding only `record-too-large`, with the sizes;
     - no current record and no change log.

   A blocked asset is retried when a new decision, a view write, or a target change produces a
   different `{V, G, targetKey}`. Folding is never suppressed.

**Transaction bounds.**
- **Published merge:** 1 head, 1 current record (at most 380 KB), at most 3 change-log parts (at
  most 350 KB each), 1 findings item (at most 350 KB), and 2 pointer checks. That is at most 8
  actions and under 2 MB.
- **View write:** at most 3 actions and about 700 KB.

Field-index items, `IDXSTAT` statistics and the query planner are **not** part of this pipeline
yet. They arrive with the read API and are filled in by a re-merge pass: adding them is a merge
engine version change. The identifiers summary in the current record is likewise deferred.
Identifier queries use claims and lookups.

### 7. Re-merge after a rules change

**What makes a merge stale.** A merge is stale when its `targetKey` differs from the active one:
- `schemaRevision` is the active schema revision.
- `mergeConfigHash` is a SHA-256 over the canonical JSON of every source's merge-relevant
  settings, `defaultPriority` and `authoritativeFields`, sorted by `sourceId`.
- `mergeEngineVersion` is the code's own.

**The merge configuration is maintained, not computed per merge.** Whenever the admin API writes
the registry pointer, it does so in a transaction that:
- recomputes the hash;
- puts the immutable item `SOURCEREGISTRY` / `MERGECFG#<hash>` holding those settings, if absent;
- stores `mergeConfigHash` on the pointer.

A change that would make that item exceed 350 KB is refused. A collector-only change leaves the
hash alone, so it neither triggers a re-merge nor makes a racing merge retry. Provenance records
`mergeConfigHash`, not the registry version, so every merge and a rebuild under the same rules
produce identical logical content.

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
cannot prove completeness. It records **complete (as indexed)** for a target when a full
enumeration that started at least 15 minutes after activation finds no stale, unblocked entry.

Three facts make that a sound operating signal:
- Every merge after activation uses the active target, because its pointer check refuses
  anything else.
- Index lag can only show an older `mergedState`, which causes an extra merge, never a skipped
  one.
- A head missing from the index was created within the lag, and so was merged under the active
  target.

Passes continue hourly after completion, which also catches a straggler from an old-version
function after a deploy.

**The window.** Until the pass completes, assets differ in which rules merged them, and each
current record's provenance says which. The merge's pointer checks guarantee that nothing
publishes under rules that were replaced while it ran.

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

- **Source priority.** A field's `sourcePriority` list ranks first, in order. Next comes the
  source's `defaultPriority`, where a **higher number wins** (default 100, range 0 to 1000). Then
  the later observation by order key, then `sourceId` in byte order.
- **`authoritative_only`.** The eligible sources are the field's `authoritativeSources` **plus**
  any source whose merge configuration lists the field in `authoritativeFields`. Values from other
  sources are recorded as conflicts. Registration authority has no other effect in this version.
- **Manual overrides** do not exist until Phase 3. The merge receives an empty list, so
  `manual_then_precedence` behaves as `precedence`.
- **Explicit null** from a source is a value, "this is empty", and it competes like any other. A
  tombstone is no value.
- **Schema `default`** applies only when no eligible source supplies the field. Its provenance is
  `{default: true, rule: "default:<field>", schemaRevision}`.
- **Retired fields** stay in views and current records, and merge like any other field.
- **Retired asset types** merge like any other.
- **Provenance** names the occurrence `(sourceId, observationId, instance, receivedAt)`, the rule,
  the frozen and active `schemaRevision` and `schemaVersion`, `mergeConfigHash`, and
  `mergeEngineVersion`.
- **Artifacts.** References are ordered by the full tuple `(sha256, uri, kind, mediaType, bytes)`,
  with an absent element sorting first. Duplicates by SHA-256 keep the smallest tuple. The current
  record lists the first 50.
- **Findings** are recomputed in full by every merge into one item per asset, `FINDING#<assetId>`
  / `CURRENT`, written in the merge transaction:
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
- Then it removes `archivePending` and sets `archivedAt`, by an update that IAM limits to those
  attributes. The condition is `attribute_exists(pk) AND attribute_not_exists(archivedAt) AND
  archivePending = :shard`. If the condition fails, a strong reread that finds `archivedAt` means
  the work is already done.

A decision whose worker died after the commit stays in `byArchivePending` under its `D` shard.
The archive sweep (section 12) confirms it. Decisions never get `ttl`.

**Recovery point.** Identity and projections take effect when the decision transaction commits.
They do not wait for the S3 copies of the observation and the decision. This is a deliberate
trade-off, accepted by the maintainer on 2026-10-04.
- **Restore from table backups** (point-in-time recovery or the daily backup) loses nothing.
- **Evidence-only restore** loses at most the work whose S3 copies had not yet landed. Both copies
  are normally written within seconds of the commit. After a crash, the sweeps bound the gap:
  - the decision-archive sweep runs every 5 minutes;
  - configuration validation requires `archive.sweepIntervalMinutes` of at most 15 when
    processing is enabled.

  The recovery point is therefore about 15 minutes, and the oldest-unarchived-age alarms fire
  before it is exceeded.
- An occurrence whose S3 copy mismatches its table item (ADR-0011's retained-hot case) is an
  integrity alarm. An evidence-only rebuild uses the S3 copy for it and lists it in the restore
  report.

Data-model section 1's "written to S3 … before any projection derived from it" and the minimum
recovery set are amended to state this recovery point.

### 11. Roles

All grants use `ForAllValues:StringLike` on `dynamodb:LeadingKeys`. A write that occurs only
inside transactions is also conditioned on `dynamodb:EnclosingOperation = TransactWriteItems`.
Grants are exact pairs of action and prefix, never a cross-product.

**Worker: observations table**

| Grant | Actions and prefixes |
|---|---|
| Reads | `GetItem` on `SRC#*`, `TODO#*` and `DECAUTO#*`; `Query` on `index/byArchivePending` for partitions `T*` and `D*` only |
| Transaction only | `PutItem` on `DECAUTO#*`; `DeleteItem` on `TODO#*`; `ConditionCheckItem` on `DECAUTO#*` |
| Standalone | `UpdateItem` on `DECAUTO#*`, limited by `dynamodb:Attributes` to `pk`, `sk`, `archivePending` and `archivedAt`, with `ReturnValues` `NONE` |

There is no update or delete on `SRC#*`, so INV-D1 is unchanged. A to-do is deleted only in a
transaction with its decision: as the decision's own `Put`, or as a `ConditionCheck` that it
exists.

**Worker: inventory table**

| Grant | Actions and prefixes |
|---|---|
| Reads | `GetItem` and `Query` on `ASSET#*`, `ID#*` and `PENDING#*`; `Query` on `index/byHead` and `index/byProjectPending` |
| Transaction only | `PutItem`, `UpdateItem` and `ConditionCheckItem` on `ASSET#*` and `ID#*`; `PutItem` on `TYPE#*`; `PutItem` and `DeleteItem` on `PENDING#*` |
| Standalone | None |

A pending-marker delete always travels with a `ConditionCheck` of `head.foldedGen >= :gen`, so no
marker above `foldedGen` can disappear.

**Worker: control table**

| Grant | Actions and prefixes |
|---|---|
| Strong reads | `GetItem` on `SCHEMA` and `SOURCEREGISTRY` |
| Transaction only | `ConditionCheckItem` on `SCHEMA` and `SOURCEREGISTRY`; `PutItem` on `REVIEW#*` and `FINDING#*` |
| Standalone | `GetItem` and `PutItem` on `SWEEP#process-*` |

**Worker: S3 and KMS**
- `PutObject` on `decisions/auto/*`, only with `s3:if-none-match: *`.
- `GetObject` on `decisions/auto/*` and `observations/*`; `ListBucket` on those prefixes.
- The four named KMS actions on the customer-managed key, when one is configured.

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

**Upgrade role** (section 2), temporary:
- `Scan` with projected attributes on the observations table;
- `GetItem` on `SRC#*` and `DECAUTO#*`;
- transaction only: `PutItem` on `TODO#*`, and `ConditionCheckItem` on `SRC#*` and `DECAUTO#*`;
- `GetObject` and `ListBucket` on `observations/`;
- control-table writes of the registry pointer and `MERGECFG#`, transaction only;
- KMS where configured.

**Rebuild role** (section 13) is temporary, and is listed there.

**Steward evidence.** No role in this record can write `DECSTEWARD#*`, `decisions/steward/*`, or
`MANUAL#*`. Manual overrides (Phase 3) live at `MANUAL#<assetId>`, instead of the data model's
`ASSET#<id>` / `MANUAL#<field>`, because `LeadingKeys` cannot see sort keys.

IAM cannot require a write's condition expression; the code supplies those conditions, and tests
prove it.

**Live verification.** A script like `verify-archiver-iam.sh` proves:
- every standalone write to `ASSET#`, `ID#`, `TYPE#`, `PENDING#`, `DECAUTO#`, `REVIEW#` and
  `FINDING#` is denied;
- a standalone delete of a to-do is denied;
- every update or delete of `SRC#` is denied;
- writes to `DECSTEWARD#`, `MANUAL#` and `decisions/steward/` are denied;
- index queries outside each role's shard letters are denied, for the worker and the archiver,
  against real GSI partition values;
- S3 overwrites of decisions are denied;
- the permitted transactions succeed;
- the ingest role can no longer write outside its prefixes.

### 12. Triggers and operations

**Stream.** A second event source mapping on the observations stream, filtered to `INSERT` of
`TODO#` items. It reports partial batch failures and bisects on error. A failed record is logged
and left to the sweep. The stream now has two readers; a third consumer needs a different fan-out.

**Sweeps.** Three independent schedules. Each has its own checkpoint (`SWEEP#process-todo`,
`-archive`, `-project`), time budget, and shard rotation as in ADR-0011. Each run uses a fixed
cutoff computed when it starts. It pages each shard from the oldest entry to the cutoff. An item
that fails is counted and skipped for that run, and revisited by the next.

| Sweep | Every | Cutoff | Covers |
|---|---|---|---|
| To-do | 15 minutes | 15 minutes before start | `T` shards of `byArchivePending` |
| Decision archive | 5 minutes | 5 minutes before start | `D` shards of `byArchivePending` |
| Projection | 15 minutes | 15 minutes before start | `Q` shards of the new sparse index `byProjectPending` (`projectPendingShard`, `projectPendingAt`) |

Because the classes never share a run, a backlog in one cannot starve another.

`projectPendingAt` is set with `if_not_exists`, so continuous traffic cannot keep an old dirty
asset looking young. It is removed only by a merge transaction that commits for the exact
generation it read. Overlapping runs are safe, because every step is conditional.

**Re-merge pass**, as in section 7.

**Metrics** (EMF, namespace `Muster/Processing`):
- resolutions by outcome;
- parked backlog;
- retries;
- failures;
- archive mismatches and S3 validation failures;
- oldest to-do age;
- oldest unarchived decision age;
- oldest pending-projection age;
- missing pending markers;
- blocked merges;
- re-merge pass completion.

**Alarms:**
- oldest to-do age;
- oldest unarchived decision age (10 minutes);
- oldest pending-projection age;
- archive mismatches and validation failures;
- missing pending markers;
- the corruption cases in section 3;
- failures;
- re-merge incomplete for more than 24 hours.

**Gate.** Processing is deployed only when `processing.enabled` is true. It defaults to false, and
it requires `archive.sweepIntervalMinutes` of at most 15.

### 13. Rebuild

`rebuild` regenerates every projection from evidence (INV-D2). It ships in the same pull request
as the pipeline, so no deployment ever holds projections it cannot rebuild.

**Target and switch.**
1. Pause processing: set `processing.enabled` false. Ingestion continues, and to-dos accumulate.
2. Deploy an empty inventory table, selected by an `inventory.tableGeneration` setting. The
   previous table is retained, not deleted, until the operator verifies the result. After an
   evidence-only restore, the new table is simply the empty one.
3. Run `rebuild` into the empty table.
4. Re-enable processing. The accumulated to-dos then process normally.

**Steps.** The rebuild is checkpointed in `REBUILD#<runId>` and resumable.
1. **Enumerate decisions.** List `decisions/auto/` and `decisions/steward/` in S3, completely, and
   validate every object. When the observations table is available, also take a projected `Scan`
   of its `DECAUTO#` and `DECSTEWARD#` items, which catches decisions not yet archived. Merge both
   by key. On a mismatch, the table copy wins, and the mismatch is reported.
2. **Current decisions.** For each occurrence, the highest-sequence steward decision, else the
   automated one.
3. **Identity.** For each assigned current decision, write its identity effects:
   - the head (with `assetType` from the decision's observation);
   - the ledger entry;
   - the claims and lookups (owner, the byte-smallest 8 raw spellings, and `rawOverflow`);
   - the guards;
   - the type listing.

   These states do not depend on order, and the original decisions were mutually consistent, so
   no claim can conflict. Generations are housekeeping, renumbered in a canonical order.
4. **Reviews.** Parked current decisions recreate review items, with `attribute_not_exists`.
   Existing review items, and any steward state on them, are preserved in the control table.
5. **Undecided evidence.** Every hot or archived occurrence with neither a decision nor a to-do
   gets a to-do, exactly as in the upgrade backfill. After an evidence-only restore, that is how
   unprocessed evidence re-enters the pipeline.
6. **Projection.** For every head, fold its ledger in chunks (section 6) and merge under the active
   rules.
7. **Belief history.** When the previous inventory table is readable, copy every `CHANGE#` entry
   of each asset. Then set the head's `mergeGen` to the highest copied generation, and append one
   `rebuilt` entry. After an evidence-only restore there is nothing to copy, and only the `rebuilt`
   entry exists.

**Rebuild role**, temporary, removed afterwards:
- `Scan` with projected attributes on the observations table;
- `GetItem` on the observations table's `SRC#*`, `TODO#*`, `DECAUTO#*` and `DECSTEWARD#*`;
- transaction only: `PutItem` on `TODO#*`, and `ConditionCheckItem` on `SRC#*` and `DECAUTO#*`;
- `GetObject` and `ListBucket` on `decisions/` and `observations/`;
- `PutItem` and `UpdateItem` on the new inventory table only;
- `Query` on the previous inventory table's `ASSET#*`;
- `GetItem` and `PutItem` on `REBUILD#*`;
- transaction only: `PutItem` on `REVIEW#*`;
- `GetItem` on `SCHEMA` and `SOURCEREGISTRY`;
- KMS where configured.

**Acceptance.** A test restores a synthetic deployment from evidence alone and compares the
logical content of every view and current record with the original's. That is the Phase 2
acceptance check in data-model section 9. `make smoke` runs the same check in dev:
1. process the data;
2. rebuild into a fresh table;
3. compare the results.

### 14. Cost

Prices are us-east-1 on-demand list prices, as used in ADR-0011:
- DynamoDB: $0.625 per million write units, $0.125 per million read units. Transactional writes,
  including condition checks, count double. Each GSI copy is a separate ordinary write.
- S3: $5 per million PUTs.

**Typical observation.** A 5 KB observation from one source, with one strong and two weak
identifiers, matching an existing asset whose current record is 5 KB. Write units, by step:

| Step | WRU |
|---|---|
| Ingest: observation and to-do (transactional), `bySourceTime` and archive-index copies, the archiver's confirming update | About 25 |
| Decision: to-do delete, decision, head, ledger, pending marker, three condition checks, index copies | About 22 |
| Fold: one view write with the head (transactional), `foldedGen` advance, marker clean-up | About 21 |
| Merge: head, the current record and its `byFreshness` copy, findings, two pointer checks, index updates | About 30 |
| Decision archive confirmation | About 3 |
| **Total** | **About 100** |

That is about $63 per million observations in writes. Reads are about 20 read units, or $2.50 per
million. Each observation also costs two or three S3 PUTs (raw, observation and decision), about
$12 per million, and Lambda adds about $5. **The total is about $80 per million observations.**
About $25 of that is ingestion and archiving that exist today.

**Worst case.** About 7,000 write units per observation, roughly **$4.50 per thousand
observations**:
- a 300 KB observation and its index copy;
- a 54-action decision;
- a 360 KB fields item and a 300 KB artifacts item;
- a 380 KB current record in both full-copy indexes (`byFreshness` and `byCuration`);
- three 350 KB change-log parts;
- a 350 KB findings item.

Canceled transactions consume capacity too, so contention adds cost in proportion to how often
workers collide on one asset.

**Example.** 10,000 assets reported hourly by three snapshot sources is about 22 million
observations a month, or roughly $1,750 a month. Most of that is rewriting the current record and
its index copy for `lastObservedAt`. Moving freshness attributes to the head would avoid that
rewrite when nothing else changed. That is a measured follow-up.

**Fixed cost.**
- The re-merge pass reads the `byHead` index hourly. That is about 6,000 read units per 100,000
  assets per pass, or about $0.55 a month.
- The three sweeps read only their backlogs.
- Metrics and alarms add about $3 a month.

The implementing work measures consumed capacity in dev and reports it against these figures.

## Alternatives considered

- **Resolve under the active schema.** Today's correlation rules would apply to a backlog. But the
  decision would need to condition on the active pointer, and resolution would no longer follow
  the frozen interpretation every other step uses. Rejected. A correction to correlation rules is
  applied by steward review, or by a future audited re-resolution migration.
- **Assignment first in S3 as the linearization point.** A decision committed in S3 can fail to
  obtain its claims in DynamoDB, which strands evidence that the projection cannot honor.
  Rejected.
- **Hold identity and projections until both S3 copies are confirmed.** That gives a zero recovery
  point for evidence-only restores. But it adds a pending-then-activate stage to every step and
  slows processing, while table backups already lose nothing. Rejected, for the recovery point
  in section 10.
- **A per-asset lock or lease.** It is simpler to reason about. But it outlives a crashed holder
  until timeout, and it does not serialize resolution across assets. Rejected.
- **Forbid weak-only automatic matches.** It needs no guards, but every hostname-only system would
  wait for a person. Rejected; guards make it safe.
- **Replay a source's ledger on a late arrival.** The work grows without bound with the source's
  history. Rejected for last-writer-wins registers, which give the same result.
- **Evict fields from oversized views.** It made view content depend on schema history, and raced
  schema activation. Rejected; retirement keeps every view within a proven bound.
- **Automatic schema migration.** It complicates identity, evidence replay and recovery before
  the basic rebuild path exists. Rejected for refusal plus retirement (section 5).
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
  occurrence;
- references and provenance carry `instance` and `receivedAt`;
- new items: to-do, head, ledger, pending marker, guard, two-item source views, merge
  configuration, and findings;
- new indexes: `byHead` and `byProjectPending`;
- claims and lookups carry raw spellings;
- manual overrides move to `MANUAL#<assetId>`;
- section 1's evidence-ordering sentence and the minimum recovery set state the recovery point;
- schema evolution is refusal plus retirement;
- deferred: IDENT items, field indexes, `IDXSTAT` and the identifiers summary;
- the change log is reclassified as belief history;
- the retention table's assignment row becomes decisions.

**Behavior changes:**
- ingestion writes the observation and its to-do in one transaction, and rejects more than 24
  identifiers per observation;
- schema activation refuses incompatible changes, and gains retirement;
- the registry pointer carries `mergeConfigHash`;
- evidence-only restores have a recovery point of about 15 minutes.

**Security.**
- A new worker role writes the inventory table and automated decision, review and finding items,
  with exact, transaction-fenced grants.
- The ingest and archiver roles are **narrowed**.
- No role here can write steward evidence.
- INV-D1 is unchanged.

**Delivery.** One approved batch and one pull request: sections 1 to 14, including the rebuild
and its restore test. Within the pull request the work lands in stages, each reviewed by Codex.

**Out of scope:**
- the read API and masking (ADR-0012, ADR-0015);
- steward decisions, manual overrides, merge and split (Phase 3);
- clean-break schema migration and re-resolution;
- identifier lifecycle;
- duplicate detection;
- freshness and source health.

**Verification**, in the implementing work.
- Unit tests of resolution, fold and merge, including the permutation property test.
- Unit tests of schema compatibility: every incompatible change refused, every compatible change
  accepted.
- Store tests of every transaction shape and cancellation path.
- Live dev tests of what a fake cannot model:
  - **Duplicate delivery and lost responses:** concurrent deliveries of one occurrence; a lost
    transaction response.
  - **Occurrences:** a reused key after expiry; an expired, archive-only occurrence; a tampered
    S3 object.
  - **Resolution races:** new-asset races with and without strong identifiers; a weak race on a
    non-winning rule; a holder added between guard read and commit; candidate overflow; a partial
    multi-claim conflict.
  - **Projection:** one asset from two stream shards; a late arrival against a long history;
    pending results over 1 MB; generation 10 after 9; concurrent merges at the same
    `viewsVersion`; a full-size view.
  - **Re-merge:** a target change during a pass; a transient per-asset failure; a retired asset
    type.
  - **Recovery:** upgrade racing a decision; decision-archive crash recovery through the real
    index; a missing pending marker.
  - **Boundaries:** S3 `409` and `412` (matching and differing); the exact action and item-size
    limits.
- The live IAM script, including index queries outside each role's shards.
- `make smoke`, extended:
  - two sources reporting one asset;
  - precedence and provenance;
  - retraction;
  - a late arrival compared with an in-order baseline;
  - a parked observation;
  - a replayed worker invocation;
  - process, rebuild into a fresh table, and compare.
