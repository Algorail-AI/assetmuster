# ADR-0019: Running cost: daily reporting by default, and the corrected cost model

**Status:** Accepted (2026-10-24); the freshness grace in section 1 decided 2026-10-25
**Date:** 2026-10-24

## Context

ADR-0017 section 14 priced its example, 10,000 assets each reported **hourly** by three snapshot
sources, at about $3,200 a month, and ADR-0018 section 8 priced a restore of that example at about
$3,300. The maintainer chose AWS managed services to keep running cost low, and had not seen those
figures put plainly. Hourly reporting was the example's choice, not a requirement: the
requirements' default freshness expectation is one qualifying update every 24 hours (requirements
section 8.1).

On 2026-10-24 the cost was checked two ways:

- **Measured in dev.** Muster's own spend in the dev account is about $7 to $11 a month, mostly
  Cognito Plus sign-ins by the smoke tests and CloudWatch metrics and alarms. There are no idle
  servers, NAT gateways, leftover tables or customer-managed keys. A bulk load of 21,360
  observations (about 1 KB each, synthetic) consumed **about 62 write units per observation**
  across the live tables and their indexes, plus about 1 more when the archiver confirmed them.
- **Modelled independently** by a second model (Codex), from the code and AWS's list prices,
  without seeing this record's conclusions. Its per-observation counts are below.

The two agree once item size is allowed for: dev's observations are about 1 KB, the model assumes
5 KB, and DynamoDB bills writes per KB.

## Decision

### 1. Daily reporting is the default and the planning basis

- Every cost Muster quotes, in plans and documents, is for daily reporting unless it says
  otherwise. A plan that changes per-observation work, storage, retention or backup states its
  monthly cost at about 2,000 assets with two sources each and at 10,000 assets with three, both
  daily.
- Collectors are scheduled daily unless a source needs more. Hourly is a per-source choice whose
  cost the deployment guide shows. Muster does not schedule external collectors; each source's
  registration records what it should do in `expectedUpdateFrequencyHours`. The Sources page
  shows that field, but no freshness check uses it yet. When freshness evaluation is built
  (Phase 2), a source without it is treated as daily.
- **A grace period past the freshness threshold** (the maintainer chose this on 2026-10-25).
  With a 24-hour threshold and the default `expiringAfterFraction` of 0.75, an asset reported
  once a day would be "expiring" for the last six hours of every day, and would turn stale
  whenever a run was a little late. Instead, the threshold stays the expected interval (24 hours
  by default, requirements 8.1) and a grace period follows it:
  - **current** while the asset's age is within the threshold;
  - **expiring** once the threshold has passed but the grace has not: the expected update is
    overdue;
  - **stale** once the threshold and the grace have both passed.

  The grace is 6 hours by default. A daily asset therefore shows nothing on a normal day, turns
  "expiring" at 24 hours when a run is missed, and stale at 30. Every asset is still evaluated
  against its 24-hour expectation: an expiring one has missed it, and does not count as meeting
  its freshness requirement in the percentage requirements 8.3 asks for.

  **This changes requirement 8.1.** Its "records approaching the freshness threshold" become
  "records whose expected update is overdue but still within the grace period", and the
  requirements now say so. With daily reporting every asset approaches its threshold every day,
  so the old category would only be noise.

  It costs nothing: it changes how age is judged, not how often anything reports. Rejected: a
  48-hour default threshold, which hides a missed day for too long and departs from the 24-hour
  requirement; and collectors scheduled twice a day, about $15 a month more at the expected
  size, which still trips on a late run.

  **What the freshness batch must do with it:**
  - Accept a grace wherever requirement 8.1 allows a threshold override (asset type, source,
    field, environment, approved exception), resolved with the same precedence, and check each
    effective threshold and grace together. A grace longer than its threshold (an hourly
    threshold with the default 6-hour grace, for example) is a configuration warning, not a
    refusal.
  - Keep reading stored schema revisions that contain `expiringAfterFraction`: the freshness
    settings reject unknown properties, and a rebuild compiles old revisions with today's
    parser. The setting stays accepted but unused (deprecated), and the configuration check
    says so, so a deployment can drop it at its next schema change.
  - Apply the same grace to the per-source checks requirement 8.1 also asks for (an expected
    source that stopped reporting an asset; a source that stopped submitting), each against that
    source's `expectedUpdateFrequencyHours`. An asset's own age comes from its newest
    observation from any source, so one healthy source can hide another's silence; the
    per-source checks are what catch it. How `unreported` combines with the three age bands is
    the batch's to settle.
  - Statuses change at the moment the threshold or the grace passes, and the scheduled
    evaluation notices at its next run. Its interval stays shorter than the shortest effective
    grace, so no expiring period passes unseen.

