# ADR-0017: The processing pipeline: resolution, source views, merge, and recovery

**Status:** Proposed
**Date:** 2026-10-03

## Context

Ingestion stores each accepted observation as immutable evidence (INV-D1) and the archiver
confirms its S3 copy before it may expire (ADR-0011). Nothing yet turns observations into assets.
`docs/design/data-model.md` describes the intended pipeline: resolve each observation to an asset
(match, new, or ambiguous), fold it into that source's view of the asset, merge the views into
the current record with provenance, and keep every projection rebuildable from evidence.

A first build plan for this pipeline was reviewed by Codex on 2026-10-03 and found unsafe in
twelve places. The ones that shape this record:

- Writes that claim identifiers or create assets happened before the assignment that justifies
  them, so a crash could leave orphan assets or claims no rebuild could reproduce.
- Assignment keys contained a processing timestamp, so two deliveries of one stream record could
  both create an assignment.
- `(sourceId, observationId)` keys are reused after the hot copy expires (ADR-0011's `instance`
  exists for this), and the plan ignored it.
- Weak-identifier matches were not serialized, so two workers could each auto-match against a
  state that was ambiguous by the time both committed.
- Late arrivals re-folded from the `byAsset` index, which is eventually consistent and so cannot
  prove the fold input is complete.
- Transaction sizes exceeded DynamoDB's limits of 100 items and 4 MB.
- Re-merge after a rules change and a recovery path for observations the stream never delivered
  were deferred, which left quiet assets on stale rules and dropped observations unprocessed.
- Change logs depended on worker interleaving, so the same evidence could yield different
  histories.

Facts that constrain the design:
- Stream records last 24 hours and may be delivered more than once.
- DynamoDB transactions span tables in one account and region, take at most 100 actions on
  distinct items and 4 MB, and authorize each action under its own IAM action (`PutItem`,
  `UpdateItem`, `DeleteItem`, `ConditionCheckItem`).
- GSI reads are eventually consistent.
- At most two readers per stream shard are recommended; the archiver is one.
- IAM `dynamodb:LeadingKeys` constrains partition keys, not sort keys.
- The stored observation already carries normalized, namespaced identifiers with their strength,
  the effective mode and scope, `schemaVersion`, the numeric `schemaRevision` that validated it,
  and the source registry version (`shared/src/observation/validate.ts`).
- The schema compiler rejects correlation rules below the confidence threshold, so "a match
  below threshold" cannot occur at runtime.

## Decision

### 1. Occurrences, not just keys

An **occurrence** is `(sourceId, observationId, instance)`, where `instance` is the ULID ingestion
writes beside the evidence (ADR-0011). Every record this pipeline writes about an observation
names the occurrence. A worker always reads the observation item strongly and treats an
`instance` different from the one it was asked to process as a stale request: the replacement
has its own work item. When the hot copy has expired, the occurrence is read from its S3 archive,
which lives under its own received date (ADR-0011), so a reused key never stands in for an older
occurrence.

### 2. A durable to-do item per occurrence, written by ingestion

Ingestion writes a small **to-do** item, `TODO#<sourceId>#<observationId>` / `<instance>`, before
it writes the observation item. Written first, an observation can never exist without one; a
crash between the two leaves an orphan to-do whose instance matches no observation, which the
worker deletes. The to-do carries `archivePending = Txx` (a shard label `T00` to `T15`) and
`receivedAt`, so it appears in the existing sparse `byArchivePending` index under shards the
archiver never reads (it reads `P00` to `P15`).

The stream is the fast path. The to-do index is the guarantee: a scheduled **sweep** processes
every to-do older than 15 minutes. A stream record that fails, is discarded, or expires costs
latency, never correctness, and no dead-letter redrive is needed for safety. This mirrors
ADR-0011's stream-plus-sweep design.

The ingest role gains `PutItem` on the `TODO#` partition prefix. Cost: one small write per
observation, plus its index entry.

