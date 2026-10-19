# ADR-0018: Restoring from evidence after losing tables

**Status:** Proposed
**Date:** 2026-10-19

## Context

ADR-0017 built the processing pipeline and a **repair rebuild**: when projections are wrong but
the tables are intact, it regenerates the inventory into a fresh table. It left one recovery to
this record: getting Muster back after the **observations or control table is lost** (deleted,
corrupted by a bug, or unusable), using the evidence in S3.

ADR-0017 section 10 already decided the shape of the answer. Table backups are never put back
in place, because a backup is not transaction-consistent: it can hold half of a recent
transaction, an item marked archived whose S3 object is missing, or a to-do whose decision exists
only in S3. **Every recovery from lost tables is an evidence restore into fresh tables**, from the
S3 evidence plus a recovered control table. ADR-0017 also wrote every input this needs: the
version-2 occurrence object with its frozen hot window (section 1), every decision copied to S3
(section 10), and the control table's existing point-in-time backups.

A first design of this restore lived inside ADR-0017 for six review rounds, and each round found
new problems in it. They came down to four questions, which this record answers one by one:

1. **Which S3 objects describe occurrences Muster really accepted?** If an archive object could
   exist for an observation whose database write failed, a restore would resurrect it.
2. **What does a restored observations table have to hold**, so ingestion's duplicate check, the
   worker and the archiver behave correctly afterwards?
3. **What happens to work that was decided but not yet archived** when the tables were lost?
4. **How long does it take?** At the scale ADR-0017 costs (10,000 assets, three hourly sources,
   about 260 million decisions a year), anything done one item at a time takes months.

Facts that constrain the design:

- **Point-in-time recovery** restores a DynamoDB table to any second in the last 35 days, always
  into a **new** table. The new table does not get the original's TTL setting, stream,
  point-in-time recovery, deletion protection, tags or policies; those must be set again, and an
  infrastructure-as-code stack must adopt the table or copy its data into one it owns. A restore
  can take hours.
- **CloudFormation exports** cannot be changed or removed while another stack imports them
  (PR 1c moved the inventory table to name references for this reason). The observations table's
  stream is consumed by two other stacks today through an export.
- **S3 listing** returns 1,000 keys per request. Occurrence objects are grouped by received date
  (`observations/<date>/…`), decision objects by source (`decisions/auto/<sourceId>/…`), so both
  can be listed in parallel by prefix.
- **DynamoDB on-demand** tables scale with traffic; a new table can be created with **warm
  throughput** (write units per second it can absorb at once), which a restore needs.

## Decision

### 1. What the evidence guarantees (question 1)

**Every occurrence object is an accepted occurrence.** Ingestion commits the observation item and
its to-do in one transaction first, and writes the occurrence object only afterwards, from the
same values (`backend/src/ingest/service.ts`). A failed transaction writes no object. A
resubmission that finds the item already committed repairs the object from the committed item,
never from the new request. The archiver also writes objects only from committed items. So an
occurrence object exists only for an occurrence that was committed. This record makes that an
invariant (**INV-D7**, below): any change to ingestion that writes an occurrence object before
its commit is refused in review and by a test.

**Every acknowledged observation is in S3.** Ingestion answers "accepted" or "duplicate" only
after the object write (or the repair) succeeded. An observation Muster acknowledged therefore
survives the loss of every table. An observation whose request failed was not acknowledged; the
collector retries it.

**Decisions have a recovery point.** A decision is copied to S3 after it commits. A loss can
therefore take decisions that were committed but not yet copied. ADR-0017 section 10 states the
objective as about 15 minutes, which requires the decision-archive sweep (not built yet). Section
4 below says what happens to those occurrences.

**What is lost for good:** batch receipts (`BATCH#`, a write-only audit record nobody reads; the
raw request bodies stay in S3 under `raw/`), and anything else that lives only in a lost table.
Change history and findings do not exist yet; when they do, the inventory table's backups are
their only copy and this record must be revisited (section 11).

### 2. Every table has a generation, and every stack finds tables by name

The restore fills **fresh** tables and the operator switches to them, as the repair rebuild does
for inventory. So all three tables get a generation:

