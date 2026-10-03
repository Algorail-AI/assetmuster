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

Codex reviewed a first build plan on 2026-10-03 and found it unsafe in twelve places. It then
reviewed the first draft of this record and found fifteen more. They are summarized here because
they shape every decision below:

- **Write order.** Identity writes happened before the assignment that justifies them. Assignment
  keys contained a processing timestamp. Reused `(sourceId, observationId)` keys were ignored.
- **Concurrency.** Weak-identifier matches were not serialized across every rule consulted.
  Late arrivals were folded from an eventually consistent index. Merges were not serialized.
  Nothing durably proved that every assignment had reached a source view before a merge
  published.
- **Limits.** Transaction, item and query-page limits were exceeded or ignored.
- **Deferred work that could not wait.** Re-merge had no complete-pass protocol, recovery for
  undelivered observations was missing, and there was no rebuild command.
- **IAM.** Transaction-only writes were also grantable standalone.

Facts that constrain the design:

- **Streams.** Stream records last 24 hours and may be delivered more than once. At most two
  readers per stream shard are recommended, and the archiver is one.
- **Transactions.** DynamoDB transactions span tables in one account and region. They take at
  most 100 actions on distinct items and 4 MB. A condition gates the whole transaction. Each
  action is authorized as its own IAM action (`PutItem`, `UpdateItem`, `DeleteItem`,
  `ConditionCheckItem`), which `dynamodb:EnclosingOperation` can restrict to transactions.
- **Reads and limits.** GSI reads are eventually consistent. A query page stops at 1 MB. An item
  is at most 400 KB.
- **IAM keys.** `dynamodb:LeadingKeys` constrains partition keys, not sort keys.
- **Frozen observations.** The stored observation already carries, frozen:
  - normalized, namespaced identifiers with their strength;
  - the effective mode and scope;
  - `schemaVersion`, and the numeric `schemaRevision` that validated it;
  - the source registry version.

  (`shared/src/observation/validate.ts`)
- **Correlation threshold.** The schema compiler rejects correlation rules below the confidence
  threshold.
- **Strongly consistent reads.** The control store's existing helpers read with eventual
  consistency. This pipeline must not reuse them where correctness depends on the latest
  committed state.

## Decision

Every read this record calls "strong" is a strongly consistent base-table read. Every query
pages until `LastEvaluatedKey` is absent. Every item written is measured with the repository's
DynamoDB item-size estimator before it is written.

### 1. Occurrences

An **occurrence** is `(sourceId, observationId, instance)`. `instance` is the ULID that ingestion
writes beside the evidence (ADR-0011).

Every record this pipeline writes about an observation names the occurrence, together with its
`receivedAt`, which locates the occurrence's S3 archive. That covers decisions, ledger entries,
review items, and provenance. The data model's observation references are amended accordingly.

An occurrence's content is read from the observation item when that item's `instance` matches.
Otherwise it is read from the S3 archive at the occurrence's received date, whose `receivedAt`
must match exactly. A reused key never stands in for an older occurrence.

### 2. The to-do item: written with the observation, removed with the decision

**The to-do.**
- Ingestion writes the observation and a **to-do** item, `TODO#<sourceId>#<observationId>` /
  `<instance>`, in one transaction.
- The observation's `attribute_not_exists(pk)` condition gates both, so the observation never
  exists without its to-do.
- A cancellation on the observation condition is the existing duplicate outcome.
- The to-do carries `receivedAt` and `archivePending = Txx` (a shard label from `T00` to `T15`).
  That places it in the existing sparse `byArchivePending` index, under shards the archiver never
  reads (the archiver reads `P00` to `P15`).

**The to-do is the work token.** The decision transaction (section 3) deletes the exact to-do,
with the condition `attribute_exists(pk)`. That makes the decision unique per occurrence, whether
the hot observation still exists, has expired, or has been replaced by a later occurrence.

**Stream and sweep.**
- The stream is the fast path.
- The sweep (section 11) is the guarantee: it processes every to-do older than 15 minutes.
- A failed, discarded or expired stream record costs latency, never correctness.
- No dead-letter redrive is needed for safety.

