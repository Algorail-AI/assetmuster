# ADR-0020: Evidence copy by S3 replication

**Status:** Accepted
**Date:** 2026-11-23

## Context

The S3 evidence bucket is Muster's permanent record: every report as received, every occurrence
archive, every decision. An evidence restore (ADR-0018) rebuilds every table from it, but nothing
protected the bucket itself. Versioning keeps a deleted or replaced file for 30 days. It does not
survive the loss of the bucket, the region, or the account, and anyone who can delete versions
can still delete files. Data-model section 9 planned "a daily AWS Backup of the S3 evidence
bucket". ADR-0019 section 3 found that unaffordable as it stood, and #77 asked for the method to
be chosen and built.

The files are small and numerous. In dev, an occurrence archive averages 986 bytes, a decision
511 bytes and a raw request 9.8 KB, and all of them stay in S3 Standard. With daily reporting, 2,000
assets with two sources write about 8,150 files a day (about 3 million a year, 2.7 GB). 10,000
assets with three sources write about 61,000 a day (22 million a year, 20 GB). Evidence is kept
forever, so whatever a copy costs per file is paid on every file ever written.

The prices below are us-east-1 list prices, checked against the AWS Price List API and the AWS
pricing and documentation pages on 2026-11-23:
- AWS Backup for S3 bills $0.05 per GB-month, and bills "S3 objects smaller than 128 KB ... as a
  128-KB backup".
- S3 Standard is $0.023 per GB-month; PUT requests are $0.005 per 1,000.
- Cross-region transfer is $0.02 per GB.
- Replication metrics bill as CloudWatch custom metrics: 4 per rule, at $0.30 each.

## Decision

The evidence bucket is **copied by S3 replication to a second bucket**, chosen by the maintainer
on 2026-11-23 over AWS Backup and over bundling.

The monthly cost, at daily reporting:

| Method | 2,000 assets | 10,000 assets |
|---|---|---|
| AWS Backup of the bucket as it is | $18, +$18 per year kept | $138, +$136 per year kept |
| Bundle each day's files, back up the bundles | about $0.50, +$0.20 per year | about $3, +$1.50 per year |
| **S3 replication to a second bucket** | **about $3.00, +$0.06 per year** | **about $11.60, +$0.50 per year** |

The replication figure is the replication requests ($1.24 or $9.30), copy storage, transfer to
another region ($0.01 or $0.03), replication metrics ($1.20), and the checker's metric and two
alarms ($0.50).

There are also one-off costs:
- Copying the files that exist when the copy is switched on costs about $6.30 per million files.
- A copy-back costs about $10.40 per million files.

1. **Where.** The copy bucket lives in the account and region the configuration names
   (`evidenceCopy.account`, `region`, `bucketName`), the deployment's own by default. Another
   region, and ideally another account, is recommended for production.
2. **How long.** Copies are kept forever, like the evidence; there is no expiry setting, because
   an expiring copy would leave old evidence with no copy. `lockDays` and `lockMode`
   (`governance` or `compliance`) lock each copy with S3 Object Lock for that many days.
3. **Never locked in dev.** A lock is refused unless `removalPolicy` is `retain` (INV-D9).
   - Object Lock is switched on when the copy bucket is created, so a lock can be added later
     without a new bucket. Only a default retention locks anything.
   - Dev and test set none, so their copies can always be deleted, and the bucket goes with the
     stack.
4. **What is copied.** One rule copies the whole bucket. Deletions are never copied: not delete
   markers, and not deletions of a version. The copy bucket has no lifecycle rules and keeps every
   version.
5. **Nothing operational in the evidence bucket.** Nothing but evidence is written to the
   evidence bucket, now that it is copied in full and kept forever. Exports, when they are written
   to S3, get a bucket of their own.