- `inventory.tableGeneration` exists (PR 1c);
- `observations.tableGeneration` and `control.tableGeneration` are added, with
  `retainedGenerations` lists like inventory's. Table names become
  `<prefix>-<env>-observations-g<N>` and `<prefix>-<env>-control-g<N>`. Generation 1 keeps
  today's names (`-observations`, `-control`), so existing deployments do not change.

No stack imports a table through a CloudFormation export any more:
- table names and ARNs are built from configuration (`inventoryTableName` and its two new
  siblings);
- the observations table's **stream ARN**, which cannot be derived from the name, is published
  by the storage stack in an SSM parameter (`/muster/<env>/observations/g<N>/stream-arn`) and
  read by the processing and archive stacks as a deploy-time dynamic reference. A dynamic
  reference does not lock the value the way an export does, so a switch is one ordinary deploy.

An upgrade moves existing deployments off the exports in the documented two-step order that
PR 1c used for inventory.

### 3. Recovering the control table: copy, never adopt

The control table holds configuration (sources, schemas, registry history, collectors) and
workflow state (reviews, audit). It is small, and it is the one table whose backup *is* the
recovery input, because nothing else records it.

When the control table is lost or damaged, `scripts/restore.sh`:
1. restores it with point-in-time recovery to a **scratch table**
   (`<prefix>-<env>-control-recovery-<runId>`), at a time the operator chooses: by default the
   latest restorable second;
2. copies every item into the fresh, stack-owned control generation, unchanged, with the
   operator's credentials;
3. compares item counts and a canonical digest of each item, and stops on any difference;
4. deletes the scratch table after the restore is verified (the operator confirms).

Copying instead of adopting keeps every table owned by its stack, with its TTL, point-in-time
recovery, deletion protection, tags and indexes set by code, not by a runbook. The control table
is small enough that the copy takes minutes.

When the control table is intact (only the observations table was lost), the restore uses it in
place and skips this step.

**The control table may be behind the evidence.** Its recovery point is the moment chosen in
step 1; S3 evidence continues to the moment of the loss. The configuration check (section 5,
phase 1) refuses a control table older than any schema revision or registry version the evidence
names, and says to choose a later recovery point.

### 4. Lost decisions are decided again (question 3)

An occurrence object without a decision object is **undecided** after a restore, whether it was
never decided or its decision was lost before it reached S3. The restore gives it a to-do, and
the worker decides it after the switch, against the restored identity state.

That decision can differ from the lost one. If the lost decision created asset A and a later,
archived decision also assigned A, A is restored from that later decision, and the occurrence
almost always matches A again through the same identifiers. If nothing else referenced A, the
occurrence creates a new asset. Muster still never merges two existing assets: an occurrence
whose evidence now points at two assets is parked for a person, as always (INV-D4).

**Asset IDs become deterministic,** so a re-decided "new asset" gets the same ID as before
whenever the outcome is again "new". `newAssetId` derives the ULID from the creating occurrence:
its time part is the occurrence's `receivedAt`, its random part the first 80 bits of the SHA-256
of the occurrence identity. IDs stay unique (one occurrence creates at most one asset), sortable,
and opaque (INV-D3). This changes PR 1b's worker; existing dev assets keep their IDs.

**Reviews left by lost decisions.** A recovered control table can hold an open review whose
parked decision was lost. The worker treats "review exists, decision does not" as corruption and
stops (ADR-0017 section 3), so the restore **does not copy** an open review whose occurrence is
undecided after the restore. It lists each one in its report and keeps it in the scratch table
until the operator deletes that. If the occurrence parks again, the worker writes a fresh review
at the same deterministic key. (Steward actions on reviews arrive in Phase 3; this rule must be
revisited then, section 11.)

### 5. The restore procedure

The restore uses the rebuild runner of ADR-0017 section 13, in a new **restore mode**, driven by
`scripts/restore.sh`. Like the repair rebuild, it exists only while `rebuild.enabled` is set, its
role trusts only Lambda for that function, and nothing in Muster may invoke it.

**Maintenance mode.** A new `maintenance` setting makes the ingest routes and every administration
write answer `503` with `Retry-After`, while reads keep working. Collectors retry, as they do for
any `503`. Administration writes are frozen because the restore checks the control table's
pointers at the end; a change in the middle would invalidate it.

