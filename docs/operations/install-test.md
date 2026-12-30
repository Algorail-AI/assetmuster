# Fresh-install test

Before a release, Muster is installed into a new, empty AWS account by following only this
repository's documents, with production settings. The test finds what the documents get wrong
before an operator does. Every gap becomes a fix in the release, and the account is emptied
afterwards so the next release can repeat the test.

This file says how to run the test, then records each run. It holds placeholders only. Raw command
output stays private: it carries account IDs, role ARNs and bucket names.

## How to run it

1. **Accounts.**
   - *Install account:* new and empty, with an administrator role through IAM Identity Center,
     which is what a first-time operator most likely has. That role also runs the backfill and the
     copy-back, as the copy's restore reader.
   - *Copy account:* a second account, for the evidence copy. It may be one that holds other
     things; record what exists in the copy's region first, so that only what the test adds is
     removed.
2. **A fresh clone** of the commit under test, which must be on `main`: a production
   configuration deploys only from `main`, through `scripts/deploy.sh` (INV-DEP1). Keep a private log: each gap (where you were, what
   the documents said, what was needed), each step's start and end time, and each result.
3. **Follow [deployment.md](deployment.md) in order:** Prerequisites, Configure (with
   `check-config`), the alarm topic, Deploy (two passes with web hosting), First-time setup, then
   reports from a collector as [the collector guide](../collectors/guide.md) describes. Production
   settings: `environment` `prod`, `removalPolicy` `retain`, `adminApi.testSignIn` off,
   `processing.enabled` true and `web.hosting` true (in a partition without CloudFront, record that
   hosting was left out). Without processing there is no inventory to test, and no rebuild.
   Keep `adminApi.iamRoutes` on, because the setup steps and the smoke test use it.
4. **The smoke test and the rebuild:** `make smoke` with `MUSTER_CONFIG` set to the configuration's
   full path, `SMOKE_CONFIRM=prod` and `VERIFY_CONFIRM=prod`. Its rebuild cycle runs through
   `scripts/deploy.sh`, from a fresh copy of the commit. **The rebuild cycle must have run and
   passed:** a run that skipped it, or `make smoke-quick`, does not count. Record its result, and
   what the smoke test skips in production.
5. **The restore drill:** `make smoke-restore`, which must run and pass. It needs `removalPolicy`
   `destroy`, so it runs on a second, temporary installation in the same account, not on the
   production one: `environment` `test`, with its own configuration, `processing.enabled` true,
   `backups.pointInTimeRecovery` true (the drill recovers the control table from it), and reports
   from a collector. Set `MUSTER_CONFIG` to that configuration's full path for the drill: with the
   production one still set it refuses, and with none set it looks for the dev one. Record its
   result and its rate, then remove that installation with
   `scripts/deploy.sh <test config> destroy --all`, and check that its tables, buckets and log
   groups are gone. Then **set `MUSTER_CONFIG` back to the production configuration** for the rest.