**Upgrade backfill.** A one-time backfill writes the to-dos for observations stored before this
change. It runs under a temporary role, on the pattern of ADR-0011's legacy conversion: `Scan`
with projected attributes, `GetItem` and `ConditionCheckItem` on the decision keys, `PutItem` on
`TODO#*` inside transactions, KMS where configured. The role is removed after the upgrade.

Each to-do is written in a transaction that:
- puts the to-do with `attribute_not_exists`;
- condition-checks that the occurrence's decision `DEC#<instance>#0001` does not exist;
- condition-checks that the observation's `instance` is the one scanned.

So a decision committed in the meantime can never gain a second to-do.

**Precondition: no observation may have expired.** All existing deployments are younger than the
400-day hot window, so none has. The backfill documents this precondition, and a deployment that
cannot meet it is not supported by this upgrade.

### 3. One decision per occurrence, committed with every identity change

**The decision item.**
- The resolver's outcome is a **decision** item: `OBS#<sourceId>#<observationId>` /
  `DEC#<instance>#0001`.
- It carries `kind`: `assigned` (with `assetId`) or `parked` (with candidates).
- It also carries `sourceId`, `observationId`, `instance`, `receivedAt`, `observedAt`,
  `schemaRevision`, the rule, and `decidedAt`.
- `receivedAt` and `archivePending` are top-level attributes, so the decision is in the archive
  index (section 9).

**Supersession is append-only.** A steward's later decision (Phase 3) writes `#0002`, which names
the decision it supersedes. Archived decisions are never edited. Phase 3 must also write
compensating ledger entries for both affected assets. This worker writes only `#0001`.

**Resolution reads strongly.**
- Claims, by `GetItem`.
- Weak lookups and their guards, by query and `GetItem`.
- Candidate heads, by `GetItem`.

**The decision transaction.** It commits:

- `Delete` the exact to-do, with the condition `attribute_exists(pk)`.
- `Put` the decision, with the condition `attribute_not_exists(pk)`.
- For **assigned**:
  - **Asset head.** `Update` the head `ASSET#<id>` / `HEAD` with `assignGen = :g + 1`, on the
    condition `assignGen = :g`.
    - For a new asset, `Put` the head instead, with `attribute_not_exists`. It holds the immutable
      `assetType`, `headShard` (section 6) and all counters at zero, except `assignGen = 1`.
    - Either way, set `projectPendingShard` and `projectPendingAt = if_not_exists(projectPendingAt,
      :now)` (section 11).
  - **Ledger entry.** `Put` the ledger entry `ASSET#<id>` /
    `LEDGER#<sourceId>#<observedAt>#<receivedAt>#<observationId>#<instance>#<seq>`, carrying
    `gen = :g + 1`.
  - **Pending marker.** `Put` the pending marker `PENDING#<id>` / `<gen>`, naming the source and
    the ledger key.
  - **Strong identifiers.** For each one:
    - claim absent when read: `Put` the claim `ID#<type>#<namespace>#<normalized>` / `CLAIM`, on
      `attribute_not_exists`, holding `assetId` and `rawValues = [raw]`;
    - claim already this asset's: `Update` it, adding the raw spelling to `rawValues` if it is
      new, on the conditions `assetId = :asset AND version = :read`;
    - otherwise `ConditionCheck` the same condition.
  - **Weak identifiers.** For each one:
    - asset not yet a holder: `Put` the lookup `ID#…` / `ASSET#<id>` with `rawValues = [raw]`;
    - asset already a holder with a new raw spelling: `Update` the lookup to add it;
    - in both cases, `Update` the value's **guard** `ID#…` / `GUARD`: `generation + 1`,
      conditioned on the generation read;
    - when nothing changes, `ConditionCheck` the guard's generation **if any applicable rule
      consulted that value** (section 4).
  - **Type listing.** For a new asset, `Put` the type listing `TYPE#<assetType>` / `ASSET#<id>`.
- For **parked**:
  - `Put` the review item, keyed `REVIEW#<yyyy-mm of receivedAt>` /
    `<receivedAt>#<reviewId>` with `reviewId` derived from the occurrence, on
    `attribute_not_exists`;
  - `ConditionCheck` every guard consulted, and every claim read.