**Procedure.**
1. **Freeze.** Deploy with `maintenance` on and `processing.paused` true. Wait out the ingest
   and admin functions' timeouts and the 15-minute quiesce.
2. **Fresh tables.** Deploy fresh generations of the lost tables (and always a fresh inventory
   generation), with warm throughput sized from the estimate (section 9), and the rebuild runner
   in restore mode.
3. **Control.** Recover and copy the control table (section 3), if it was lost.
4. **Run the phases below**, which `restore.sh` drives until done or stopped.
5. **Resume ingestion.** Deploy with `maintenance` off, pointed at the fresh observations table.
   This can happen as soon as phase 4 has finished (see section 6).
6. **Switch processing on** once phase 7 has finished: deploy with `processing.paused` false and
   `rebuild.enabled` false. The worker decides the to-dos the restore created, and anything
   ingested since step 5. The fresh observations table has a new stream, and the worker's stream
   mapping reads it from its oldest record; records older than the stream's 24 hours are gone, so
   a restore that takes longer than a day relies on the to-do sweep to find those to-dos
   (section 11).

**Phases.** As in the repair rebuild, each phase is checkpointed and finishes before the next
starts, every write is idempotent, a **stop** needs an operator and nothing is ever guessed, and
a **report** does not stop the run.

1. **Configuration check.** As ADR-0017 section 13 phase 1, against the recovered or live control
   table. A failure says which recovery point to choose instead.
2. **Enumerate occurrences.** List `observations/` by date prefix, in parallel. Read and validate
   every occurrence object with the one stored-observation validator, at its frozen schema
   revision and registry version, including the identifier checks deferred from PR 1b
   (re-deriving field namespaces and re-running format patterns, Codex finding 1b-06). This is
   the first time evidence enters Muster without a decision to pin it, so the full check applies.
   An object at the wrong key, or failing validation, **stops** the restore.
3. **Enumerate decisions.** List `decisions/auto/` by source prefix, in parallel. Validate each
   decision, and check it against its occurrence object by `evidenceDigest`. A decision whose
   occurrence object is missing, or whose digest differs, **stops** the restore. (Steward
   decisions join here in Phase 3.)