6. **The evidence-copy drill,** as "Evidence copy" in the guide says:
   - deploy the copy stack in the copy account, then the main app again;
   - run the backfill with `--verify` as the restore reader;
   - run `make smoke-quick`, with `SMOKE_CONFIRM=prod` again, which checks that a fresh file
     reaches the copy. (Not `make smoke`: its rebuild cycle refuses to start, because under
     `retain` step 4's left its table and log group behind. To run it again, delete those first as
     [Rebuilding the inventory](deployment.md#rebuilding-the-inventory) says.)
   - copy back into a scratch bucket and compare it with the live bucket.

   Leave the copy unlocked (no `lockDays`), so it can be removed.
7. **One sign-in by a person.** Create the maintainer as "Managing people" describes, in
   `muster-administrator`. They sign in to the web interface once, enrol an authenticator, and
   open the inventory. The smoke test cannot sign a person in outside dev and test. Where step 3
   left web hosting out, there is no page to open: record that this step was not run.
8. **Fix and rerun.** Write the fixes on a branch while the install is still up. From the branch,
   `scripts/deploy.sh <config> diff` previews what a fix would change, without deploying. Once the
   fix is merged, pull `main` and rerun every step it changes from there: the production
   configuration refuses to deploy a branch.
9. **Remove** everything from a commit on `main`, following its "Remove" section, and sweep both accounts. In the
   install account nothing of the test may remain but AWS-managed keys, the alarm key pending
   deletion, the Identity Center role, the account's own organization resources, and DynamoDB's
   system backups (AWS deletes them after 35 days). The copy account must match its record from
   step 1.

## 2026-11-28: commit 8893115

The first run, for the first usable release (#87), made before the restore drill was part of the
test. The install account was new; the copy went to
another account, in another region.

### Timeline

From the clone to a working install with reports flowing took about 35 minutes, including two
failed `make ci` runs.

| Step | Took |
| --- | --- |
| `make ci` (two runs failed on test timeouts, see G7) | 14 minutes |
| CDK bootstrap | 1 minute |
| First deploy, pass 1 | 12.5 minutes |
| Pass 2 (the web address added to the sign-in settings) | 2 minutes |
| First-time setup and 25 reports from a collector | 4 minutes |
| `make smoke` (quick checks, then the rebuild cycle) | 20 minutes |
| Evidence copy on: copy stack, then main app | 6 minutes |
| Backfill with `--verify` | 2 minutes |
| `make smoke` again | 21 minutes |
| Copy-back into a scratch bucket | 5 seconds |

### Gaps and fixes

Each gap was fixed in the release's part-2 pull request.

- **G1.** The README pointed to a deployment guide that does not exist. Fixed the link.
- **G2, G5.** The guide's CDK bootstrap came before Configure. CDK reads the whole app even to
  bootstrap, so it needs `MUSTER_CONFIG` and, with web hosting on, the built interface. Bootstrap
  now sits in Deploy, after `make web`.
- **G3.** The guide never gave the `check-config` command. Added, with its path rule.
- **G4.** Configure did not say what production must change from the developer example
  (`testSignIn`, the `localhost` addresses), that the example's domain prefixes are placeholders,
  or that its evidence copy is in the same account. Added, with the tools and the Lambda
  concurrency the deployment needs as prerequisites.
- **G6.** First-time setup had a placeholder command, sent readers to install an extra tool, and
  pointed to a page that does not exist. Replaced with a `curl --aws-sigv4` helper; every setup
  command in the guide was run as written. The stack's API address ends in a slash, which the
  helper now strips.
- **G7.** `make ci` failed twice on a busy machine: each infrastructure suite builds the app in a
  setup step whose time limit was 10 seconds. The limit is now a minute, as for the tests.
- **G8.** The first deploy sent about 20 alarm emails, five of them ALARM, and the guide did not
  say to expect them. It now does, and says how long each heartbeat alarm took to clear.
- **G9.** The restore reader is an Identity Center role. The IAM reference says a resource policy
  must name such a role by its account, with the role's ARN in a condition. The copy stack named
  it directly, which S3 accepted and honoured here, so nothing was broken. The stack now uses the
  documented form; the backfill check and the copy-back passed again with it.
- **G10.** The guide's copy-back practice gave no commands. Added: create the scratch bucket,
  copy back, compare by key and size, delete.
- **Also:**
  - after a rebuild cycle under `retain`, `make smoke` could not run again until the leftover
    table and log group were deleted; it now refuses up front and the guide says how to delete
    them (both refusals tested live);
  - the smoke test now prints a skip line for the reader-identity check;
  - the rebuild cycle asks for `VERIFY_CONFIRM` before it pauses anything;
  - the guide reconciles its two pieces of advice on the IAM-signed routes;
  - "Remove" now lists what `retain` keeps and how to delete it.

### Results

- **`make smoke`:** 119 checks passed and none failed, then the rebuild cycle's 14. The second run,
  with the copy on: 122 and 14. Skipped in production, as designed: the temporary signed-in
  people and their role, token and authenticator checks; field clearance per role; the reader's
  identity in the access log; forcing an alarm to publish; the permission probes that would write
  to the live inventory or review queue.
- **Evidence copy (#121):**
  - the backfill copied all 81 files that existed before the copy, and `--verify` found every one;
  - a fresh file reached the copy in 22 seconds;
  - the copy-back restored 111 files into a scratch bucket and left out the IAM probe's 4 test
    files. A SHA-256 comparison of every file with the live bucket found none different. After
    the restore-reader fix, the rerun matched by key and size again.
- **Alarms:** the five heartbeat alarms cleared on their own within 2 hours 20 minutes of the first
  deploy, and `evidence-copy-stopped` within 1 hour 40 minutes of the copy being turned on.
- **Sign-in:** the maintainer signed in with the emailed temporary password, set a password,
  enrolled an authenticator, and saw the inventory.

### Removed

Following the branch's "Remove" section, every command as written: `cdk destroy --all` (seven
minutes), the copy stack from the copy account, then by hand what `retain` keeps. That draft
chose what to delete by name prefix. Review then found that a prefix can also match another
deployment's resources, so the section now records exact names before `cdk destroy` and deletes
only those. Its delete step was run as written on one throwaway resource of each kind. What
was deleted:
- 3 tables, after a rebuild cycle's leftover table and log group were deleted with the commands
  in "Rebuilding the inventory";
- both user pools;
- 4 deployment buckets and the first drill's scratch bucket, and the 2 copy buckets in the copy
  account;
- 15 log groups;
- the alarm topic (its email subscription needed `aws sns unsubscribe`) and the key's alias;
- the CDK bootstrap stacks in both regions the test used, and their staging buckets.

**What remains,** and why:
- the alarm key, pending deletion for 7 days;
- 5 DynamoDB system backups, which AWS keeps for 35 days at no charge;
- the backfill's finished S3 Batch Operations job record, which S3 keeps for 90 days;
- resources the account held before the test, which the test did not touch.

The copy account's region matched its record from before the test: stacks, buckets, roles, log
groups, tables, functions, topics and key aliases.
