# ADR-0011: Confirmed archival governs observation expiry

**Status:** Accepted; amended by ADR-0017 (version-2 occurrence archive objects, `hotUntil`
frozen at ingestion and used as `ttl`, the pending-index query narrowed to `P` shards, and the
one-time legacy conversion of decision 5 removed, since ADR-0017 requires a fresh deployment)
**Date:** 2026-10-02

## Context

An observation is written to the observations table, then archived to S3 from the committed item
(data-model 3.4). Today ingestion stamps the DynamoDB expiry attribute (`ttl`, 400 days by
default) in the same write that creates the item, before the archive exists. If the archive write
fails and no collector resubmits, the only copy expires unarchived. That breaks the promise that
every observation reaches S3 before it can leave DynamoDB. This was finding H19 on PR #7. The
maintainer decided on 2026-09-21 that confirmed archival should govern expiry, and Codex then set
six requirements for the design (H19-1 to H19-6, recorded on PR #7). This ADR is that design.

Constraints that shape it: observations are immutable evidence (INV-D1); keys are reused once an
item expires, so a delayed worker must never act on a newer observation stored at the same key;
stream records last 24 hours; Lambda can deliver a stream record more than once; and the table
grows for 400 days, so anything that scans it is expensive.

## Decision

1. **Ingestion stops stamping `ttl`.** It writes two new housekeeping attributes instead, outside
   the `observation` evidence map:
   - `instance`: a fresh ULID per created item. It names this occurrence of the key, so a
     replacement written after expiry is distinguishable from the original.
   - `archivePending`: a shard label (`P00` to `P15`, from a hash of the observation id). It
     exists only until archival is confirmed, and it is the partition key of a **sparse index**
     (`byArchivePending`, sort key `receivedAt`, keys-only plus `instance`). Only unconfirmed
     observations are in that index, so finding them costs in proportion to the backlog, not the
     table.

   The ingest role is unchanged: conditional `PutItem` and `GetItem` only.

2. **One routine confirms an observation, and it is idempotent.** `confirmArchive(sourceId,
   observationId)`:
   1. Strongly consistent read of the item. Missing, or `archivedAt` already set: done.
   2. Read the S3 archive at the item's key. The role has list permission on `observations/`, so a
      missing object reads as "not found" rather than "access denied". Ingestion has almost always
      written the archive already, so the usual cost is one S3 read.
      - If the archive exists and its parsed content matches the item's `observation` map, it is
        confirmed.
      - If the content differs, it is never overwritten. The routine records a finding, emits a
        metric, and leaves the item unconfirmed with no `ttl`, so it never expires until a human
        resolves it.
      - If the archive is missing, write it from the item with if-none-match, so it's written
        once. On `412`, someone else wrote it in the meantime: read it and compare as above. On
        `409`, retry with backoff.
      - If the read is refused (`403`), don't treat that as proof the object is missing. Attempt the
        same if-none-match write. If it succeeds, the archive is confirmed. If it returns `412`,
        read and compare as above. If it's refused as well, the item stays unconfirmed and the
        failure is counted and alarmed. AWS documents the prefix condition for listing requests,
        not for the missing-object check, so this path is a fallback, not the plan.

      The ingest path's existing "412 means fine" shortcut does not apply here.
   3. One conditional update:
      `SET ttl = :expiry, archivedAt = :now REMOVE archivePending`, with the condition
      `attribute_exists(pk) AND instance = :instance AND attribute_not_exists(archivedAt)`. The
      code computes `:expiry` in epoch seconds from the original `receivedAt` plus the hot window,
      so a late confirmation never extends retention, and the update never reads an evidence
      attribute. A failed condition is re-read and classified as already confirmed, removed, or
      replaced. All three are success for this call.

   This update is the **single permitted mutation** of an observation item. INV-D1, data-model
   3.4, and `AGENTS.md` are amended to say exactly that, and nothing else. Enforcement has two
   layers, described honestly:
   - IAM guarantees that evidence attributes and other partitions are untouchable.
   - Application code guarantees that the update happens only for the same instance, only once,
     and only after archival is confirmed. Tests prove the code guard (see Verification).

3. **A dedicated archiver function, with the narrowest role that can do step 3.** It is separate
   from the processing consumer (identity resolution and merge). On the observations table it has:
   - `GetItem`;
   - `Query` on the `byArchivePending` index only;
   - `UpdateItem` with the three conditions below.
   - `dynamodb:LeadingKeys` matching `SRC#*` (`ForAllValues:StringLike`). Assignments and receipts
     in the same table stay untouchable. AWS documents `StringLike` for attribute names but shows
     only exact values for `LeadingKeys`. So the first implementation step is a live test in dev:
     the role must be refused on an `OBS#` and a `BATCH#` partition. If the wildcard isn't
     honored, implementation stops and this ADR is revised. Allowing the archiver to set `ttl` on
     an assignment would let indefinitely retained evidence expire.
   - `dynamodb:Attributes` limited by `ForAllValues:StringEquals` to `pk`, `sk`, `instance`,
     `ttl`, `archivedAt`, and `archivePending`. The evidence attributes (`observation`,
     `receivedAt`, `observedAt`, and the rest) cannot be changed.
   - `dynamodb:ReturnValues` = `NONE` (`StringEqualsIfExists`), so an update can't be used to read
     attributes the role may not touch.

   Its other permissions:
   - S3 `GetObject`, and `PutObject` on `observations/` only, allowed only when the request
     carries `If-None-Match: *` (IAM condition key `s3:if-none-match`). A test proves an
     unconditional write is denied. That makes write-once an IAM guarantee for the archiver, not
     just application behavior. The ingest role's existing `PutObject` gets the same condition in
     the implementing PR. Today it relies on application code alone. Plus
     `ListBucket` limited to the `observations/` prefix. Listing reveals key names, which this
     role can already read.
   - When the deployment uses a customer-managed key, `kms:Decrypt` and `kms:GenerateDataKey` on
     that key only.
   - Control-table `GetItem` and `PutItem` on the leading key `SWEEP#archive`, for the sweep's
     checkpoint and last-success record.

   The one-time legacy conversion (decision 5) runs under its own temporary role, which adds
   `Scan`, and is removed after the upgrade.

   Infrastructure tests assert each policy's shape. A test against the real service shows an
   allowed housekeeping update succeeding, and an evidence update and an update on a non-`SRC#`
   partition both being denied. This widens the table's write permissions for one role, so the
   PR flags it as security-relevant.

4. **Two triggers share the routine.**
   - *Stream path (normal).* The archiver reads the observations stream with an event filter of
     `INSERT` where `pk` begins with `SRC#`. Housekeeping updates (`MODIFY`), expiry deletions
     (`REMOVE`), receipts, and assignments are filtered out. The code also ignores any record that
     isn't an observation `INSERT`, because AWS documents filtering on `eventName` less clearly
     than on keys. The filter saves invocations; correctness never depends on it. A confirmation
     can't trigger itself in any case: the routine finds the item already confirmed and writes
     nothing. Failures retry, bisect the batch, and then go to a dead-letter queue. The archiver and
     the processing consumer are the stream's two readers, which is the most AWS recommends per
     shard.
   - *Sweep (safety net).* An EventBridge schedule, hourly by default, queries each
     `byArchivePending` shard for items received more than 15 minutes ago and confirms them. It
     catches whatever the stream path missed, including records older than the stream's 24 hours
     and items where archival succeeded but the update failed. Its default budgets are
     configurable:
     - 4 shards in parallel, and 10 confirmations in flight per shard;
     - at most 5,000 items per run;
     - a 10-minute time budget, inside Lambda's 15-minute limit.

     Each full pass over a shard uses a fixed cutoff, set when the pass starts, so continuing
     arrivals can't make a pass endless. When a budget runs out mid-pass, the sweep saves a
     per-shard checkpoint in the control table, and the next run resumes there with the same
     cutoff. When a pass completes, the checkpoint resets, so the next pass starts again from the
     oldest pending item. An item that failed earlier is therefore retried on every pass, never
     left behind the cursor. The oldest-pending age is measured by its own query, independent of
     any checkpoint. Its index reads are keys-only, so they are cheap; the backlog-age alarm
     covers a backlog that outgrows the budget.
   - *Metrics and alarms:* six custom metrics, each published as one overall total with no
     per-shard dimension: pending count, age of the oldest pending item, confirmations, content
     mismatches, failures, and the sweep heartbeat, which also carries the number of shards
     completed. Per-shard detail goes to structured logs, and to the per-shard last-success record
     in the control table, where it costs nothing extra. Every completed sweep pass emits the
     heartbeat, even when nothing is pending. Alarms fire on:
     - any content mismatch;
     - the oldest pending item being older than 24 hours;
     - a missing heartbeat. The heartbeat metric uses one-hour periods, alarms on 2 of 3
       datapoints, and treats missing data as breaching. It uses CloudWatch's wall-clock
       evaluation, which looks at exactly the latest aligned periods instead of reaching back to
       older samples. A stopped schedule or a permission failure is therefore noticed within
       about three hours. The implementing PR measures the real detection time by disabling the
       schedule in dev, and states it.
     - a run that completes fewer than all 16 shards (an "incomplete pass").

5. **Transition for items that already carry `ttl`.** Items written before this change have `ttl`
   but no `instance` and no `archivePending`, so the sweep can't see them. Expiry stays on
   throughout; the old items are converted into ordinary pending items:
   1. Deploy the new ingestion first, then wait twice the ingest function's timeout, so no old
      invocation can still be writing old-style items.
   2. A one-time **conversion** pages through the table with an ordinary scan (DynamoDB scans have
      no order) and converts each old observation as soon as it meets it:
      `SET instance = <new ULID>, archivePending = <shard> REMOVE ttl`, with the condition
      `attribute_exists(pk) AND attribute_not_exists(instance)`.

   With its `ttl` gone, a converted item can't expire. It is now exactly like a new observation,
   so the normal routine and sweep confirm it, and a content mismatch leaves it permanently
   unexpired. The conversion reports how many items it converted, how many of those were already
   past their `ttl`, and how many items it saw disappear during the run. It can't count items AWS
   deleted before the scan reached them, so the report labels that number "unknown" unless an
   earlier count exists to compare against. The guarantee covers every item that still existed
   when it was converted.

   Roll-back rule: once the conversion has run, ingestion must not roll back to a version that
   stamps `ttl` at write time. The upgrade note says so.

   In the dev deployment, 29 old observations were counted on 2026-10-02, and the earliest expires
   on 2027-10-26. That count is the baseline the conversion report is checked against.

6. **Anything that deletes observations obeys the same prerequisite.** The exact-retention deletion
   job from data-model 3.4 is not built yet. When it is, it may delete only items that have
   `archivedAt`.

## Implementation notes

Recorded when the decision was implemented. They refine the decision without changing it.

- **Key permissions.** With a customer-managed key, the archiver and conversion roles get the same
  four key actions as the ingest role (`kms:Encrypt`, `kms:Decrypt`, `kms:GenerateDataKey`,
  `kms:DescribeKey`), not just the two listed in decision 3. AWS documents the key policy for
  DynamoDB callers, not a per-call minimum, and the dev deployment does not use a
  customer-managed key, so the narrower set could not be verified. Revisit when a deployment
  with one is tested.
- **What IAM cannot express.** IAM cannot tell an update that creates an item from one that
  changes an existing item. Nor can it tell `SET ttl` from `REMOVE ttl`. Application code holds
  both lines. `scripts/verify-archiver-iam.sh` reports the first as a known gap.
- **Whole-item scans by the conversion role** are refused by requiring `dynamodb:Select` to be
  `SPECIFIC_ATTRIBUTES`. Without a projection, a request carries no `dynamodb:Attributes` at
  all, which a `ForAllValues` condition would pass. `GetItem` does not carry `dynamodb:Select`,
  so it can't be limited the same way, a fact the live probe found. The conversion role
  therefore has no item reads. *Correction, 2026-10-25:* the read role's live probes
  (`scripts/verify-archiver-iam.sh`) show that a strict `StringEquals` on `dynamodb:Select` =
  `SPECIFIC_ATTRIBUTES` does limit `GetItem`: a projected read is allowed and an unprojected one
  is refused. What fails is `StringEqualsIfExists`, which lets an unprojected `GetItem` through
  with the whole item. Use strict `StringEquals` for any read limited by attributes. After a failed conversion, it tells "gone" from "already
  converted" with a conditional update that changes nothing.
- **Sweep budgets.** Both budgets are split per shard, so one shard full of slow or stuck items
  cannot take another shard's share:
  - the item budget is split evenly across the 16 shards (shard labels are a hash, so the backlog
    spreads evenly too);
  - each shard gets a slice of the time budget, counted from when it starts. The deadline is
    checked before every confirmation, not just between pages.
  - The starting shard rotates. The next run starts at the first shard that got no turn at all,
    or one further along if every shard got one. This is saved under `SWEEP#archive`. Even
    confirmations slow enough to overrun their slices cannot skip a shard run after run.

  A page cut short resumes just after the last entry the run actually tried. Untried entries come
  first next time, and tried-but-unconfirmed ones wait for the next pass, so a page of stuck
  entries cannot stall a shard. Runs should not overlap, but AWS can redeliver a scheduled event.
  Overlap is safe, because every step is idempotent and each run saves only a cursor it reached
  itself.
- **Conversion accounting.** The conversion scan is strongly consistent, so a resumed run never
  counts an item twice. A conversion call that fails is retried before anything is counted,
  because the write may have landed. After a failed condition, a no-op update checks whether the
  item carries this run's own `instance`. If it does, the write landed (perhaps retried by the SDK
  itself), and it counts as converted, not as "already converted". Any entry whose outcome stays unknown marks the run
  interrupted. The operator script then reports deletions before the scan as "unknown". It saves
  its progress atomically and marks itself interrupted before each invocation, so a killed runner
  is never mistaken for a clean one.