4. **Observations table.** Into the fresh observations table:
   - every occurrence still **hot** (`hotUntil` after the restore's cutoff) gets its observation
     item back, exactly as ingestion wrote it, marked archived (`archivedAt`, `ttl = hotUntil`,
     no `archivePending`), because its S3 copy is the source;
   - every **undecided** occurrence gets its to-do, in the same transaction as its item; an
     undecided occurrence that is no longer hot gets its item too, marked unarchived, so the
     archiver confirms it again and the worker can read it (it expires again after confirmation);
   - every decision still hot (its own `hotUntil` after the cutoff) gets its decision item back,
     marked archived, so the worker and the repair rebuild find what they would have found;
   - each write is conditioned on the key being absent. A key that is already present was written
     by ingestion after step 5 (or by an earlier attempt of this phase, with identical content),
     and is left alone.

   At most one occurrence per `(sourceId, observationId)` can be hot: a key is reused only after
   its item expired, which is after its `hotUntil`. Two hot occurrences of one key are reported,
   and the one received later wins the hot slot; the other stays archive-only.
5. **Reviews.** For every parked decision, the review item at its deterministic key must exist in
   the control table; a missing one is written, with the decision's candidates, under the same
   condition as the decision transaction. Open reviews whose occurrence is undecided were already
   left out of the copy (section 4) and are reported.
6. **Inventory.** ADR-0017 section 13 phases 4, 7 and 9 into the fresh inventory table: identity,
   views and publish, exactly as the repair rebuild does, from the decisions enumerated in
   phase 3.
7. **Verify.** Every occurrence ends with exactly one of a decision or a to-do; every assigned
   decision's asset has a head and a current record; the counts are reported.

### 6. Duplicate detection after a restore (question 2)

Ingestion refuses a re-sent observation while its item is hot. Phase 4 puts back every hot item,
so after the restore **duplicates are refused exactly as before the loss**.

During the restore it depends on timing. Ingestion resumes (step 5) only after phase 4 has put
the hot items back, so a resubmission is refused as a duplicate from the first moment ingestion
answers again. The trade-off is the length of the ingestion outage: phase 4 writes every hot
observation, which at the example scale is about 290 million items (section 9).

### 7. Throughput: the runner works in parallel shards (question 4)

The repair rebuild of PR 1c works through its input one item at a time, which suits dev and
would take months at the example scale. Both the restore and the repair rebuild therefore run as
**N parallel shards** (default 32, `rebuild.shards`, at most 256):

- `restore.sh` and `rebuild.sh` invoke the runner once per shard, concurrently, and keep each
  shard going until it is done; the run's checkpoint holds one position per shard, and a phase
  ends when every shard has finished it;
- listing phases split by S3 prefix (received dates for occurrences, sources for decisions); a
  shard takes the prefixes whose hash falls in its range;
- per-asset phases (views, publish) split by the hash of the asset ID; each shard pages the type
  listings and takes its own assets;
- identity writes from different shards can meet on one claim or lookup, so they become
  compare-and-swap writes on the holder's version, retried on conflict, instead of PR 1c's plain
  puts. A claim held by another asset still stops the run.

The runner's reserved concurrency becomes `rebuild.shards`. Throughput is then bounded by the
fresh tables' warm throughput and by S3, not by one function.

### 8. Roles

The rebuild runner's role, in restore mode, gains exactly:
- on the **fresh observations table**: transaction-only `PutItem` on `SRC#*` and `TODO#*`, and
  standalone `PutItem` on `DECAUTO#*`, each conditioned on the key being absent in code and with
  `ReturnValues` `NONE`; `GetItem` on the same prefixes;
- on the **fresh control table**: `GetItem` on `REVIEW#*` and transaction-only `PutItem` on
  `REVIEW#*`;
- on S3: `ListBucket` on `observations/` (it has it) and `GetObject` on `observations/` and
  `decisions/` (it has it). Still no S3 writes.

It still cannot write the live tables: the grants name only the fresh generations, which
configuration refuses to equal a live or retained one. The control-table copy (section 3) runs
with the operator's credentials, not the runner's, so the runner never holds write access to
configuration.

### 9. Cost and time

At the ADR-0017 example (10,000 assets, three hourly snapshot sources, a 400-day hot window), a
restore after a year of operation handles about 290 million occurrences and 260 million decisions.

| Step | Cost | Notes |
|---|---|---|
| S3 listing and reads: every occurrence and decision object once | About $220 | Small objects stay in S3 Standard (data-model 3.4): $0.40 per million GETs, $5 per million LISTs; large observations in Glacier Instant Retrieval add a retrieval charge |
| Observations table: 290 million hot items, with their `bySourceTime` copies (about 10 write units each) | About $1,800 | The dominant cost |
| Decision items still hot, to-dos | About $170 | |
| Inventory: identity, views, publish | About $900 | ADR-0017 section 14, unchanged |
| Lambda, 32 shards | Under $50 | |
| **Total** | **About $3,100** | Plus the control-table recovery, a few dollars |

`restore.sh` prints its own estimate before writing anything, from the bucket's object count, and
above `rebuild.confirmAboveUsd` requires `--confirm`.

**Time.** With 32 shards and the observations table warmed to 40,000 write units per second,
phase 4 takes about 20 hours, and ingestion is paused for that long; the whole restore takes about
a day and a half. A smaller deployment scales down in proportion: 1,000 assets with one hourly
source is about an hour. These are estimates; the implementing PR measures dev and reports the
rate per shard.

### 10. Tests and the smoke cycle

**Acceptance test.** A synthetic deployment is processed by the real pipeline, then every table is
"lost" and restored from the evidence alone. The test compares, logically:
- every projection, as the repair rebuild's acceptance test does;
- the observations table's hot items, decision items and to-dos;
- the copied control table.

It exercises: reused keys; archive-only occurrences; a decision committed but never archived (its
occurrence must be re-decided, with the same asset ID when the outcome is again "new"); an
occurrence never decided; a blocked asset; an open review left by a lost decision; a control table
behind the evidence (must stop); a tampered occurrence object (must stop); two shards meeting on
one claim; a resubmitted observation after the restore, refused as a duplicate.

**Smoke.** `make smoke-restore` runs the whole cycle in dev or test, discarding the result: freeze,
fresh generations of all three tables, control copy, restore, compare with the live tables, then
redeploy the original configuration and check every temporary resource is gone. It pauses
ingestion for the whole run, so it is a separate target, not part of `make smoke`.

### 11. Revisit when

- **Steward decisions and manual values (Phase 3)** live in tables this restore regenerates or
  copies; the restore must carry them, and the rule for reviews left by lost decisions changes.
- **Change history and findings** have only the inventory table's backups as their copy. The
  restore says so in its report; whether to copy them from a point-in-time recovery of the
  inventory table is decided with the change log.
- **The decision-archive sweep** must exist before the 15-minute recovery point holds outside dev.
- **The to-do sweep** must exist before a restore that takes longer than a day: the stream keeps
  the restore's to-do inserts for 24 hours only.

## Alternatives considered

- **Restore table backups in place.** Rejected in ADR-0017 section 10: backups are not
  transaction-consistent, and reconciling every partial state is where the earlier design failed.
- **Adopt the point-in-time-recovered control table into the stack** (`cdk import`). It works,
  but every setting the recovery drops (TTL, recovery, deletion protection, tags) becomes a runbook
  step, and an import that goes wrong leaves the stack half-owning a table. The table is small, so
  copying is cheaper than being clever.
- **Rehydrate only key stubs**, not whole observation items, to make phase 4 about ten times
  cheaper and faster. Every reader of an observation item (the worker, the archiver, the repair
  rebuild) would then need a "body is in S3" path, which reopens the boundary this record closes.
  Revisit if restore time at scale matters more than that.
- **Resume ingestion before phase 4**, accepting that a re-sent observation could be stored again
  as a new occurrence during the window. It shortens the outage from about 20 hours to the copy
  of the control table, at the cost of duplicates during the restore. Recorded as the maintainer's
  choice to make (Consequences).
- **DynamoDB import from S3** into a new table. Much cheaper per gigabyte, but it creates the
  table itself (outside the stack) from export-format files Muster does not write today.
- **S3 Inventory** for enumeration instead of listing. Daily, so the last day still needs listing;
  parallel listing by prefix is fast enough and needs no new infrastructure.
- **Keep random asset IDs.** Simpler, but a re-decided creation would always get a new ID, so any
  reference made outside Muster (a ticket, a spreadsheet) to that asset would break.

## Consequences

**Product decisions for the maintainer**, each with the recommendation above:
- ingestion stays paused until the hot items are back, so duplicates are refused throughout
  (about 20 hours at the example scale), rather than resuming early and accepting duplicates
  during the restore;
- decisions lost within the recovery point are decided again, and may come out differently;
- asset IDs become deterministic;
- `make smoke-restore` is a separate target, because it pauses ingestion.

**Behavior changes:**
- a `maintenance` setting pauses ingestion and administration writes;
- the observations and control tables gain generations; generation 1 keeps today's names;
- no stack imports another's table through an export; the stream ARN moves to SSM;
- the repair rebuild and the restore run in parallel shards; identity writes become
  compare-and-swap;
- new asset IDs are derived from the creating occurrence;
- stored observations read from S3 get the full identifier checks (closes Codex finding 1b-06).

**New invariant.** INV-D7: an occurrence object is written only after its occurrence committed,
and an observation is acknowledged only after its object exists. Enforced by ingestion's tests and
review; the restore depends on it.

**Security.** The runner gains writes on fresh observation and control generations only, all
conditioned on absent keys and transaction-fenced where the worker's are. The control-table copy
runs with the operator's credentials. No live table, and no S3 object, can be written by the
runner. INV-D1 is unchanged: a restored item is a new item in a new table, carrying the archived
evidence unchanged.

**Delivery.** One pull request after this record is accepted: the generations and name
references first (they unblock everything else), then maintenance mode, deterministic IDs, the
sharded runner, restore mode, `restore.sh`, the acceptance test and `make smoke-restore`. Before
any real data is loaded, as ADR-0017 required.

**Out of scope:** cross-region recovery (the evidence bucket and tables are in one region),
recovery of the evidence bucket itself (its versioning and the planned AWS Backup plan cover
that), and steward state (Phase 3).