**Raw spellings.** `rawValues` holds at most 8 spellings per claim or lookup. A ninth spelling is
not recorded. `match: exact` against a holder whose set is full counts that holder as ambiguous
for that rule.

**Action bounds.** At most 24 identifiers per observation (section 4). For a weak identifier, the
lookup and the guard count as two actions; a strong identifier is one.

| Decision | Actions |
|---|---|
| New | 5 fixed (to-do, decision, head, ledger, pending) + type listing + 2 per weak + 1 per strong. At most 54 |
| Match | 5 fixed + 2 per weak + 1 per strong. At most 53 |
| Parked | 3 (to-do, decision, review) + 1 per consulted guard or read claim. At most 27 |

Item sizes are bounded: decisions and review items stay under 40 KB, because candidates are capped
at 25. The transaction stays far under 4 MB.

**Cancellation.** The worker reads the cancellation reasons:
- To-do missing: the decision exists, or the to-do was stale. Read the decision and continue
  from it. The "decision exists" path also deletes any surviving to-do for that exact occurrence.
- Claim, guard or head condition failed: re-resolve against fresh state, up to five times.
- Anything else, or exhausted retries: fail the attempt and leave the to-do for the sweep.

A lost transaction response is handled the same way: the retry finds the to-do gone and the
decision present. **Contention is never classified as ambiguity.**

### 4. Resolution rules

Resolution uses the correlation rules, identifier types and asset types of the observation's
**frozen** `schemaRevision`. They are read strongly from `SCHEMA` / `V#<revision>` and are
immutable. Identifiers are the stored normalized values; they are never re-normalized. A schema
activation therefore cannot change how an observation already accepted resolves. The decision
records the revision.

**Candidate sets.** For the observation's asset type, every applicable rule whose identifier
types are all present on the observation yields a candidate set. A rule's set is the
**intersection**, over its identifier types, of the assets holding that value:

- A strong value is held by its claim's owner, if any.
- A weak value is held by its lookup items. A strong query reads at most 26.
  - **More than 25 holders parks the observation unconditionally.** A truncated set is never
    intersected.
- Under `match: exact`, a holder qualifies only if its `rawValues` contains the observation's
  raw value. A full raw set counts as ambiguous.

**Candidates** are the union of every applicable rule's set, plus the owner of every strong
identifier the observation carries, whether or not a rule names that type. An existing claim is
mandatory identity evidence.

**Every weak value consulted by any applicable rule** has its guard generation checked or bumped
in the decision transaction. That includes non-winning rules and rules that found nothing. A
decision therefore commits only if the candidate set it computed is still the candidate set at
commit.

| Candidates | Outcome |
|---|---|
| None | **New** |
| Exactly one, whose head's immutable `assetType` equals the observation's | **Match** (rule recorded: the first rule in configured order that produced it, else `strong-claim:<type>`) |
| Two or more, or one of another asset type, or any overflow or ambiguous raw set | **Parked** |

Consequences:
- A strong identifier owned by asset B, on an observation that otherwise matches asset A, parks
  it. Muster never moves a claim and never merges assets automatically (INV-D4).
- Weak-only rules may match automatically, serialized by guards.
- Weak lookups are not retired in this version, so weak-only rules park more as values move
  between assets. That is the safe direction; identifier lifecycle is a follow-up.
- Ingestion rejects an observation with more than **24 identifiers**.

### 5. Projection: fold, then merge, each fenced by generations

The head carries:

| Attribute | Meaning |
|---|---|
| `assignGen` | Decisions committed to this asset |
| `foldedGen` | Every decision up to this generation is durably reflected in the source views |
| `viewsVersion` | Increments with every view write |
| `mergeGen` | Increments with every merge transaction, published or blocked |
| `mergedState` | `{viewsVersion, foldedGen, targetKey}` of the last merge |
| `mergeBlocked` | Absent, or the `{viewsVersion, foldedGen, targetKey}` a merge refused to publish |

`targetKey` is `<schemaRevision>|<sourceConfigHash>|<mergeEngineVersion>` (section 6).