- **Malformed text.** The validator rejects text that is not well-formed Unicode (unpaired UTF-16
  surrogates), in keys and in values. Such text has no single stored form. A collector could
  otherwise create an observation whose two copies never compare equal, so it would never
  expire.

## Alternatives considered

- **Keep `ttl` at ingestion and add a repair sweep.** This is simpler, but expiry can outrun a
  delayed sweep, and the sweep would have to scan the whole table. It doesn't fix H19.
- **Archive before the DynamoDB write.** S3 would hold objects for observations that later fail
  their conditional put (duplicates and races). Archive identity would have to be reconciled the
  other way around, and the archive would no longer be "written from the committed item".
- **Never expire observations from DynamoDB.** No mutation would ever be needed, but storage and
  scan cost would grow without bound. That contradicts the retention design (3.4) and the
  deployment's own `observationHotDays` setting.
- **Find unconfirmed items with a filtered table scan instead of a sparse index.** No extra index
  write is needed. But every sweep reads the whole retained table, roughly 20 million read units
  for 40 million 4 KB items (H19-6), no matter how small the backlog is.
- **Put the housekeeping update in the processing consumer.** One function fewer, but the role
  that resolves identity and writes assignments would also hold the only mutation right on
  evidence. Keeping them separate keeps each role's blast radius small.

