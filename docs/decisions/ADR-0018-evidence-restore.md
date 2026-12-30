# ADR-0018: Restoring from evidence after losing tables

**Status:** Accepted (2026-10-19); section 8's figures put in context by ADR-0019 (2026-10-24)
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
(section 10), and the control table's point-in-time backups.

The restore comes down to four questions, which this record answers:

1. **Which S3 objects describe occurrences Muster really accepted?**
2. **What must the restored tables hold**, so ingestion's duplicate check, the worker, the
   archiver and the review queue behave correctly afterwards?
3. **What happens to work decided but not yet archived** when the tables were lost?
4. **How long does it take, and what does it cost?** At the scale ADR-0017 costs (10,000 assets,
   three hourly sources, about 260 million decisions a year), anything done one item at a time
   takes months.

Facts that constrain the design:

- **Point-in-time recovery** restores a DynamoDB table to any second in the last 35 days, always
  into a **new** table, without the original's TTL setting, stream, point-in-time recovery,
  deletion protection, tags or policies. A stack must adopt it or copy its data into a table it
  owns. A recovery can take hours.
- **CloudFormation exports** cannot change while another stack imports them (PR 1c moved the
  inventory table to name references for this reason). Two stacks consume the observations
  table's stream through an export today.
- **S3** returns 1,000 keys per list request, and serves each object request in tens of
  milliseconds, so throughput comes from many requests in flight, not from one fast loop.
  Occurrence objects are grouped by received date and source
  (`observations/<date>/<sourceId>/…`), so they can be enumerated in parallel.
- **The observation key excludes the occurrence.** `SRC#<sourceId>` / `OBS#<observationId>` holds
  one occurrence at a time; a later occurrence of the same observation id reuses the key after the
  earlier item expired.
- **DynamoDB on-demand** tables can be created with **warm throughput**: write units per second
  they absorb at once, by default up to 40,000 per table. A global secondary index has its own.

## Decision

### 1. What the evidence guarantees (question 1)

**Every occurrence object is an accepted occurrence.** Ingestion commits the observation item and
its to-do in one transaction, and writes the occurrence object only afterwards, from the same
values (`backend/src/ingest/service.ts`). A failed transaction writes no object. A resubmission
that finds the item committed repairs the object from the committed item, never from the request.
The archiver also writes objects only from committed items. This record makes that an invariant,
**INV-D7** (Consequences).

**Every acknowledged observation is in S3.** Ingestion answers "accepted" or "duplicate" only
after the object write (or the repair) succeeded. An observation Muster acknowledged survives the
loss of every table; one whose request failed was not acknowledged, and the collector retries it.