### 2. The corrected cost model

**Per typical observation, as the code runs today.** DynamoDB bills a **write unit** for each KB
written (twice that inside a transaction) and a **read unit** for each 4 KB read with a strongly
consistent read. The steps are the pipeline of ADR-0017: the **head** is the small item that
tracks an asset's state, the **claim**, **guards** and **holder queries** are the identity checks,
the **ledger** lists an asset's decisions, a **source view** is one source's latest picture of an
asset, **folding** updates that view and **merging** combines the views into the current record.
Assumed: a 5 KB observation and current record, a decision of about 1.5 KB, source-view items of
about 5, 1 and 1 KB, one strong and two weak identifiers, an existing asset, cached schema reads,
no retries, batches of 100, and two sources per asset.

| Step | Write units | Read units |
|---|---|---|
| Ingest: observation and to-do transaction (12), `bySourceTime` copy (5), archive-index entries (2) | 19 | — |
| Archiver confirms the S3 copy: observation update (5), `bySourceTime` update (5), index removal (1) | 11 | 2 |
| Processing preflight: decision and to-do snapshot, observation, frozen registration, review check | — | 8 |
| Resolve identity: claim, two guards, two holder queries, head | — | 6 |
| Commit the decision: to-do removal (3), decision (5), head (2), ledger (2), pending marker (2), three condition checks | 14 | 6 |
| Confirm the decision's S3 copy | 3 | — |
| Fold into the source view: three view items (14), head (2), folded generation (2), marker (2) | 20 | 20 |
| Merge: head (2), current record (10), `byCuration` delete and put (10) | 22 | 13 |
| Per request, shared by the batch: receipt and source health (2), configuration reads (2.5) | 0.02 | 0.03 |
| **Total** | **About 89** | **About 55** |

Code: `backend/src/store/dynamo.ts`, `backend/src/archive/confirm.ts`,
`backend/src/processing/decide.ts`, `load.ts`, `resolve.ts`, `store.ts` and `project.ts`.

**Since 2026-10-26 the merge also keeps the field index** (data-model 6.5). It reads the
published record once (2 read units) and changes only entries whose value changed: 4 write units
for each changed searchable or sortable value, nothing for a report that changes none, and about
2 per indexed field when an asset is new. At daily reporting with an assumed one changed value
in ten reports, that is about $0.10 a month at 2,000 assets and $0.50 at 10,000, inside the
rounding of the table below.

**Since 2026-10-27 the re-merge pass** (ADR-0017 section 7) runs hourly. Each merge also updates
the asset's `byHead` index entry: one write unit, since an index write is not transactional and
the entry is under 1 KB. Each run reads the whole index (about 50 read units at 2,000 assets) and
runs about two seconds. With its two alarms and two metric series, about $0.85 a month at 2,000
assets and $1.05 at 10,000, mostly the alarms and metrics. Each schema activation or source edit then
recomputes every asset once: about $0.04 at 2,000 assets and $0.20 at 10,000.

**Since 2026-11-03 the merge also keeps the change log** (ADR-0017 section 8). It reads nothing
new: the merge already reads the published record. It writes an entry only when belief changes,
not for a report that repeats the same values. At one changed value in ten reports, that is about
12,000 entries a month at 2,000 assets and 90,000 at 10,000, each about 1 to 2 KB: 4 write units
inside the merge's transaction. Under $0.05 a month in writes at 2,000 assets, about $0.25 at
10,000. Entries never expire, so storage with point-in-time recovery grows about 1 cent a month
each month at 2,000 assets and 6 cents at 10,000: under $0.25 a month in all after a year at
2,000, about $1 at 10,000. A new asset's first entry holds every value, about 15 KB, once. A
repair rebuild copies every entry: about $0.20 more at 2,000 assets after a year, $1.50 at 10,000.

Adding two S3 PUTs per observation (occurrence and decision), one raw-body PUT per request, one
archive GET, Lambda (about one 512 MB second per observation, a planning allowance), the HTTP API,
and log ingestion gives **about $80 per million observations** in batches of 100, and about $88
sent one at a time.