## Verification (required in the implementing PR)

- A live dev test of the archiver role: allowed housekeeping update; denied evidence update;
  denied update on `OBS#` and `BATCH#` partitions; a denied S3 write without `If-None-Match`.
  Also, under the exact deployed S3 policy, a read
  of a missing archive key must return `404`. If it returns `403`, the fallback path above must
  be shown to repair the archive.
- Routine tests with a scripted store and S3 for each failure point:
  - a crash before archival;
  - a crash between archival and the update;
  - a crash after the update but before the stream record is acknowledged.
- Concurrency tests:
  - two workers confirming the same item;
  - a stale worker against a replacement item at the same key (different `instance`);
  - an S3 write racing with another writer (`412` with matching content, and with different
    content).
- A legacy-conversion test. Sweep tests:
  - it resumes from its checkpoint with the same cutoff;
  - a completed pass resets the checkpoint;
  - under sustained new arrivals, an item that failed in an earlier pass is retried and confirmed;
  - an index entry that appears late is picked up on a later pass.
- `make smoke` extended: a fresh observation becomes confirmed (it gains `archivedAt` and `ttl`)
  within the stream path's expected time.

## Consequences

- An observation can now leave DynamoDB only after its S3 copy has been confirmed for that exact
  occurrence. If the archiver stops working, observations simply stay longer. That costs storage,
  never evidence. The heartbeat alarm catches a stopped sweep within about three hours, and the
  backlog alarm catches a stalled stream path within 24 hours.