### 3. One decision per occurrence, committed atomically with every identity change

The resolver's outcome is a **decision** item in the observations table:
`OBS#<sourceId>#<observationId>` / `DEC#<instance>#0001`. `kind` is `assigned` (with `assetId`
and the rule) or `parked` (with the candidate assets and the rule that matched each). The key is
fixed per occurrence. A later steward decision (Phase 3) writes `#0002` and marks `#0001`
superseded; this worker never supersedes. The decision replaces the data model's assignment item
and is evidence.

Resolution reads strongly (claims by `GetItem`, weak lookups by consistent `Query`) and then
commits **one transaction** that both records the decision and makes every identity change it
implies:

- `Put` the decision, condition `attribute_not_exists(pk)`. This is the occurrence's single
  linearization point: a second delivery fails here, rereads the decision, and continues from it.
- `ConditionCheck` the observation item: `instance = :instance`.
- `Delete` the to-do.
- For an **assigned** decision:
  - **Asset head.** `Update` the small head item `ASSET#<id>` / `HEAD`, setting
    `assignGen = :g + 1` with the condition `assignGen = :g` (for a new asset, `Put` the head
    with the condition `attribute_not_exists`). It also sets `projectPending` (see 5).
  - **Ledger.** `Put` the ledger entry `ASSET#<id>` /
    `LEDGER#<sourceId>#<observedAt>#<receivedAt>#<observationId>#<instance>`, with `gen = :g + 1`.
  - **Pending marker.** `Put` the pending marker `PENDING#<id>` / `<gen>`.
  - **Strong claims.** For every strong identifier on the observation, the claim
    `ID#<type>#<namespace>#<normalized>` / `CLAIM`. If it was absent when read, `Put` it with the
    condition `attribute_not_exists`. If it was already this asset's, `ConditionCheck`
    `assetId = :asset`.
  - **Weak identifiers.** For every weak identifier the asset does not already hold: `Put` the
    lookup `ID#…` / `ASSET#<id>`, and `Update` that value's **guard** `ID#…` / `GUARD`
    (`generation + 1`, conditioned on the generation read).
  - **Guard checks.** For every weak identifier that a deciding rule used, `ConditionCheck` its
    guard's generation, so a weak value that gained an asset since it was read aborts the commit.
  - **Type listing.** For a new asset, `Put` the type listing `TYPE#<assetType>` /
    `ASSET#<id>`.
- For a **parked** decision: `Put` the review item in the control table, keyed from the frozen
  `receivedAt` and a review id derived from the occurrence, with the condition
  `attribute_not_exists`. No asset is written.

On cancellation the worker reads the cancellation reasons:
- The decision exists: done; continue from it.
- The instance changed: the request was stale.
- A claim, guard, or head condition failed: re-resolve against the fresh state, up to five
  times.
- Exhausted retries, throttling, or an unknown cause: fail the attempt, leaving the to-do for
  the sweep.

**Contention is never classified as ambiguity.** Only a resolution outcome parks an observation.

### 4. Resolution rules, exactly

For the observation's asset type, every correlation rule that applies to the type and whose
identifier types are all present on the observation yields a candidate set:

- The **intersection**, over the rule's identifier types, of the assets holding that value.
- A strong value is held by its claim's owner, or by no asset.
- A weak value is held by its lookup items. A consistent query reads at most 26 of them; more
  than 25 makes that rule's result ambiguous.
- `match: exact` additionally requires the stored raw value to equal the observation's raw value.

The candidates are the union of every rule's set **plus the owner of every strong identifier the
observation carries**, whether or not a rule names that type. An existing strong claim is
mandatory identity evidence.

| Candidates | Outcome |
|---|---|
| none | **new** |
| exactly one, of the observation's asset type | **match** (the rule recorded is the first rule, in configured order, that produced it, or `strong-claim:<type>`) |
| two or more, or one of a different asset type | **parked** |