**Where ADR-0017 section 14 differs** (its figure was about 104 write units and $90 a million):

- It prices `byFreshness` updates. The index exists but is empty, because nothing writes
  `freshnessStatus` yet. Freshness evaluation will add them back unless it moves freshness off
  the current record (section 4).
- It prices `byHead`, `byProjectPending` and findings writes that are not built. (`byHead` was
  built on 2026-10-27 and `byProjectPending` on 2026-11-02; both are priced below and in the
  floor.)
- It understates reads, omits the archive GET, receipt and source-health writes, and counts a
  raw-body PUT per observation where a batch shares one.
- **Receipts and ledger entries have no expiry**, so, like the S3 evidence, they grow for as long
  as the deployment lives. All three together add about $0.05 a month each month at 2,000 assets,
  daily.
- `bySourceTime` is a full copy of every observation (10 of the 89 write units and half the
  observations table's storage), and nothing reads it yet. It is kept for the planned observation
  history views.

**Monthly cost**, at 400 days old, with the 400-day hot window, point-in-time recovery on all three
tables, no customer-managed key, and ten people signing in:

| Deployment | Reporting | Processing | Storage | Total |
|---|---|---|---|---|
| 2,000 assets, 2 sources each | hourly | $231 | $173 | **about $410** |
| 2,000 assets, 2 sources each | **daily** | $10 | $7 | **about $20** |
| 10,000 assets, 3 sources each | hourly | $1,744 | $1,294 | **about $3,050** |
| 10,000 assets, 3 sources each | **daily** | $73 | $54 | **about $130** |

- **The floor**, with nothing reporting, is about $3 a month: CloudWatch metrics and alarms, and
  the hourly archive sweep. The re-merge pass (2026-10-27) adds about $0.80, for its alarms and
  metrics. The to-do sweep (2026-10-31) adds about $0.90: two alarms and two metrics ($0.80), and
  about 2,900 runs a month of small reads and writes and a second or two of Lambda each ($0.10).
  It finds nothing while the stream is healthy, so it costs the same at any size; a report it
  does decide costs what the stream would have spent on it. The decision-archive and projection
  sweeps (2026-11-02, #75) add about $1.90: the decision-archive sweep about $1.00 (8,640 runs a
  month of about 33 small reads and 17 small writes and a second of Lambda, $0.20, plus two
  alarms and two metrics, $0.80), the projection sweep about $0.90 (the to-do sweep's shape).
  The `byProjectPending` index adds two small index writes per report that changes an asset
  (when the asset goes out of date, and when its merge clears it): about $0.15 a month at 2,000
  assets daily and $1.15 at 10,000; hourly, about $3.60 and $27. Cognito Plus adds $0.02 for each person who signs in that month.
- **Collector tokens** are billed separately, at about $0.00225 for each token a collector
  requests (Cognito's client-credentials pricing): collectors × runs a day × tokens per run × 30
  × $0.00225 a month. A token lasts fifteen minutes; the collector guide says to reuse it until
  it expires, then request another. The table assumes one collector per source (two or three)
  and one token per run: at most about $0.20 a month daily and $4.86 hourly, already inside its
  totals. A collector that
  requested a token per request, or one installed on each of 2,000 servers, would cost far more:
  2,000 collectors requesting one token a day add about $135 a month.
- **Storage** in the hot window costs about $4.10 a month per million observations held,
  including the `bySourceTime` copy and point-in-time recovery. At daily reporting, 2,000 assets
  with two sources hold about 1.6 million at 400 days.
- **Not included:** the S3 evidence copy (section 3; ADR-0020 gives its cost), and interactive use
  and exports.

**A restore** (ADR-0018) costs about $11.40 per million occurrences, which `scripts/restore.sh`
uses for its estimate. At 2,000 assets with two sources, daily, a year's evidence is about 1.5
million occurrences: about $17, and an evidence pass of about an hour against cold tables.

### 3. What changes before the evidence backup is built

AWS Backup bills every S3 object under 128 KB as 128 KB. Muster's occurrence and decision
objects are about 1 to 5 KB each, so backing them up one by one would cost about $12 a month
per million retained observations: about $20 a month at 2,000 assets daily and $150 at 10,000,
more than the rest of the deployment. The batch that builds the evidence backup (data-model
section 9) must bundle small objects, or use replication instead of AWS Backup, and state its
cost under section 1's rule. This makes ADR-0017 section 14's warning a requirement.

*Settled by ADR-0020 (2026-11-23): the evidence is copied by S3 replication to a second bucket,
about $3 a month at 2,000 assets and $12 at 10,000, daily; AWS Backup is not used.*

### 4. Kept, deferred, and when to revisit

**Kept:**

- **Point-in-time recovery on every table.** It costs about $0.20 per GB a month: under $2 a month
  at 2,000 assets daily. The evidence restore replaces it for the observations and inventory
  tables in principle, but removing it reduces protection, and the sweeps the restore depends on
  are not built (ADR-0018 section 10).
- **Cognito Plus** on both pools (ADR-0016), for its threat protection. At $0.02 per person a
  month, it costs cents for a handful of administrators.
- **The smoke test's temporary people.** Each run creates six people, enrols each one's
  authenticator, and deletes them: about 12 cents a run, roughly $3 a month in dev. Reusing
  standing test users would stop testing first sign-in and enrolment, and would leave
  administrator credentials standing in dev.
- **The 400-day hot window.** It is already a setting (`retention.observationHotDays`). At 2,000
  assets daily, 30 days instead would save about $6 a month.

**Deferred, each with the condition that brings it back:**

- **Recording unchanged reports cheaply.** A report whose content matches the source's previous
  one would be kept as compact, immutable "still seen" evidence instead of a full observation,
  decision, fold and merge. The independent review estimates it would bring hourly reporting
  close to daily costs. It is the largest structural saving, and the largest design change: it
  touches INV-D1, D2 and D7, provenance and the restore, and "unchanged" must include the merge
  rules, not just the values. **Revisit** when a deployment needs hourly reporting for many
  assets.
- **Freshness kept off the current record.** Small per-source "last seen" records, read with the
  record, instead of rewriting the current record and its full-copy indexes on every report.
  **Revisit** with the freshness batch, before `byFreshness` is populated.
- **A slimmer `bySourceTime`.** Keys only, or a narrow projection, saves about 9 write units per
  observation and most of its storage. **Revisit** with the observation history views, its first
  reader.
- **Splitting the restore's decision listing across shards** (ADR-0018 section 8). At 2,000
  assets daily, the listing takes minutes. **Revisit** when a deployment holds about 30 million
  decision archives, where the listing passes an hour.
- **Making the restore's pre-warming opt-in.** `scripts/restore.sh` pre-warms the fresh
  observations table whenever a cold table would add more than an hour, for a one-time charge of
  about $94. It has no option to decline. At 2,000 assets daily, that starts after about 13
  months of evidence (1.6 million occurrences): a restore would then cost about $18 plus $94 to
  save about an hour, and would need `--confirm`, since the total passes the default
  `rebuild.confirmAboveUsd` of $100. The fix is a small, separate change to the script.
  **Done** on 2026-10-25: the script pre-warms only with `--prewarm`, and otherwise prints what
  pre-warming would cost and save.

## Alternatives considered

- **Hourly as the planning basis, with the "still seen" path built now.** Rejected for now: the
  maintainer confirmed on 2026-10-24 that daily is good enough, which makes the saving a few
  dollars a month at the expected size, for the largest design change on the list.
- **A 30-day hot window by default.** Rejected for now: about $6 a month at the expected size, and
  it shortens duplicate detection and moves observation history to S3 before anything reads
  history from there.
- **Removing point-in-time recovery from the observations and inventory tables.** Rejected: it
  reduces protection for under $2 a month at the expected size (section 4).
- **The DynamoDB Standard-IA table class for observations.** Rejected: it saves about $14 a month
  only at 10,000 assets with a 400-day window, and costs more than Standard with a short window,
  because its requests cost more.
- **Cognito Essentials**, with 10,000 people a month free. Rejected: it drops the threat
  protection ADR-0016 chose, to save cents.

## Consequences

- ADR-0017 section 14 and ADR-0018 section 8 keep their hourly example for its arithmetic, and
  point here for current figures. The deployment guide gains a cost section, and the collector
  guide gains scheduling guidance.
- The cost model stays an estimate until real reports are measured. Real servers and AWS
  resources may be larger than dev's 1 KB synthetic observations, so the table above is a
  reasonable upper figure for the sizes it names. The first pilot deployment should report its
  measured write units per observation against section 2.
- Cost grows with reports, not with time alone: evidence in S3, receipts and ledger entries
  accumulate, but slowly at daily reporting (about $0.05 a month added each month at 2,000
  assets).