6. **Least privilege.** The replication role has a fixed name and exactly the actions AWS
   documents for replication.
   - The role may write copies only into a bucket owned by the copy's account
     (`aws:ResourceAccount`). Copy-back and the backfill's `--verify` read the copy only as that
     account's bucket (`ExpectedBucketOwner`). If the copy bucket is ever deleted, someone else
     could create a bucket of the same, predictable name. That bucket would neither receive
     evidence nor be restored from: replication to it fails, and the alarms fire.
   - The copy bucket's policy grants the deployment's account only `s3:ReplicateObject` and
     `s3:ReplicateTags`, and no delete.
     - It names the deployment's account and narrows it to the role with `aws:PrincipalArn`,
       which works across accounts before the role exists.
     - The cost is that anyone who can recreate that role in the deployment's account matches
       the condition too. They could add files or versions to the copy, never delete or overwrite
       one.
   - **That policy is the only limit when the copy is in another account.** In the deployment's
     own account, IAM there governs the bucket as well. Its administrators can write to the copy
     and delete from it, and a governance lock does not stop them, because `s3:*` includes
     `s3:BypassGovernanceRetention`. Only a compliance lock, or another account, protects the copy
     from the deployment account's own administrators. `check-config` warns a retained deployment
     whose copy shares its account or region, or has no lock.
   - `restoreReaders` adds read-only access for a restore across accounts.
   - The two service roles trust `s3.amazonaws.com` and `batchoperations.s3.amazonaws.com` with
     no source conditions, as AWS's documented trust policies for replication and Batch
     Operations do. `iam:PassRole` keeps either from being used by another account. Undocumented
     conditions risk breaking replication without anything noticing.
7. **Another account deploys separately.** A copy in another account is deployed by
   `bin/evidence-copy.ts` with that account's own credentials.
   - The deployment account is never trusted there with `cdk bootstrap --trust`, which would give
     it administrator access and defeat the second account.
   - A copy in the same account is part of the main app.
   - The storage stack names the copy bucket by its fixed name, so no CloudFormation reference
     crosses accounts or regions.
8. **Two alarms.**
   - `evidence-copy-failed` fires when S3 reports a failed copy.
   - `evidence-copy-stopped` fires when an hourly checker finds a problem in 2 of the last 3
     clock hours, or does not run.
   - The checker looks for two things. First, copying switched off, narrowed or redirected.
     Second, occurrence archives not copied. It lists every archive written 15 minutes to 26
     hours ago and reads two samples:
     - the 10 newest under 6 hours old, which must be copied or pending;
     - 10 at random from those 6 to 26 hours old, which must be copied.

     So a stuck copy shows however busy the newest files are. A date folder too big to list in
     full (over two million archives) fails the check rather than passing unseen.
   - S3's own latency metric is published in the copy's region, out of reach of the deployment's
     alarm topic, so the sample stands in for it.
   - The checker's role reads the replication configuration and archive headers only.
9. **Backfill.** `scripts/evidence-copy-backfill.sh` runs an S3 Batch Replication job.
   - It copies files that predate the copy and retries failed ones. `--all` also re-sends
     already-copied files, for a new copy bucket.
   - It writes no manifest or report.
   - `--verify` lists both buckets and reports any evidence file the copy lacks.
10. **Copy-back.** `scripts/evidence-copy-back.sh` restores from the copy into a bucket.
    - It takes each file's earliest version, because evidence is written once, so a later
      version is a restore's duplicate or tampering. It reports later versions with different
      content.
    - It writes with `If-None-Match`, so it never overwrites (INV-D10).
    - It restores only files with the three shapes evidence has. These are occurrence archives,
      request payloads and decision copies. It leaves out the IAM probe's deliberately invalid
      test files (data-model section 6). It reports anything else and does not copy it.
    - It never changes the copy.
    - S3 checks each file's SHA-256 on arrival, and a second pass checks every file is in place.
    - `scripts/restore.sh` then rebuilds the tables, if they were lost too. The evidence restore
      reads only each file's key and body, so a refilled bucket restores exactly as the original
      did.
11. **Not yet: a KMS-encrypted copy.** `encryption.customerManagedKey` and `evidenceCopy` are
    refused together for now. A copy under a customer managed key needs key policies and key
    handoffs across accounts and regions that dev cannot exercise; a follow-up adds it.
    `check-config` warns a retained deployment that has no copy.

