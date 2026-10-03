# Upgrading to confirmed archival (ADR-0011)

This is a one-time step for deployments that stored observations before the archiver existed. A
fresh deployment has no old observations and can skip it.

## Why it is needed

Before ADR-0011, ingestion stamped each observation's DynamoDB expiry (`ttl`) when it wrote the
item, before the S3 archive was confirmed. Those items have `ttl` but no `instance` and no
`archivePending`, so the archiver's sweep cannot see them, and they would expire whether or not
their archive exists. The conversion turns each one into an ordinary pending item: it removes the
`ttl` and adds the two housekeeping attributes. The archiver then confirms the archive and sets a
fresh `ttl`, still counted from the original receipt time.

Expiry stays on throughout. An item that expires before the conversion reaches it is gone either
way; the report counts what it can see.

## Before you start

- Count the old observations, if you want the report to estimate how many expired before the scan
  reached them. The count is the number of observation items without `instance`. For a large
  table, estimate the cost first: the conversion reads the whole table once (one read unit per
  4 KB scanned, half that for eventually consistent scans) and writes each old item once on the
  table and on the `bySourceTime` index.
- Know the rule for rolling back: once the conversion has run, **never** roll ingestion back to a
  version that stamps `ttl` at write time. Rolling the archiver back is safe; observations just
  stay in DynamoDB longer.

## Steps

1. Deploy the release that contains the archiver with your normal configuration. This replaces
   ingestion with the version that no longer stamps `ttl`.
2. Wait at least twice the ingest function's timeout (it is 29 seconds; wait a minute), so no
   invocation of the old ingestion can still be writing old-style items.
3. Turn on the conversion in the deployment configuration and deploy again:

   ```json
   "archive": { "legacyConversion": true }
   ```

   This adds a `<prefix>-<env>-archiveconvert` function under its own temporary role, which is
   the only role allowed to scan the observations table.
4. Run the conversion, passing your earlier count if you have one:

   ```bash
   scripts/convert-legacy-observations.sh infrastructure/config/<env>.json 29
   ```

   It invokes the function repeatedly, passing the cursor back, until the scan is done, then
   prints the report:

   | Field | Meaning |
   |---|---|
   | `converted` | Old items converted to pending items. |
   | `convertedPastTtl` | Of those, items whose old expiry had already passed; AWS had not deleted them yet. |
   | `disappearedDuringRun` | Items the scan saw that were deleted before the conversion reached them. |
   | `alreadyConverted` | Items an earlier or concurrent run had converted. |
   | `deletedBeforeScan` | Your count minus everything the scan found; `unknown` without a count. |

   If an invocation fails, rerun the script. Conversion is conditional, so a rerun converts only
   what is left.
5. Check the archiver catches up: within an hour, the `PendingCount` metric in the `Muster/Archive`
   namespace should return to near zero, and no `ContentMismatches` alarm should fire.
6. Turn the conversion off (`"legacyConversion": false`, or remove the key) and deploy again. This
   deletes the conversion function and its scan permission.

## If something is off

- **A content mismatch alarm.** An observation's S3 archive differs from its DynamoDB item. The
  item will not expire. Find it in the archiver's log group (`/muster/<env>/archiver`, message
  "archive content differs"), compare the two copies, and decide which is right before changing
  anything. Until it is resolved, the item also stays the oldest pending one, so the backlog alarm
  stays on too.
- **The backlog alarm (oldest pending item over 24 hours).** The archiver is not keeping up or is
  failing. Look at the archiver's log group and its dead-letter queue (`<prefix>-<env>-archiver-dlq`).