**Fold.**
1. Read the head strongly: `G = assignGen`, `F = foldedGen`. If `G = F`, there is nothing to fold.
2. Read the pending markers with generations in `(F, G]`, strongly. For each source with markers,
   read its view strongly. Markers at or below the view's `appliedGen` are already folded.
3. For the rest, if every marker's ledger key sorts after the view's `appliedThrough`, apply them
   in ledger order (incremental). Otherwise re-fold the source from its ledger, restricted to
   `gen <= G`.
   - **Ledger order** is data-model 3.2's ordering on the stored, key-encoded forms of
     `(observedAt, receivedAt, observationId)`, then `instance` and `seq`.
   - The ledger is written in the decision transaction, so a strong query is complete up to `G`.
   - The `byAsset` index is never used for correctness.
4. Each observation is applied under its frozen mode and scope:
   - **Snapshot:** a field in scope but absent is retracted. An explicit null is an explicit
     empty value.
   - **Patch:** absent fields are unchanged.
   - **Artifacts:** a snapshot replaces the view's artifact list, a patch unions into it. The
     list is sorted by SHA-256, then URI, and capped at 100.
5. Write each changed view `ASSET#<id>` / `SRC#<sourceId>` in its own transaction:
   - `Put` the view with `appliedThrough`, `appliedGen` and `version + 1`, on its read `version`
     (or `attribute_not_exists`);
   - `Update` the head with `ADD viewsVersion 1`, on `foldedGen = :F`.
6. After every view write for `(F, G]` succeeds, `Update` the head to set `foldedGen = :G`, on
   `foldedGen = :F AND assignGen >= :G`. Any failed write restarts the fold from step 1.

   Two concurrent folders converge, because each view write is a compare-and-swap. A folder
   advances `foldedGen` only if all of its writes landed.

**View size.** A view retains fields that the active schema no longer defines, until its size
would exceed 350 KB. It then evicts those non-active fields in byte order of name and sets
`evicted`. A schema activation that re-adds an evicted field makes the re-merge pass (section 6)
re-fold that view from its ledger. Current-record content stays a deterministic function of the
evidence and the active rules.

**Merge** (data-model 5): a pure function of the views, the rules, and an evaluation time passed
in.
1. Read the head strongly: `G`, `F`, `V = viewsVersion`, `M = mergeGen`. If `G ≠ F`, fold first.
   Every caller, including the re-merge pass, folds before it merges.
2. Read every view strongly, and the current record strongly.
3. Read the rules strongly:
   - the active schema pointer, and its revision item `R`;
   - the source registry pointer `Reg`;
   - for every source with a view, the latest `SOURCE#<id>` / `V#…` history copy at or before
     `Reg`.

   A missing expected item is a retryable failure. It is never "use the previous one".
4. Compute the current record, the change-log diff against the current record read, and the
   complete findings. Measure every item.
5. Commit one transaction.
   - **Published:**
     - `Update` the head: `mergeGen = :M + 1`, `mergedState = {V, G, targetKey}`, remove
       `mergeBlocked`, `projectPendingShard` and `projectPendingAt`. Condition:
       `mergeGen = :M AND viewsVersion = :V AND assignGen = :G AND foldedGen = :G`.
     - `Put` the current record.
     - `Put` the change-log entries `CHANGE#<M+1, zero-padded>#<part>` (section 7), if the
       logical content changed.
     - `Put` the findings item.
     - `ConditionCheck` the active schema pointer (`= R`) and the registry pointer (`= Reg`).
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
- **View write:** 2 actions, at most 352 KB.

Pending markers with generations at or below `foldedGen` are garbage-collected after the fold.

Field-index items, `IDXSTAT` statistics and the query planner are **not** part of this pipeline
yet. They arrive with the read API and are filled in by a re-merge pass: adding them is a merge
engine version change. The identifiers summary in the current record is likewise deferred.
Identifier queries use claims and lookups.

### 6. Re-merge after a rules change

**What makes a merge stale.** A merge is stale when its `targetKey` differs from the active one:
- `schemaRevision` is the active schema revision.
- `sourceConfigHash` is a hash, over every source in the registry at `Reg`, of the fields that
  affect merging: `defaultPriority` and `authoritativeFields`. A collector change advances `Reg`
  but not the hash, so it triggers no re-merge. A merge racing such a change merely retries, on
  its pointer check.