- INV-D1 changes from "no updates" to "one housekeeping update, by one role, on six attributes".
  IAM enforces the attribute and partition limits. Tested application code enforces the instance
  and archive-first conditions. That is a deliberate, documented widening.
- The guarantee covers observations that carry `archivePending` from creation, which is every
  observation written after this change, plus every old item the conversion reached. A full-table
  audit that every confirmed item's archive still exists in S3 is not part of this decision.
  Muster's roles cannot delete archives, and an audit job can be added later if a deployment needs
  one.
- Each observation now costs more DynamoDB writes:
  - a `byArchivePending` entry on insert and its removal on confirmation (keys-only, about one
    write unit each);
  - the confirmation update. AWS bills it at the full item size, both on the table and on the
    existing `bySourceTime` index, which projects whole items.

  For a typical 2 KB observation, that's about 6 extra write units on top of today's 4 (table plus
  `bySourceTime`). At us-east-1 on-demand prices ($0.625 per million write units, checked
  2026-10-02), that's about $3.75 more per million observations. The strongly consistent read
  adds about $0.25 per million, and the sweep's index queries cost in proportion to the backlog.
  All of it is well under the project's $20/month cost flag at any volume dev will see. The PR
  that implements this measures table and index consumption separately and reports them.
- Fixed monitoring cost: six custom metrics at $0.30 each, plus four standard alarms at $0.10
  each, is about $2.20 a month at us-east-1 list prices, whatever the volume. Publishing
  per-shard metrics would cost 16 times as much, which is why they aren't published.
- An S3 read per confirmation, to verify content: $0.40 per million observations. An S3 write
  ($5 per million) happens only in the rare case where ingestion's own archive write failed.
- The one-time conversion reads the whole table once and writes each old item once, on the table
  and on `bySourceTime`. In dev that's 29 items, a negligible cost. For a large existing table,
  the runbook estimates it from the item count before running it.
- A content mismatch blocks expiry until a human looks. That's the intended failure direction: a
  stuck item is safe, while a wrongly expired one is unrecoverable.
- Revisit if observation volume makes the confirmation write cost material. At that point, a
  cheaper option is to confirm in batches by key range. That would need its own ADR.