Consequences:
- A strong identifier owned by asset B on an observation that otherwise matches asset A parks
  it. Muster never moves a claim and never merges assets automatically (INV-D4).
- Rules whose identifiers are all weak (the example schema's `fqdn-only`) may match
  automatically, serialized by the guards in 3.
- Weak lookups are not retired in this version. A weak value that moves between assets
  accumulates holders, so weak-only rules park more over time. That is the safe direction:
  identifier lifecycle (validity windows, retirement) is a follow-up that can only reduce parking.
- Ingestion rejects an observation with more than **24 identifiers**, which bounds the decision
  transaction at 56 actions (8 fixed, plus at most 2 per weak identifier).

### 5. Projecting an asset: source views first, then merge

Projection is idempotent and always works from what is committed, never from the triggering
event:

1. **Fold each source with pending work.**
   - Read the head strongly (`assignGen = G`, `viewsVersion = V`) and the asset's pending markers
     with a consistent query.
   - For each source with pending entries newer than its view's `appliedGen`:
     - If every new entry sorts after the view's `appliedThrough` tuple, apply them in order
       (incremental).
     - Otherwise re-fold the source from its ledger: a consistent query of
       `LEDGER#<sourceId>#`, paginated, restricted to `gen <= G`.
   - Ledger order is the observation ordering of data-model 3.2: `(observedAt, receivedAt,
     observationId)` compared on their stored, key-encoded forms, then `instance`.
   - The ledger is written in the same transaction as each decision, so a consistent read of it
     is complete up to `G`. The `byAsset` index is never used for correctness.
   - Each observation is applied under its own frozen mode and scope. It is read from the
     observation item when its `instance` matches, otherwise from the S3 archive.
   - Write each view (`ASSET#<id>` / `SRC#<sourceId>`, with `appliedThrough`, `appliedGen` and a
     `version`) in its own transaction with the head: `ADD viewsVersion 1`. Each view is
     conditioned on the version that was read.
   - Fold progress is therefore durable even if the merge that follows is refused.
2. **Merge** (data-model 5): a pure function of the views, the rules, and an evaluation time
   passed in.
   - Read the head (`viewsVersion = V`) and every view with a consistent query.
   - Read the rules: the active schema revision `R`, and the source registry at the current
     registry version `Reg`, reconstructed from immutable history. For each source, that is its
     latest `SOURCE#<id>` / `V#…` copy at or before `Reg`.
   - Then commit one transaction:
     - `Update` the head, setting `mergedViewsVersion = V` and `mergedUnder = {R, Reg,
       mergeEngineVersion}`, with the condition `viewsVersion = V`. It removes `projectPending`
       only if `assignGen` still equals the `G` read.
     - `Put` the current record.
     - `Put` at most three change-log items (see 7).
     - `Put` the asset's findings item (see 8).
     - `ConditionCheck` the control table's active schema pointer (`= R`) and registry pointer
       (`= Reg`), so a merge never publishes under rules that are no longer active.
   - Size bound: about 8 actions and under 2 MB.
3. **Garbage-collect** pending markers that every view has consumed.

Field-index items, index statistics (`IDXSTAT`) and the query planner are **not** written by this
pipeline yet. They arrive with the read API, which needs them, and are filled in by a re-merge
pass (section 6). Adding a projection is a merge-engine version change.

If the current record would exceed 380 KB (measured with the repository's DynamoDB item-size
estimator), the merge writes no current record. Instead, in one transaction, it writes the
`record-too-large` finding and sets `mergeBlocked` on the head for that `(V, R, Reg)`, so the
sweep does not retry until the views or the rules change.

### 6. Re-merge after a rules change

A schema activation or a source registry change makes every asset's `mergedUnder` stale.

A scheduled **re-merge pass** detects that the active `(R, Reg, mergeEngineVersion)` differs from
the last completed pass's target. It then pages through every `TYPE#<assetType>` listing and
merges each asset whose `mergedUnder` differs. It is checkpointed and time-budgeted, with
per-type rotation, like the archiver's sweep (ADR-0011).

Until the pass completes, assets differ in which rules merged them. Each current record's
provenance says which. The condition checks in 5.2 guarantee that no merge publishes under rules
that were replaced while it ran. A bounded window of mixed versions is the accepted cost; there
is no global lock.

### 7. The change log is belief history

Each published merge whose logical content differs from the previous current record appends a
change-log entry: field-level diffs, the selecting observation and rule, and the head generation.
Diffs larger than one item are split into numbered parts, at most three.

The change log records **what Muster believed, and when**. That includes beliefs a later late
arrival corrected, which is exactly what "why did we believe X in January" asks. It is therefore
not a deterministic projection. Two different arrival orders legitimately yield different change
logs and the same current record. A rebuild does not regenerate it. A rebuild appends one
`rebuilt` entry per asset instead.

The change log is retained indefinitely in the inventory table and covered by point-in-time
recovery and backups. An evidence-only restore (data-model 9) loses it, and the restore runbook
says so.

Determinism is asserted on the **logical content** of source views and current records:
attributes, provenance, identifiers summary and quality. It excludes housekeeping fields
(`version`, generations, `updatedAt`, `projectPending`). A property test checks that random
permutations of the same observations produce identical logical content.

### 8. Merge semantics settled

- **Source priority.** A field's `sourcePriority` list ranks first, in order. Then the source's
  `defaultPriority`, where a **higher number wins** (default 100, range 0 to 1000). Then the
  later observation by the 3.2 ordering. Then `sourceId` in byte order.
- **`authoritative_only`.** The eligible sources are the field's `authoritativeSources` **plus**
  any source whose registration (at `Reg`) lists the field in `authoritativeFields`. Other
  sources' values are recorded as conflicts. Registration authority has no effect under the
  other strategies in this version.
- **Manual overrides** do not exist until Phase 3. The merge receives an empty list, so
  `manual_then_precedence` behaves as `precedence`.
- **Explicit null** from a source is a value: "the source asserts this is empty". It competes
  like any other value.
- **Schema `default`** applies only when no eligible source supplies the field at all. Its
  provenance is `{default: true, rule: "default:<field>", schemaRevision}`.
- **Fields removed from the schema** leave the current record but remain in source views and
  observations. A later schema that restores them restores the values.
- **Artifacts.** The current record lists the union of artifact references from the views,
  de-duplicated by SHA-256 and capped at 50.
- **Findings** are recomputed in full by every merge and written as one item per asset,
  `FINDING#<assetId>` / `CURRENT`, in the merge transaction, so no stale writer can overwrite a
  newer set:
  - `conflict`: per field, at most 10 candidate values with their sources;
  - `field-retracted`: per source and field;
  - `completeness`: required fields missing after merge;
  - `record-too-large`.

  A finding absent from the latest merge is closed by omission. Duplicate detection, freshness and
  stale-source findings are later batches.

### 9. Evidence reaches S3 from the committed item

Decisions are written to DynamoDB first, inside the transaction that justifies them. They are
then archived to `decisions/<sourceId>/<observationId>/<instance>/<seq>.json`, with each id
encoded as a single path component, using `If-None-Match`.
- On `412`, the worker compares the existing object with the item. A difference is never
  overwritten; it is alarmed.
- The decision carries `archivePending = Dxx` until confirmed. The worker then removes it with
  an update limited by IAM to `archivePending` and `archivedAt`. The sweep confirms stragglers.
- Decisions are never given `ttl`; they are retained indefinitely.

This is the order ingestion already uses for observations: committed item first, archive copied
from it, and nothing may expire before its archive is confirmed. Data-model section 1's "written
to S3 … before any projection derived from it" is amended to say that.

### 10. The worker's role

**Observations table**
- `GetItem` and `ConditionCheckItem` on `SRC#*`.
- `Query` (base table) and `PutItem` on `OBS#*`.
- `UpdateItem` on `OBS#*`, limited by `dynamodb:Attributes` to `pk`, `sk`, `archivePending` and
  `archivedAt`, with `ReturnValues` `NONE`.
- `DeleteItem` on `TODO#*` only.
- `Query` on `index/byArchivePending`, for the `T` and `D` shards.
- No `UpdateItem` or `DeleteItem` on `SRC#*`. INV-D1 is unchanged.

**Inventory table**
- `GetItem`, `Query`, `PutItem`, `UpdateItem` and `ConditionCheckItem` on `ASSET#*`, `ID#*`,
  `TYPE#*` and `PENDING#*`.
- `DeleteItem` on `PENDING#*` only.

**Control table**
- `GetItem` on `SCHEMA` and `SOURCEREGISTRY`.
- `Query` on `SOURCE#*`.
- `ConditionCheckItem` on `SCHEMA` and `SOURCEREGISTRY`.
- `PutItem` on `REVIEW#*` and `FINDING#*`.
- `GetItem` and `PutItem` on `SWEEP#process`.

**S3 and KMS**
- `PutObject` on `decisions/*`, only with `s3:if-none-match: *`.
- `GetObject` on `decisions/*` and `observations/*`, with `ListBucket` on those prefixes.
- The four named KMS actions on the customer-managed key, when one is configured.

Transaction components are authorized as their underlying actions (there is no
`TransactWriteItems` IAM action). IAM cannot require a write's condition expression. The code
supplies those conditions, and tests prove it.

Because `LeadingKeys` cannot see sort keys, anything this role must never write lives under its
own partition prefix:
- to-dos under `TODO#`, not under `OBS#`, where decisions live;
- pending markers under `PENDING#`, not under `ASSET#`.

**Manual overrides (Phase 3) move to their own partition, `MANUAL#<assetId>`.** The worker's
`PutItem` on `ASSET#*` must not reach steward evidence. This amends the data model's
`ASSET#<id>` / `MANUAL#<field>` key.

A live verification script, like `verify-archiver-iam.sh`, proves the denials:
- updating or deleting any `SRC#` item;
- deleting a decision, a claim, a view, the current record, or a type listing;
- writing control items outside `REVIEW#`, `FINDING#` and `SWEEP#process`;
- overwriting an S3 decision.

### 11. Triggers and operations

**Triggers**
- **Stream.** A second event source mapping on the observations stream, filtered to `INSERT` of
  `SRC#` / `OBS#` items, with partial-batch failure reporting and bisect on error. A failed record
  is logged and left to the sweep. This makes two stream readers. A third consumer needs a
  different fan-out, decided then.
- **Sweep.** A schedule, every 15 minutes by default, processes:
  - to-dos (`T` shards) older than 15 minutes;
  - unconfirmed decision archives (`D` shards);
  - assets whose head carries `projectPending` for more than 15 minutes, found through a new
    sparse index `byProjectPending` on the inventory table.

  Time-budgeted and checkpointed, with shard rotation, as in ADR-0011.
- **Re-merge pass** (section 6), on the same schedule.

**Metrics and alarms** (EMF, `Muster/Processing`)
- Resolutions by outcome.
- Parked backlog.
- Retries.
- Failures.
- Archive mismatches.
- Oldest to-do age.
- Re-merge pass completion.
- Alarms on the oldest to-do age, archive mismatches and failures.

**Upgrade.** A one-time backfill writes a to-do for every stored observation that has no
decision. It uses a temporary function with `Scan`, on the pattern of ADR-0011's legacy
conversion.

### 12. Cost

The figures below use on-demand prices, with transactional writes counted double.

| Case | Write units | Read units | Other | Approximate cost |
|---|---|---|---|---|
| Typical observation (5 KB current record, one source, a few identifiers) | about 50 | about 10 | one S3 PUT | about $40 per million observations, including Lambda |
| Worst case (380 KB current record, many identifiers) | about 1,000 | not estimated | none | about $0.65 per thousand observations |

**Example scale.** 10,000 assets each reported hourly by three snapshot sources is about
22 million observations a month, roughly $850 a month. Most of that is rewriting the current
record for `lastObservedAt`. Moving freshness attributes from the current record to the small
head item is a measured follow-up.

**Fixed cost.** Metrics and alarms add about $2 a month.

The implementing PR measures consumed capacity in dev and reports it.

## Alternatives considered

- **Assignment first in S3 as the linearization point.** S3's write-once makes a decision
  durable, but a decision committed in S3 can then fail to obtain its claims in DynamoDB, which
  strands evidence that the projection cannot honor. Rejected for a DynamoDB transaction that
  commits the decision and its identity effects together.
- **A per-asset lock or lease** serializing all work on an asset. It is simpler to reason
  about. But a lease outlives a crashed holder until it times out, and it still does not
  serialize resolution across assets (weak values, new assets). Rejected for conditional writes
  on the head, claims, and guards.
- **Forbid weak-only automatic matches.** It needs no guards. But many environments have
  nothing but hostnames and addresses for some systems, and every such observation would wait
  for a person. Rejected; guards make it safe.
- **A deterministic change log rewritten by late arrivals.** It is reproducible by a rebuild,
  but rewriting "what we believed" destroys the answer to the question the change log exists
  for. Rejected.
- **Field indexes in this pipeline now.** The data model writes them in the merge transaction.
  Deferring them keeps every merge transaction small until the read API needs them, and a
  re-merge pass fills them in. Accepted deferral.
- **An S3 on-failure destination and dead-letter redrive** as the recovery path. Superseded by
  the to-do index. Recovery no longer depends on keeping failed stream payloads, which would be
  copies of confidential observation content.

## Consequences

- **Data-model amendments,** made in the implementing PR:
  - assignments become decisions keyed by occurrence (`DEC#<instance>#<seq>`);
  - the to-do, head, ledger, pending, guard and findings items, and the `byProjectPending` index,
    are added;
  - manual overrides move to `MANUAL#<assetId>`;
  - the evidence-ordering sentence in section 1 changes;
  - IDENT items, field indexes and `IDXSTAT` are deferred;
  - the change log is reclassified as belief history;
  - the retention table's assignment row becomes decisions.
- **Behavior changes:**
  - ingestion rejects more than 24 identifiers in one observation;
  - ingestion writes one extra small item per observation.
- **Security:** a new role with write access to the inventory table and to decision and review
  items. No existing permission widens, except the ingest role's `PutItem` on `TODO#`. INV-D1 is
  unchanged.
- **Out of scope, and why it is safe to defer:**
  - the read API and masking (ADR-0012, ADR-0015);
  - steward decisions, manual overrides and merge/split (Phase 3);
  - identifier lifecycle;
  - duplicate detection;
  - freshness and source health;
  - the full `rebuild` command.

  The rebuild is the same fold and merge run over every ledger, after the ledgers are regenerated
  from decisions. This pipeline's projections are rebuildable by construction, and the command
  that drives it is its own batch.
- **Verification**, in the implementing PR:
  - unit tests of resolution, fold and merge, including the permutation property test;
  - store tests of every transaction shape and cancellation path;
  - live dev tests of the races a fake cannot model:
    - concurrent deliveries of one occurrence;
    - a reused key after expiry;
    - new-asset races with and without strong identifiers;
    - weak-value races;
    - a partial multi-claim conflict;
    - one asset from two stream shards;
    - equal `observedAt` values across pages;
    - S3 `412` with matching and differing content;
    - the exact 100-action and item-size boundaries;
  - the live IAM script;
  - `make smoke` extended with two sources reporting one asset, precedence, provenance,
    retraction, a late arrival compared against an in-order baseline, a parked observation, and a
    replayed worker invocation.