**Decisions have a recovery point.** A decision is copied to S3 after it commits, so a loss can
take decisions that committed but were not yet copied. ADR-0017 section 10 sets the objective at
about 15 minutes, which the decision-archive sweep provides (built 2026-11-02, #75). Section 4
says what happens to those occurrences.

**Lost for good:** batch receipts (`BATCH#`, a write-only audit record nobody reads; the raw
request bodies stay in S3 under `raw/`), and anything else that lives only in a lost table.

### 2. One path: every restore replaces all three tables

Restoring only the lost table would mean reconciling the survivors with the evidence: a surviving
observations table can hold a committed decision that never reached S3, whose to-do was deleted
in the same transaction; a surviving control table can hold a review whose decision was lost.
Every such state is a special case, and special cases are where the earlier design failed.

So **every evidence restore fills fresh generations of all three tables**, whichever was lost,
and the operator switches to them together:

- the **observations** generation is rebuilt from S3 (section 5);
- the **control** generation is copied from a point-in-time recovery of the control table, or
  from the live table when it survived (section 3), with the reconciliation of section 4;
- the **inventory** generation is rebuilt from the decisions, as the repair rebuild does.

The surviving tables are retained, untouched, until the operator verifies the result. Anything
in a surviving table that the evidence does not hold (such as a decision that never reached S3)
is reported, not used.

**Generations and names.** `observations.tableGeneration` and `control.tableGeneration` join
`inventory.tableGeneration`, each with a `retainedGenerations` list. Names become
`<prefix>-<env>-observations-g<N>` and `<prefix>-<env>-control-g<N>`; generation 1 keeps today's
names, so existing deployments do not change. No stack imports a table through an export any
more: names and ARNs come from configuration, and the observations table's stream ARN, which
cannot be derived from its name, is published by the storage stack in an SSM parameter
(`/<prefix>/<env>/observations/g<N>/stream-arn`) and read by the processing and archive stacks as
a deploy-time dynamic reference, which does not lock the value the way an export does. Existing
deployments move off the exports in PR 1c's two-step order.

### 3. The control table: copy, never adopt

The control table holds configuration (sources, schemas, registry history, collectors) and
workflow state (reviews, audit). It is small, and its backup is the only copy of what it holds.

`scripts/restore.sh` builds the fresh control generation by copying, with the **operator's**
credentials:
- **lost or damaged:** recover it with point-in-time recovery into a scratch table
  (`<prefix>-<env>-control-recovery-<runId>`) at a moment the operator chooses (default: the
  latest restorable second), and copy from there;
- **intact:** copy from the live table, whose writes are frozen (section 5).

The copy takes every item unchanged, except the open reviews section 4 sets aside, and verifies
each copied item against its source by a canonical digest; the set-aside items are listed with
their reason. The scratch table is deleted only when the operator confirms the restore.

Copying instead of adopting keeps every table owned by its stack, with its TTL, point-in-time
recovery, deletion protection, tags and indexes set by code, not by a runbook step.

**The control table may be behind the evidence.** The configuration check (section 5, phase 1)
refuses a control copy older than any schema revision or registry version the evidence names,
and says to choose a later recovery point.

### 4. Lost decisions are decided again (question 3)

An occurrence with an occurrence object but no decision object is **undecided** after a restore,
whether it was never decided or its decision was lost before reaching S3. It gets a to-do, and the
worker decides it after the switch, against the restored identity state. The decision can differ
from the lost one, and an asset the lost decision created gets a new ID if nothing else
referenced it. Muster still never merges two existing assets: evidence that now points at two
assets is parked for a person (INV-D4).

**Reviews.** The worker treats "a review exists, the decision does not" as corruption (ADR-0017
section 3). So the control copy sets aside every **open** review whose occurrence is undecided:
the evidence pass (phase 2) classifies every occurrence before the control copy (phase 3). If the
occurrence parks again, the worker writes a fresh review at the same deterministic key. A parked
decision whose review is missing from the copy gets its review written (phase 3). Steward actions
on reviews arrive in Phase 3, which must revisit this rule (section 10).

### 5. The restore procedure

The restore uses the rebuild runner of ADR-0017 section 13, in a **restore mode**, driven by
`scripts/restore.sh`. It exists only while `rebuild.enabled` is set, its role trusts only Lambda
for that function, and nothing in Muster may invoke it.

**Two pause switches.** `maintenance.ingestion` makes the ingest routes answer `503` with
`Retry-After`; `maintenance.configuration` does the same for every administration write. Reads
keep working. Collectors retry, as they do for any `503`. They are separate because ingestion can
resume long before configuration may change: the inventory phases check the pointers they started
with, so configuration stays frozen until the switch.

**Procedure.**
1. **Freeze.** Deploy with both pause switches on and `processing.paused`. Wait out the ingest
   and admin functions' timeouts and the 15-minute quiesce.
2. **Fresh tables.** Deploy fresh generations of all three tables and the runner in
   **observations stage**. The fresh observations table and its indexes are warmed to the
   estimate's throughput (section 8) only when the operator asks (`--prewarm`, section 11) and a
   cold table would add more than an hour.
3. **Observations stage:** phases 1 to 3 below.
4. **Resume ingestion.** Deploy with the fresh observations **and control** generations live,
   `maintenance.ingestion` off (`maintenance.configuration` stays on), and the runner in
   **inventory stage**. Ingestion needs control (collectors, sources, schema, source health), so
   both go live together. Configuration refuses observations-stage grants on a live generation,
   so from this deploy on the runner holds no observation or control writes at all (section 7).
5. **Inventory stage:** phases 4 and 5.
6. **Switch.** Deploy with the fresh inventory generation live, `maintenance.configuration` off,
   `processing.paused` false and `rebuild.enabled` false. The
   worker decides the restore's to-dos and anything ingested since step 4. The fresh observations
   table has a new stream; its to-do inserts older than the stream's 24 hours are found by the
   to-do sweep (section 10).

**Phases.** As in the repair rebuild, each phase is checkpointed and finishes before the next
starts, every write is idempotent, a **stop** needs an operator and nothing is ever guessed, and a
**report** does not stop the run.

1. **Configuration check.** As ADR-0017 section 13 phase 1, against the control copy's source.
2. **Evidence pass.** One pass over every occurrence, enumerated from `observations/` by date and
   source, in parallel. For each occurrence:
   - read and validate its object with the one stored-observation validator at its frozen schema
     revision and registry version, **including** the identifier checks deferred from PR 1b
     (re-deriving field namespaces and re-running format patterns, review finding 1b-06 on #43):
     this is evidence entering Muster with no decision to pin it. An object at the wrong key, or
     failing validation, stops the restore;
   - read its decision at the deterministic key (`decisions/auto/…`); not-found means undecided.
     Validate a decision and check it against the occurrence by `evidenceDigest`; a mismatch stops
     the restore;
   - **the hot slot:** if the occurrence is hot (`hotUntil` after the restore's cutoff), write its
     observation item back exactly as ingestion wrote it, marked archived (`archivedAt`,
     `ttl = hotUntil`, no `archivePending`), as a standalone conditional put. At most one
     occurrence per observation key can be hot, since a key is reused only after its item
     expired, which is after its `hotUntil`; a second one finds the slot taken by different
     content, and the restore stops;
   - **to-do:** if it is undecided, write its to-do, whether or not it holds the hot slot. The
     worker reads an occurrence from its hot item when the instance matches and otherwise from
     its S3 object (section 6), so a to-do never depends on the hot slot;
   - **decision item:** if its decision is still hot (the decision's own `hotUntil` after the
     cutoff), write the decision item back, marked archived;
   - record whether it is undecided, or parked, in the run's per-shard results, for phase 3.

   Every write is conditioned on the key being absent. When the key is present, the runner reads
   it back and compares it with what it would have written: identical means an earlier attempt
   wrote it; anything else stops the restore. Nothing else writes these tables: ingestion is
   paused until this stage ends.

   Alongside the pass, and finishing before phase 3, list `decisions/auto/` by source and confirm
   every decision object has its occurrence object. One without stops the restore: its identity
   cannot be applied without its evidence. This listing cannot be split finely, and it runs on one
   shard before that shard's own share, so at scale it is on the critical path (section 8).
3. **Control.** The control copy of section 3, setting aside open reviews of occurrences the
   evidence pass found undecided; then a review written for every parked decision whose review is
   missing, under the same conditional, compare-on-retry rule.
4. **Inventory.** ADR-0017 section 13 phases 4, 7 and 9 into the fresh inventory table: identity,
   views and publish, from the decisions the evidence pass validated.
5. **Verify.** Every occurrence ends with exactly one of a decision or a to-do (counting to-dos
   ingestion created since step 4); every assigned decision's asset has a head and a current
   record; and the schema and registry pointers still equal the ones the run started with. Then
   the counts and reports are printed.

### 6. The worker reads archived occurrences

The worker today loads an occurrence only from its hot item and refuses one that has expired or
been replaced by a later occurrence of the same key (`backend/src/processing/load.ts`). After a
restore, an undecided occurrence can be in either state; in normal operation, a to-do that waited
longer than the hot window can too. So the worker gains the repair rebuild's archive path: when
the hot item is missing or holds another instance, it reads the occurrence object at its
deterministic key, with the 1 MiB read bound, strict decoding, the canonical-form and format
checks, and the full validation of phase 2 (including the identifier checks of review finding
1b-06 on #43). The worker's role gains `GetObject` on `observations/` and `ListBucket` on that
prefix, so a missing object answers not-found rather than denied.

### 7. Roles

The rebuild runner's role gains, only in restore mode:
- **observations stage**, on the fresh observations generation: standalone `PutItem` on `SRC#*`,
  `DECAUTO#*` and `TODO#*`, and `GetItem` on all three, all with
  `ReturnValues` `NONE`; and on the fresh control generation, `GetItem` and transaction-only
  `PutItem` on `REVIEW#*`. Configuration refuses this stage when the observations or control
  generation it names is live or retained.
- **inventory stage**: the repair rebuild's grants against the fresh inventory generation, and
  reads of the fresh observations and control generations. No observation or control writes.

No grant names a live table while it can write it, and the runner never writes S3. The control
copy runs with the operator's credentials, so the runner never holds write access to
configuration beyond reviews.

### 8. Throughput, time and cost (question 4)

> **In context (ADR-0019, 2026-10-24).** The "year-one example" below is ADR-0017's hourly one:
> 10,000 assets, three sources, every hour. Its 290 million occurrences are 400 days of it (365
> days is about 263 million). Muster plans for daily reporting, a twenty-fourth of that. At 2,000
> assets with two sources, daily, a year's evidence is about 1.5 million occurrences: a restore of
> about $17, with an evidence pass of about an hour against cold tables, and a decision listing
> of minutes. The rates measured below come from dev's synthetic set of about 21,000 occurrences
> and are planning inputs: at larger sizes the restore is limited by the fresh tables' write
> capacity, as this section shows, and actual speed depends on item sizes and how evenly the work
> divides between shards.

**Parallel shards.** Both the restore and the repair rebuild run as **N shards** (default 32,
`rebuild.shards`, at most 256), invoked concurrently by `restore.sh` or `rebuild.sh`. Work splits
into units well below source level: occurrence enumeration by (date, source) prefix, about 1,200
units a year at the example scale; per-asset phases by the hash of the asset ID. Each shard keeps
up to 32 items of work in flight (16 until the profile below): the evidence pass starts both
archive reads of an occurrence at once, so up to 64 requests. In a repair rebuild that is twice the
earlier read load on the live tables, while ingestion runs. A shard takes units by hash, the run's checkpoint holds one position
per shard, and a phase ends when every shard has finished it. Identity writes from different
shards can meet on one claim or lookup, so they become compare-and-swap writes on the holder's
version, retried on conflict, instead of PR 1c's plain puts; a claim held by another asset still
stops the run. The runner's reserved concurrency becomes `rebuild.shards`.

**Original estimate**, superseded for time by the rate measured below (its costs stand, since
they count requests and writes, not hours), at the ADR-0017 example after a year (about 290 million occurrences, 260 million
decisions), with 32 shards, 16 requests in flight each (about 500 at once, so roughly 15,000 S3
requests a second at 30 ms each), and tables warmed to 40,000 write units a second:

| Phase | Work | Time | Cost |
|---|---|---|---|
| 2: evidence pass: 550 million S3 GETs; 290 million hot items (standalone puts: 5 base write units each, 5 more in `bySourceTime`); about 260 million decision items still hot, and to-dos | One pass; reads and writes proceed together, each occurrence written as soon as it is read | About 12 hours: the reads (about 10 hours at 15,000 a second) and the base-table writes (about 11 hours at 40,000 write units a second) overlap | About $2,200 |
| 3: control copy, missing reviews | Small | Minutes | A few dollars |
| 4: identity, views, publish (reads every occurrence again while folding) | ADR-0017 section 14 | About 20 hours | About $1,000 |
| Lambda, 32 shards | | | Under $100 |
| **Total** | | **About a day and a half** | **About $3,300** |

**Ingestion is paused** for phases 1 to 3. This estimate put that at about 12 hours at this scale;
at the rate first measured below it took about five days, and after the profile below about a day. The inventory stage
runs with ingestion back on. A smaller deployment scales down in proportion. These were estimates;
the implementing PR measured dev and reports the rate per shard.

**First measured** (2026-10-20, `make smoke-restore` on dev's synthetic data set, 21,462
occurrences, 4 shards): the evidence pass ran at **about 20 occurrences a second per shard**
(271 seconds), and the inventory stage took 519 seconds. That is roughly a twelfth of the rate the
estimate above assumes (16 requests in flight at 30 ms each, about 240 occurrences a second per
shard). Taken at face value, the year-one example's evidence pass would take about five days at 32
shards, not 12 hours, all of it with ingestion paused. What the rate is and is not:

- **It is wall-clock time for the stage**, from the runner's first round to the stage's end, so it
  includes cold starts, the wait at each round for every shard to return, and uneven shares. The
  dev set is small (each shard handled about 16 units of a few hundred objects), so these weigh
  more than they would at scale. The runner now records each phase's working time, the sum over
  its shards and the slowest one (`activeMs` in the run's checkpoint), and `make smoke-restore`
  prints them, so the next run can tell working time from waiting. It also records every phase's
  requests by kind, how many and their summed time (`calls`), and prints them with how many requests
  a shard had in flight on average, so the time can be split by where it went.
- **The 240 a second assumed every one of the 16 slots kept an S3 read in flight.** Each
  occurrence in fact waits in turn on its S3 read, a query for its source's registration (not
  cached between occurrences), its decision read, and two conditional writes. Caching the
  registrations is the clearest speed-up. Batching the writes is not, since a batch write cannot
  carry the condition each write depends on.
- **More shards help only up to 32.** `rebuild.sh` invokes at most 32 at once from the operator's
  machine, so a larger `rebuild.shards` runs in turns and adds no speed.
- **One shard also lists every decision archive** (the orphan check of section 5's evidence pass) before its
  own share. At the year-one example that is about 260,000 list requests one after another,
  several hours on that shard alone.

**Profiled** (2026-10-22 and 23, `make smoke-restore`, the same data set and 4 shards, each run
13 of 13 checks with the restored tables equal to the live ones). The runner now records each
phase's requests by kind, and the shards' working time:

| Run | Change | Evidence pass, per shard while working | S3 read | Requests in flight |
|---|---|---|---|---|
| 1 | none (as first measured) | 75 occurrences a second | 70 ms | 14 of 16 |
| 2 | both archives of an occurrence read at once; registrations kept once found | 88 | 90 ms | 21 |
| 3 | 32 items of work in flight per shard; runner memory 1 GB to 2 GB; connections for all of them | 162 | 88 ms | 38 |

- **Where the time went** (run 1): 75% in S3 reads, two per occurrence one after the other at
  about 70 ms each; 17% in the conditional puts; 8% in registration lookups, not cached between
  occurrences (schema revisions already were). Waiting for a page's slowest key mattered little:
  14 of 16 slots were busy on average.
- **Registrations are kept** by source and version once found at exactly that version, which an
  occurrence's registration must be. A version's copy is written once, conditioned on absence, and
  never changes. Any other answer is asked again, since evidence naming a version ahead of the
  registry could otherwise keep an older answer for a version written later.
- **More in flight needed more memory.** In run 2 every request took longer as more were in flight
  (puts 16 to 30 ms), the sign of a runner short of processor rather than of AWS slowing down; a
  Lambda's processor share grows with its memory. In run 3 the request times held while twice as
  many ran, and the rate nearly doubled. Both changed together, so the run does not show which
  mattered more; doubling the memory about halves the time, so the Lambda cost barely moves.
- **What it means at the year-one example**: at 162 a second per shard and 32 shards, the
  evidence pass's reads take about 16 hours, and its writes, at 10 write units an occurrence
  against 40,000 warmed, about 20. Ahead of its own share, one shard also lists every decision
  archive, about 260,000 list requests at about 120 ms each, some 8 hours. So ingestion would be
  paused for about a day, not five. Splitting that listing across shards is the next speed-up,
  deferred by ADR-0019 section 4 until a deployment holds about 30 million decision archives: at
  daily reporting the listing takes minutes. Source prefixes alone would not split it well, since
  a deployment may have only a few sources and collectors' observation ids often share a prefix.
- **The wall-clock rate** in dev rose from 23 to 48 occurrences a second per shard; the rest of
  the wall-clock time is the rounds between invocations and cold starts, which do not grow with
  the data.

`restore.sh` estimates from 150 occurrences a second per shard, the working rate measured with
some margin, with at most 32 shards counted. With the faster runner, a large restore run with
`--prewarm` pre-warms the fresh tables to the 40,000 write units it can use (a one-time charge of about $94 at the
us-east-1 rate) instead of about 7,000.

`restore.sh` prints its estimate before writing anything, from the bucket's object count, and
above `rebuild.confirmAboveUsd` requires `--confirm`.

### 9. Tests and the smoke cycle

**Acceptance test.** A synthetic deployment is processed by the real pipeline, then every table is
"lost" and restored from the evidence alone. The test compares, logically, every projection (as
the repair rebuild's test does), the observations table's hot items, decision items and to-dos,
and the control copy. It exercises: a reused key whose earlier occurrence is undecided and
archive-only while the later holds the hot slot; archive-only occurrences; a decision committed
but never archived (re-decided); an occurrence never decided; a blocked asset; an open review left
by a lost decision, with the control table intact and with it recovered; a control table behind
the evidence (stops); a tampered occurrence object (stops); a decision object without its
occurrence (stops); two shards meeting on one claim; a retried evidence-pass write; a resubmitted
observation after the restore, refused as a duplicate.

**Smoke.** `make smoke-restore` runs the whole cycle in dev or test and discards it: freeze, fresh
generations, control copy from a point-in-time recovery, restore, compare with the live tables,
then redeploy the original configuration and check every temporary resource is gone. It pauses
ingestion, so it is separate from `make smoke`.

### 10. Revisit when

- **Steward decisions and manual values (Phase 3)** live in tables this restore regenerates or
  copies; the restore must carry them, and the review rule of section 4 changes.
- **Change history and findings** have only the inventory table's backups as their copy; whether
  to copy them from a point-in-time recovery of the inventory table is decided with the change log.
  Decided on 2026-11-03 with the change log (#76): **not in that batch.** A restore's publish
  writes one `restore` entry per asset, the first of its history, saying earlier history was not
  carried over, and the comparison (`compare-cli.ts --restore`) counts the original's history
  instead of comparing it. Copying it from a point-in-time recovery is #102. Findings are not
  built yet.
- **The decision-archive sweep** must exist before the 15-minute recovery point holds outside dev.
  Done on 2026-11-02 (#75): it copies what the stream did not, every 5 minutes, and keeps running
  through the freeze, so the drain waits for it (section 11).
- **The to-do sweep** must exist before a restore whose inventory stage takes longer than a day.
  Done on 2026-10-31 (#74): it decides restored to-dos whose stream records are gone, and
  `scripts/restore.sh` waits out a sweep run started before the freeze, as it does the re-merge
  pass's.
- **The decision listing** (section 5) is split across shards when a deployment holds about 30
  million decision archives, where it passes an hour (ADR-0019 section 4).
- **Pre-warming** (section 8) becomes the operator's choice rather than automatic, so a small
  deployment is not charged about $94 to save an hour (ADR-0019 section 4). Done on 2026-10-25:
  `restore.sh --prewarm` (section 11).

### 11. As built (2026-10-20)

The restore engine follows sections 3 to 7 with these differences, each a routine consequence of
the runner holding no grant on a live table in the observations stage:

- **The control copy comes first.** Section 5 ran it as phase 3, after the evidence pass, but
  phase 1 needs configuration to read and the run needs somewhere to keep its checkpoint, and
  the only control table the runner may touch is the fresh one. So `restore.sh` copies control
  before the run starts, and the runner's configuration phase refuses to start without the
  copy's marker (`REBUILD#<runId>` / `CONTROLCOPY`). The run's checkpoints live in the fresh
  control generation throughout, which becomes live in the inventory stage.
- **The run claims its target in the inventory stage (added 2026-12-30).** As in a repair
  (ADR-0017 section 13), one run owns the inventory generation it fills. The observations stage has
  no grant on that table, so it creates the run's record unclaimed; the first invocation of the
  inventory stage turns exactly that record into a claimed one and creates the owner item, in one
  transaction. The receipt is `claim.json` in the restore's state folder. At the end the runner is
  stopped, and the rebuilt table is proven on its own, without the original.
- **An earlier restore's copy markers are not copied (added 2026-12-30).** `CONTROLCOPY` and
  `CONTROLCOPY-STARTED` say that a copy was made into the table they are in. Carried into another
  table, they would vouch for a copy that was never made there. The runs' records are kept.
- **Which reviews are set aside.** The copy cannot wait for the evidence pass, so it sets aside
  every open review whose occurrence has no decision archive at its deterministic key, which is
  the evidence pass's own test for "undecided", plus any open review that names no occurrence.
  If the evidence is bad, the evidence pass stops anyway and nothing goes live.
- **Missing reviews are written in the evidence pass**, as each parked decision is read, under
  the same conditional, compare-on-retry rule. A review already in the copy, in any state, is
  kept.
- **Grants beyond section 7's list**, all on the fresh control generation only: reads of the
  schema and registry pointers and the source registrations (`SCHEMA`, `SOURCEREGISTRY`,
  `SOURCE#`), and the run's own `REBUILD#` checkpoint. The observations-stage puts are standalone
  by IAM condition (`dynamodb:EnclosingOperation` must be absent).
- **`archivedAt` on a restored item is the run's cutoff**, so a retried write compares identical.
  An item hot but not yet archive-confirmed when the tables were lost comes back marked archived,
  which is correct because its object exists.
- **Every day is enumerated**, not only those up to the cutoff, and an occurrence received after
  the cutoff stops the restore: it means ingestion was not paused.
- **The schema pointer is checked like the registry's.** The evidence pass stops when any
  occurrence names a schema revision later than the copy's active one, even if that revision's
  item is in the copy: publishing under the older revision would silently drop fields.
- **Verify** confirms: exactly the to-dos the restore wrote are there (each to-do received
  before the cutoff is checked against the evidence, its occurrence archive present and its
  decision archive absent, and their count must equal the undecided occurrences; to-dos ingested
  since are counted apart), no decision item is there that the restore did not write (one may
  have expired since, its ordinary end, with its decision in S3), no to-do has a decision item,
  every assigned decision has its ledger entry, every asset folded was published, and the
  pointers are the ones the run started with.
- **Stages are bound.** A run starts only in the observations stage; a runner deployed in one
  stage answers `awaiting` for the other's phases and writes nothing; and a run is bound to its
  mode and its fresh tables.
- **The originals are named.** `rebuild.restore` names the generations being replaced:
  configuration requires them live in the observations stage and retained in the inventory
  stage, so no restore deploy can delete them under `removalPolicy` destroy. The final switch
  deploy turns the rebuild off, so configuration no longer sees a restore there; keeping the
  originals retained through it is `restore.sh`'s job.
- **The control copy's destination is never typed.** It is the fresh control generation the
  deployment configuration names for the observations stage, refused when live or retained; and
  the copy writes nothing into a table that is not empty unless it holds this run's own started
  marker. Either way a live or retained control table is refused before any write.

**As built: the operator script** (`scripts/restore.sh`, `make smoke-restore`, `make seed-dev`):
- **One script drives the procedure.** It builds each stage's configuration from the
  deployment's own, so no operator edits one, shows each deploy's change preview and asks before
  it, and records each finished step so a re-run with the same run id resumes. A resumed run
  refuses a configuration that changed since it started, so its generations cannot move.
- **The stage order is enforced.** The inventory-stage deploy happens only once the runner's own
  status says the run is waiting for that stage, and the switch only once the run is done. The
  switch keeps the originals retained; removing them is the operator's later, separate deploy.
- **The freeze is quiet before the boundary.** After the freeze deploy the script waits out the
  worker's and the functions' timeouts, and only then records the recovery boundary the
  point-in-time copy must pass, so every change made before the freeze is in the copy. When the
  observations table survived, it then waits (bounded) for the archiver to confirm the
  observations, whose copies are already in S3, and counts the decisions the worker committed but
  never copied: those are not in the evidence, so the restore decides those occurrences again
  (section 4). *Since 2026-11-02 (#75)* it waits for those decisions too, within the same bound:
  the decision-archive sweep is not paused by the freeze and copies them. Then the
  observations-stage deploy stops that sweep until the switch, and the script waits 6 minutes
  after that change, then for its concurrency metric, before the control copy and the runner, so
  no decision copy lands while the runner lists and reads the evidence.
- **Nothing is frozen for a restore that cannot finish.** Every stage's configuration is checked
  with the deployment's own validator, and the control table's point-in-time recovery checked,
  before the freeze deploy. A deployment already under a maintenance pause is refused, so the
  switch never lifts a pause the operator set.
  *Since 2026-12-24 (#138, batch 4a)* the configuration must also be what is deployed: every stack
  with this installation's tags and settled, the same table generations with the same ones live,
  nothing paused (read from the two functions' settings and the processing stack), no runner, and
  every function on the live tables (read from the deployed templates). The fresh generations' numbers are chosen once, past every
  table that exists, and saved with the run.
- **Resume reconciles with what is deployed.** An inventory-stage or switch deploy that went
  through without its step being recorded is recognised (the deployed stage, or the fresh
  inventory live with the runner gone) and deployed again to finish, instead of refused.
  *Since 2026-12-24* the run records each deploy before it begins and once it is confirmed, with the ids of
  the stacks it began with. On resume, and again after the answer to each deploy's question, the
  storage, ingestion, archive and processing stacks must be those very stacks, at the recorded stage;
  only when a deploy was begun and not confirmed may each be, as a whole, at the one or the other,
  and none past the storage stack. Any other state is another deploy's, and stops the script.
- **A stop is told apart from an interruption.** *Since 2026-12-24* the script reads the run's own
  status when the runner fails: an interrupted run resumes with its run id, and a stopped one is
  reported as final, with the stage it stopped in. From the observations stage the operator can go
  back to the original tables in two deploys (the freeze configuration, then the original); from the
  inventory stage there is no way back yet.
- **The control copy's source** is a point-in-time recovery of the control table from a moment
  after the freeze, into a scratch table, or a table the operator recovered (`--control-source`)
  when the control table itself is gone. The scratch table is tagged with its run, since no stack
  owns it, and every exit that leaves it behind says so. *Since 2026-12-24* its name is random, and
  it is used or deleted only while its table id is the one in AWS's answer to the run's own request,
  an answer that must name the source and the second asked for (DynamoDB stops reporting those two
  once the recovery has finished; the id never changes). A request whose answer was lost proves
  nothing, so that table is reported and another made. DynamoDB cannot delete by table id, so a table swapped in between the last
  check and the delete would be deleted; the script compares the id in the delete's answer and says
  so.
- **Warm throughput is not the default** (the maintainer chose this on 2026-10-20). The script
  pre-warms the fresh observations table and its indexes only with `--prewarm` (since
  2026-10-25; before, automatically) and only when its estimate says a cold table would add more
  than an hour. Either way it prints the one-time cost and the hours saved; with `--prewarm` the
  cost counts toward `rebuild.confirmAboveUsd` (billed at the region's rate for one write capacity
  unit per unit of increase, per table and index). It pre-warms with
  `UpdateTable` after the deploy, so the table's template never carries a warm-throughput
  setting a later deploy would have to remove.
- **FIPS.** With `fipsEndpoints` set, every AWS call the script and the control copy make uses
  the FIPS endpoints.
- **The smoke** stops before the switch and keeps ingestion paused through the inventory stage
  too, so nothing lands in tables it discards; it cleans up only once the restore has begun to
  change something, and only over that run's own stages; it compares the restored observations (except
  `archivedAt`, and live items already expired by the cutoff) and inventory with the live ones,
  and measures the evidence pass's rate per shard on the permanent synthetic data set
  (`make seed-dev`, about 21,000 observations; the maintainer chose to keep it in dev).
  The first run's rate is in section 8: about 20 occurrences a second per shard, and what it
  does and does not show; so is the profile that raised it to about 160 while working.

## Alternatives considered

- **Restore table backups in place.** Rejected in ADR-0017 section 10: backups are not
  transaction-consistent.
- **Restore only the lost table.** Every surviving table would need reconciling with the evidence
  (a decision that never reached S3, a review without its decision). Replacing all three is one
  path, and the survivors stay retained for comparison.
- **Adopt the recovered control table into the stack** (`cdk import`). Every setting the recovery
  drops becomes a runbook step, and a failed import leaves the stack half-owning a table.
- **Rehydrate key stubs instead of whole hot items**, about ten times cheaper for the evidence pass. Every
  reader of an observation item would then need a "body is in S3" path for hot items too. Revisit
  if the ingestion pause at scale matters more.
- **Resume ingestion before the evidence pass**, accepting duplicates during the restore. It
  would shorten the ingestion pause to the control copy, but a resubmission could then race the
  pass for a hot slot, which the pass would have to resolve. Declined by the maintainer
  on 2026-10-19 (Consequences).
- **Deterministic asset IDs**, so a re-decided creation keeps its ID. It only matters within the
  recovery point, and a re-decision that comes out "new" while another asset already holds the
  derived ID needs its own conflict rule. Not worth it for a 15-minute window.
- **Enumerate decisions by listing**, instead of a read at each occurrence's deterministic key.
  Decision keys are grouped by source, so listing cannot be split finely enough to be fast; it is
  kept only for the orphan check alongside the evidence pass. It runs on one shard before that
  shard's own share, so at scale it is on the critical path (section 8).
- **DynamoDB import from S3** into new tables. Cheaper per gigabyte, but it creates the tables
  itself, outside the stack, from export-format files Muster does not write.

## Consequences

**Product decisions**, each accepted by the maintainer on 2026-10-19 as recommended:
- ingestion stays paused until the hot items are back, so duplicates are refused throughout
  (resuming early and accepting duplicates was declined). This was accepted when the pause was
  estimated at about 12 hours at the example scale; the first measured rate put it nearer five
  days, and the profile in section 8 brought it to about a day, so the decision is to be
  revisited before a deployment that size relies on this procedure;
- decisions lost within the recovery point are decided again and may come out differently, and an
  asset that only a lost decision created comes back with a new ID;
- `make smoke-restore` is a separate target, because it pauses ingestion.

**Behavior changes:**
- `maintenance.ingestion` and `maintenance.configuration` pause ingestion and administration
  writes;
- the observations and control tables gain generations; generation 1 keeps today's names;
- no stack imports another's table or stream through an export;
- the worker reads archived occurrences when the hot item is gone or replaced;
- stored observations read from S3 without a pinning decision get the full identifier checks
  (closes review finding 1b-06 on #43);
- the repair rebuild and the restore run in parallel shards, and identity writes become
  compare-and-swap.

**New invariant.** INV-D7: an occurrence object is written only after its occurrence committed,
and an observation is acknowledged only after its object exists. Enforced by ingestion's tests;
the restore depends on it.

**Security.** The runner gains writes on fresh observation and control generations only, in a
stage that configuration refuses once those generations are live; all are conditioned on absent
keys in code and checked on retry. The control copy runs with the operator's credentials. The
worker gains read access to occurrence objects. No role gains S3 writes. INV-D1 is unchanged: a
restored item is a new item in a new table, carrying the archived evidence unchanged.

**Timing.** The restore exists before any real data is loaded, as ADR-0017 requires.

**Out of scope:** cross-region recovery, recovery of the evidence bucket itself (its versioning
and the evidence copy of ADR-0020 cover that: `scripts/evidence-copy-back.sh` refills the bucket,
then this restore runs as usual), and steward state (Phase 3).