- `mergeEngineVersion` is the code's own.

**Enumeration.** Every head carries `headShard`, a shard label from `H00` to `H15` derived from
the asset id. A new sparse index, `byHead` (`headShard`, `assetId`), includes `mergedState`,
`mergeBlocked` and `evicted`. Enumeration therefore covers every asset, including assets whose
type was removed from the schema. Type listings are not used for it.

**The pass.** It runs hourly, plus immediately after a target change is detected:
- It pages every shard of `byHead` and merges (folding first) every asset that is not current
  under the active `targetKey`, and is not blocked under that same target. A view marked
  `evicted` whose evicted fields the active schema defines is re-folded from its ledger first.
- Its checkpoint names the target it was computed for. A target change discards the checkpoint
  and starts over.
- An asset that fails is left for the next pass, which re-enumerates everything. The cursor never
  makes skipping permanent.
- A pass is recorded **complete** for a target only when a full enumeration finds no stale,
  unblocked asset. Passes continue hourly after completion, so a straggler published by an
  old-version function after a deploy is caught within the hour.
- It is time-budgeted with shard rotation, like the archiver's sweep (ADR-0011).

**The window.** Until the pass completes, assets differ in which rules merged them, and each
current record's provenance says which. The merge's pointer checks guarantee that nothing
publishes under rules that were replaced while it ran.

### 7. The change log is belief history

Each published merge whose logical content differs from the current record it read appends a
change-log entry. The entry holds the field-level diffs, the selecting occurrence and rule, and
the merge generation. Its keys derive from the committed merge generation, so two merges can
never write the same entry.

A diff larger than one item is split into at most three parts. Beyond that, the entry records
the changed field names only, with a `truncated` flag.

The change log records **what Muster believed, and when**. That includes beliefs a later late
arrival corrected, which is exactly what "why did we believe X in January" asks. It is not a
deterministic projection, so a rebuild does not regenerate it. A rebuild appends one `rebuilt`
entry per asset instead. It is retained indefinitely and covered by backups. An evidence-only
restore loses it, and the restore runbook says so.

Determinism is asserted on the **logical content** of views and current records: attributes,
provenance and quality. Housekeeping fields are excluded: versions, generations, `updatedAt`, the
pending attributes, and `evicted`. A property test checks that random permutations of the same
observations, folded and merged under fixed rules, produce identical logical content.

### 8. Merge semantics

- **Source priority.** A field's `sourcePriority` list ranks first, in order. Next comes the
  source's `defaultPriority`, where a **higher number wins** (default 100, range 0 to 1000). Then
  the later observation by the 3.2 ordering, then `sourceId` in byte order.
- **`authoritative_only`.** The eligible sources are the field's `authoritativeSources` **plus**
  any source whose registration at `Reg` lists the field in `authoritativeFields`. Values from
  other sources are recorded as conflicts. Registration authority has no other effect in this
  version.
- **Manual overrides** do not exist until Phase 3. The merge receives an empty list, so
  `manual_then_precedence` behaves as `precedence`.
- **Explicit null** from a source is a value, "this is empty", and it competes like any other.
- **Schema `default`** applies only when no eligible source supplies the field. Its provenance is
  `{default: true, rule: "default:<field>", schemaRevision}`.
- **Removed fields.** Fields removed from the schema leave the current record but stay in views
  (within the size budget) and in observations.
- **Provenance** names the occurrence `(sourceId, observationId, instance, receivedAt)`, the rule,
  `schemaRevision` and `schemaVersion`, `Reg`, `sourceConfigHash`, and `mergeEngineVersion`.
- **Artifacts.** The current record lists the views' artifact references, de-duplicated by
  SHA-256, sorted by SHA-256 then URI, and capped at 50.
- **Findings** are recomputed in full by every merge into one item per asset, `FINDING#<assetId>`
  / `CURRENT`, written in the merge transaction:
  - `conflict`: per field, at most 3 candidates, sorted by the merge's own ranking;
  - `field-retracted`: per source and field;
  - `completeness`: required fields missing after merge;
  - `record-too-large`.

  The fields are sorted by name. If the item would exceed 350 KB, entries are dropped from the
  end and an overflow count is kept. A finding absent from the latest merge is closed by
  omission. Duplicate detection, freshness and stale-source findings are later batches.