## Alternatives considered

- **AWS Backup of the bucket as it is.** It is the simplest to describe, and comes with backup
  jobs, vaults and their own failure events. But it bills every file as at least 128 KB, and
  Muster's files are 0.5 to 10 KB. That is 25 to 250 times their size: $138 a month at 10,000
  assets after one year, $400 after three. It also backs up the whole bucket; AWS documents no
  per-prefix selection.
- **Bundle each day's files, then back up the bundles.** It is the cheapest in dollars. But it
  needs:
  - a daily job, its own bundle format and a bucket for the bundles;
  - an unbundling tool, and a two-step restore;
  - alarms for a job of Muster's own.

  The copy runs up to a day behind. The saving over replication is about $8 a month at 10,000
  assets, which does not pay for the extra moving parts.
- **Replication with Replication Time Control.** It guarantees 15 minutes and adds a per-GB
  charge. The evidence has no need for a time guarantee; the checker's 6-hour pending limit and
  the failure alarm are enough.
- **A canary file written each hour to prove copying works.** It would need a role that writes to
  the evidence bucket, and canary files in the permanent record. The checker reads the
  replication configuration and real archives' replication status instead, read-only.

## Consequences

- Evidence survives the loss of its bucket.
  - With a copy in another region, it survives the loss of the region.
  - With a copy in another account, it survives the loss of the account, and someone who can
    delete everything in it.
  - With a compliance lock in the same account, it survives that someone for the lock's days.
  - A governance lock in the same account does not protect it: an administrator there can bypass
    it.
- The replication and backfill roles have fixed names, and IAM names are global to the account.
  A deployment rebuilt in another region of the same account must delete the old pair first, or
  use another `environment` name.
- Cost grows with files written, at about $5 per million, plus negligible storage. The fixed part,
  metrics and alarms, is about $1.70 a month.
- A copy-back writes each restored file to the evidence bucket, and S3 copies it again. The copy
  then holds a second, identical version: a one-off cost, and harmless, because copy-back takes
  the first version.
- Moving the copy to a new bucket needs a backfill with `--all`, and `--verify`, before the old
  copy is retired.
- A copy in another account was first exercised on 2026-11-28, in the release's fresh production
  install (`docs/operations/install-test.md`). The copy was in a second account and region, and
  the restore reader was an IAM Identity Center administrator role. The separate deploy, the
  backfill (every file that existed before the copy, then `--verify`), `make smoke`'s check that
  a fresh file reaches the copy (22 seconds), and a copy-back into a scratch bucket all passed.
  The restored files matched the live ones byte for byte. Nothing in the code needed fixing. S3
  accepted and honoured the Identity Center role named directly as a restore reader. The copy
  stack now names it by account with the role's ARN in an `aws:PrincipalArn` condition instead,
  which is the form the IAM reference documents for those roles; the rerun with that form passed
  too. The KMS copy is still not built, and gets its own drill when it is.
- The copy-back uses one process listing and copying in key order. In dev it ran at about 200
  files a second across two regions: about 4 hours per year of evidence at 2,000 assets daily,
  and 30 at 10,000. A large deployment may want S3 Batch Operations copy instead; that is a
  follow-up.
- DynamoDB backups are unchanged (point-in-time recovery, ADR-0018); the copy covers S3 only.
- The copy holds only files encrypted with S3's own keys: replication as configured here does not
  copy a file encrypted with KMS. Since 2026-12, a deployment without the customer-managed key
  refuses an upload that names any encryption but S3's own, so every upload started since is
  copied. A file uploaded with KMS encryption before then (a multipart upload started before then
  included) is not in the copy. A file later switched to KMS with `s3:UpdateObjectEncryption`
  keeps the copy already made, but S3 does not copy the change, and a later backfill cannot copy
  it again (#167). A deployment with the key has no copy until item 11 is built (#162).
- A lock covers only copies made after it was set: S3 applies a bucket's default retention to new
  files. Copies made before, by the backfill or by replication, stay deletable until they are
  locked by hand with an S3 Batch Operations job. `check-config` says so whenever a lock is set.