### 9. Evidence reaches S3 from the committed item

Decisions are committed to DynamoDB first, inside the transaction that justifies them. They are
then archived to `decisions/<sourceId>/<observationId>/<instance>/<seq>.json`, with each id
encoded as a single path component, using `If-None-Match`.
- On `409`, retry with backoff.
- On `412`, read the existing object and compare. A difference is never overwritten; it is
  counted and alarmed.
- Then remove `archivePending` and set `archivedAt`, by an update that IAM limits to those
  attributes.

The decision's `archivePending = Dxx` and top-level `receivedAt` put it in the `byArchivePending`
index until then, so the sweep confirms any decision whose worker died after the commit.
Decisions never get `ttl`.

This is the order ingestion already uses for observations: the committed item first, the archive
copied from it, and nothing may expire before its archive is confirmed. Data-model section 1's
"written to S3 … before any projection derived from it" is amended to say so.

### 10. Roles

All grants use `ForAllValues:StringLike` on `dynamodb:LeadingKeys`. Writes that occur only inside
transactions are also conditioned on `dynamodb:EnclosingOperation = TransactWriteItems`, so they
cannot be made standalone.

**Worker: observations table**
- **Reads:** `GetItem` on `SRC#*`; `Query` and `GetItem` on `OBS#*`; `Query` on
  `index/byArchivePending`.
- **Transaction only:** `PutItem` on `OBS#*`; `DeleteItem` on `TODO#*`.
- **Standalone:**
  - `DeleteItem` on `TODO#*`, for exact-occurrence clean-up;
  - `UpdateItem` on `OBS#*`, limited by `dynamodb:Attributes` to `pk`, `sk`, `archivePending`
    and `archivedAt`, with `ReturnValues` `NONE`.
- No update or delete on `SRC#*`. INV-D1 is unchanged.

**Worker: inventory table**
- **Reads:** `GetItem` and `Query` on `ASSET#*`, `ID#*`, `TYPE#*` and `PENDING#*`; `Query` on
  `index/byHead` and `index/byProjectPending`.
- **Transaction only:** `PutItem`, `UpdateItem` and `ConditionCheckItem` on `ASSET#*`, `ID#*`,
  `TYPE#*` and `PENDING#*`.
- **Standalone:** `DeleteItem` on `PENDING#*` only, for garbage collection.

**Worker: control table**
- **Strong reads:** `GetItem` on `SCHEMA` and `SOURCEREGISTRY`; `Query` on `SOURCE#*`.
- **Transaction only:** `ConditionCheckItem` on `SCHEMA` and `SOURCEREGISTRY`; `PutItem` on
  `REVIEW#*` and `FINDING#*`.
- **Standalone:** `GetItem` and `PutItem` on `SWEEP#process`.

**Worker: S3 and KMS**
- `PutObject` on `decisions/*`, only with `s3:if-none-match: *`.
- `GetObject` on `decisions/*` and `observations/*`, plus `ListBucket` on those prefixes.
- The four named KMS actions on the customer-managed key, when one is configured.

**Ingest role.** It is narrowed from today's table-wide grant to exactly what it uses:
- `PutItem` on `SRC#*` and `TODO#*`, transaction only;
- `PutItem` on `BATCH#*`;
- `GetItem` on `SRC#*`.

**What stays out of the worker's reach.** IAM cannot require a write's condition expression; the
code supplies those conditions, and tests prove it. Because `LeadingKeys` cannot see sort keys,
anything the worker must never write lives under its own partition prefix:
- to-dos under `TODO#`;
- pending markers under `PENDING#`;
- manual overrides (Phase 3) under `MANUAL#<assetId>`, instead of the data model's
  `ASSET#<id>` / `MANUAL#<field>`.

**Live verification.** A script like `verify-archiver-iam.sh` proves:
- every standalone write to `ASSET#`, `ID#`, `TYPE#`, `OBS#` decisions, `REVIEW#` and `FINDING#`
  is denied;
- every update or delete of `SRC#` is denied;
- deletes outside `TODO#` and `PENDING#` are denied;
- control writes outside the listed prefixes are denied;
- S3 overwrites of decisions are denied;
- the permitted transactions succeed;
- the ingest role can no longer write outside its three prefixes.

### 11. Triggers and operations

**Stream.** A second event source mapping on the observations stream, filtered to `INSERT` of
`SRC#` / `OBS#` items. It reports partial batch failures and bisects on error. A failed record is
logged and left to the sweep. The stream now has two readers; a third consumer needs a different
fan-out.

**Sweep.** It runs every 15 minutes, time-budgeted, checkpointed, and with shard rotation as in
ADR-0011. Each run uses a fixed cutoff of 15 minutes before the run started, and covers:
- to-dos (`T` shards) received before the cutoff;
- unconfirmed decision archives (`D` shards);
- assets whose `projectPendingAt` is before the cutoff, through a new sparse index
  `byProjectPending` (`projectPendingShard`, `projectPendingAt`).

`projectPendingAt` is set with `if_not_exists`, so continuous traffic cannot keep an old dirty
asset looking young. It is removed only by a merge transaction that commits for the exact
generation it read. Overlapping runs are safe, because every step is conditional.

**Re-merge pass**, as in section 6.

**Metrics** (EMF, namespace `Muster/Processing`):
- resolutions by outcome;
- parked backlog;
- retries;
- failures;
- archive mismatches;
- oldest to-do age;
- oldest pending-projection age;
- blocked merges;
- re-merge pass completion.

**Alarms:**
- oldest to-do age;
- oldest pending-projection age;
- archive mismatches;
- failures;
- re-merge incomplete for more than 24 hours.

**Gate.** Processing is deployed only when `processing.enabled` is true. Configuration validation
allows that only for environment `dev` or `test` until the rebuild (section 12) ships, so no
deployment holds projections it cannot rebuild.

### 12. Rebuild

`rebuild` regenerates every projection from evidence (INV-D2). It works into an empty inventory
table, with the control table and the evidence bucket as inputs.

1. **Identity state.**
   - Enumerate the current decisions: the highest sequence per occurrence, from the hot
     observations table, or from `decisions/` in S3 when the table was not restored.
   - Apply each assigned decision's identity effects in `decidedAt` order: the head, with
     `assetType` from the decision's observation; the ledger entry; the claims (owner and raw
     spellings); the weak lookups and guards; the type listing.
   - Recreate review items from parked decisions.
   - Because the original decisions were mutually consistent, no claim can conflict.
2. **Projection.** For every head, fold every source from its ledger and merge under the active
   rules. This is the same code as section 5, with `F = 0`.
3. **Change log.** Each asset gets one `rebuilt` entry. Generations restart: they are
   housekeeping, not content.

The rebuild is checkpointed and resumable, and a script drives it as with the legacy conversion.
A test restores a synthetic deployment from evidence alone and compares the logical content of
every view and current record with the original's. That is the Phase 2 acceptance check in
data-model section 9.

### 13. Cost

Prices are us-east-1 on-demand list prices, as used in ADR-0011: $0.625 per million write units
and $0.125 per million read units. Transactional writes count double, and GSI writes are
included.

| | Typical observation | Worst case |
|---|---|---|
| Shape | 5 KB current record, one source, three identifiers | Every item at its size bound |
| DynamoDB writes | About 70 WRU: transactional ingest of the observation and to-do; the decision; view, merge and housekeeping; three GSI entries | About 2,500 WRU: a 352 KB view write and a 380 KB current record, both transactional, plus the record's full copy in the `byFreshness` index |
| DynamoDB reads | About 15 RRU | |
| S3 | One PUT | |
| Approximate cost | About $45 per million observations, including Lambda | About $1.60 per thousand observations |

Canceled transactions consume capacity too. Contention adds cost in proportion to how often
workers collide on one asset.

**Example.** 10,000 assets reported hourly by three snapshot sources is about 22 million
observations a month, roughly $1,000 a month. Most of that is rewriting the current record and
its `byFreshness` copy for `lastObservedAt`. Moving freshness attributes to the head is a measured
follow-up.

**Fixed cost.** The re-merge pass reads every head's index entry hourly: about 300 RRU per 100,000
assets per pass. Metrics and alarms add about $3 a month.

The implementing work measures consumed capacity in dev and reports it.

## Alternatives considered

- **Resolve under the active schema.** Today's correlation rules apply to a backlog. But the
  decision would need to condition on the active pointer, and resolution would no longer follow
  the frozen interpretation every other step uses. Rejected; a correction to correlation rules is
  applied by steward review or a rebuild, both of which are explicit.
- **Assignment first in S3 as the linearization point.** A decision committed in S3 can fail to
  obtain its claims in DynamoDB, which strands evidence that the projection cannot honor.
  Rejected.
- **A per-asset lock or lease.** It is simpler to reason about. But it outlives a crashed holder
  until timeout, and it does not serialize resolution across assets. Rejected.
- **Forbid weak-only automatic matches.** It needs no guards, but every hostname-only system
  would wait for a person. Rejected; guards make it safe.
- **A deterministic change log rewritten by late arrivals.** Rewriting "what we believed"
  destroys the answer the log exists for. Rejected.
- **Field indexes now.** They make every merge transaction larger before anything reads them.
  Deferred to the read API.
- **An S3 on-failure destination and dead-letter redrive.** Superseded by to-dos. Recovery no
  longer depends on keeping copies of failed stream payloads, which would be confidential
  observation content.
- **Enumerate assets through type listings.** Querying a listing needs its type name, and assets
  of a type removed from the schema would be missed. Rejected for the `byHead` index.

## Consequences

**Data-model amendments,** made in the implementing work:
- assignments become decisions keyed by occurrence;
- references and provenance carry `instance` and `receivedAt`;
- new items: to-do, head, ledger, pending, guard and findings;
- new indexes: `byHead` and `byProjectPending`;
- claims and lookups carry raw spellings;
- manual overrides move to `MANUAL#<assetId>`;
- section 1's evidence-ordering sentence changes;
- deferred: IDENT items, field indexes, `IDXSTAT` and the identifiers summary;
- the change log is reclassified as belief history;
- the retention table's assignment row becomes decisions.

**Behavior changes:**
- ingestion writes the observation and its to-do in one transaction, and rejects more than 24
  identifiers per observation;
- processing is dev- and test-only until the rebuild ships.

**Security.**
- A new worker role writes the inventory table and decision, review and finding items, with
  transaction-fenced grants.
- The ingest role is **narrowed**.
- INV-D1 is unchanged.

**Delivery.** One approved batch, in two pull requests:
1. The pipeline, sections 1 to 11, with processing gated to dev and test.
2. The rebuild and its restore test, which lifts the gate.

**Out of scope:**
- the read API and masking (ADR-0012, ADR-0015);
- steward decisions, manual overrides, merge and split (Phase 3);
- identifier lifecycle;
- duplicate detection;
- freshness and source health.

**Verification**, in the implementing work.
- Unit tests of resolution, fold and merge, including the permutation property test.
- Store tests of every transaction shape and cancellation path.
- Live dev tests of what a fake cannot model:
  - **Duplicate delivery and lost responses:** concurrent deliveries of one occurrence; a lost
    transaction response.
  - **Occurrences:** a reused key after expiry; an expired, archive-only occurrence.
  - **Resolution races:** new-asset races with and without strong identifiers; weak races on a
    non-winning rule; candidate overflow; a partial multi-claim conflict.
  - **Projection:** one asset from two stream shards; pending and view result sets over 1 MB;
    equal `observedAt` values across pages; concurrent merges at the same `viewsVersion`; a stale
    oversize writer.
  - **Re-merge:** a target change during a pass; a transient per-asset failure; a removed asset
    type.
  - **Recovery:** backfill racing a decision; decision-archive crash recovery through the real
    index.
  - **Boundaries:** S3 `409` and `412` (matching and differing); the exact action and item-size
    limits.
- The live IAM script, including the index grants.
- `make smoke`, extended:
  - two sources reporting one asset;
  - precedence and provenance;
  - retraction;
  - a late arrival compared with an in-order baseline;
  - a parked observation;
  - a replayed worker invocation.
