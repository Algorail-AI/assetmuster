# The web interface: build, host, sign in

The web interface is a set of static files: `index.html`, one script, one stylesheet, and a
`config.json` that says which API and sign-in service to use. It holds no secrets and no business
logic. Everything it shows comes from the API, which checks every call against the permission
table (ADR-0016).

What it does today:

- sign-in and sign-out;
- managing sources and collectors, including the screen that shows a new collector's secret once;
- viewing the active schema, and uploading and activating a new version;
- with the processing pipeline: the inventory list and asset detail, and the review queue
  (read-only), which shows administrators, stewards and auditors the reports Muster could not
  match to one asset, why, and the assets each might belong to.

The inventory screens come with the processing pipeline. The screen-by-screen contract is
[`docs/design/web-ui.md`](../design/web-ui.md).

## Hosting it in your account

Set `web.hosting: true` in the deployment configuration, with `region` set explicitly. The deployment then adds a fourth stack,
`<prefix>-<env>-web`:

- **A private S3 bucket** that only the distribution can read. Direct requests to the bucket
  are refused.
- **A CloudFront distribution** that serves the files over HTTPS only. Plain HTTP is redirected.
  - It sends strict security headers on every response: a content security policy that allows
    only the page's own script and style, and connections only to the API and the sign-in
    domain. Also HSTS for two years, no framing, no MIME sniffing, and no referrer.
  - `index.html` and `config.json` are never cached. The script and stylesheet have a content
    hash in their names, so they are cached.
- **The files, plus a generated `config.json`.** Each deploy copies the build, removes files
  from earlier builds, and clears the CloudFront cache.
  - CDK's deployment helper does the copying. It is a function in the web stack that runs only
    while CloudFormation deploys.
  - The web stack's uploads go under their own prefix in CDK's asset bucket,
    `<namePrefix>-<environment>-web/`: the build, the generated `config.json`, and the stack's
    own function code. The stack's template goes there too, as a `.json` file.
  - **What IAM allows the helper.** It runs as a role of its own, which CDK cannot add to, with
    no managed policy. It may:
    - read `.zip` objects under that prefix, and nothing else in the asset bucket;
    - list the site bucket, and write and delete files in it;
    - create and read cache invalidations on this distribution;
    - write to its own log group, `/muster/<environment>/websitefiles`
      ([with a prefix other than `muster`](deployment.md#log-group-names-and-sharing-an-account),
      `/muster/<namePrefix>/<environment>/websitefiles`), kept for `logging.retentionDays`.
  - **What that leaves.** Anyone allowed to invoke the helper (`lambda:InvokeFunction`) can
    change the site's code. The helper replaces text in the files it copies wherever its request
    says, so they could alter `index.html` or the script, or put an older build back. The
    browser would run that code as the site's own. Treat that permission as write access to the
    site, and keep it to administrators. CDK's own helper role allowed the same. What the helper
    can read under the prefix is the site's own builds and open-source function code (CDK's
    helper and Muster's own), so nothing private; code of your own that you add to the web
    stack would be readable the same way.
  - If your CDK bootstrap bucket uses a customer-managed KMS key, the helper cannot read the
    build. CDK's own helper role could not either. Bootstrap with the default encryption.
  - Versions before this one let Lambda create the helper's log group, with no expiry:
    `/aws/lambda/<namePrefix>-<environment>-web-CustomCDKBucketDeploy…`. Upgrading leaves it
    behind. Delete it, or give it a retention period, with `aws logs delete-log-group` or
    `aws logs put-retention-policy`.
- **A log bucket** for the distribution's access logs and the site bucket's, kept for
  `logging.retentionDays`.
  - The distribution's logs arrive under `cloudfront-v2/`, one folder per distribution and hour.
    They come from CloudFront's standard logging (version 2), with a field list that **leaves out
    the query string, the referrer and cookies**, so the sign-in code below never reaches them.
    Each record keeps the time, edge location and country, the client's address, port and user
    agent, the method, host and path, the protocol and TLS details, the status, sizes and
    timings, the cache result and CloudFront's request ID.
  - CloudFront's legacy logging, under `cloudfront/`, recorded every query string. It is off.
    Its older files stay until the bucket's lifecycle rule expires them; see
    [Checking the access logs](#checking-the-access-logs).
  - The site bucket's own access logs are under `site-bucket/`. They never see a query string:
    CloudFront does not pass one to the bucket.
  - The delivery is set up by a small function in the web stack, which runs only while
    CloudFormation deploys. CloudFront's log delivery must be set up in the partition's global
    region (US East, N. Virginia, for the commercial partition), whatever the deployment region.
    Its delivery source and destination are named for the installation and this instance of the
    web stack, `<namePrefix>-<environment>-web-<first 8 characters of the stack's ID>`, and
    they and the delivery carry a `muster:stack-id` tag with the stack's ID.
  - **What IAM allows the function.** It may create or change only that source, and only for
    this distribution; only that destination, and only into this bucket's `cloudfront-v2/`
    prefix; and a delivery only with this stack's tag. It may change or delete only a source,
    destination or delivery that carries the tag. It can put the tag on a delivery only as it
    creates one, and on the source or destination only if they carry no other stack's, so it
    cannot claim another stack's. It may read its own stack's status.
  - **What its code adds.** It refuses anything under its names that carries no tag or another
    stack's. It also refuses a request whose stack, names, distribution or bucket differ from
    those it was deployed with, or whose field list holds any field outside the kept ones, before
    it calls AWS. A delete request for another stack, name or endpoint is left alone. A first
    deploy never moves anything it finds: it refuses this stack's source, destination or delivery
    when it logs another distribution or delivers elsewhere, which is an update's job, and only
    reapplies the field list to a delivery that already goes from this source to this
    destination. If a first deploy fails part way, it removes what
    it made and names anything it had to leave. The function runs one request at a time
    (reserved concurrency 1), so two overlapping requests cannot undo each other's work.
  - **Deletes.** It carries out a delete only while CloudFormation is deleting, rolling back or
    cleaning up the stack, and refuses one at any other time, so a request from anyone else
    allowed to invoke it (`lambda:InvokeFunction`) cannot switch logging off. One sent during
    such a CloudFormation operation could; keep that permission to administrators. A request
    can never add a sign-in code to a log.

The configuration checks `web.hosting` against aws-cdk-lib's own list of regions:
- Muster hosts the web interface in the commercial AWS partition only: its CloudFront setup and
  log delivery are built and tested there. Hosting is refused in GovCloud, China, the European
  Sovereign Cloud and the isolated regions.
- A region that the installed aws-cdk-lib does not know is refused too. Upgrade aws-cdk-lib, or
  choose a known region.
- AWS's opt-in regions (those launched since 2019, such as `eu-south-1`) are allowed. Legacy
  logging cannot write to a bucket in one; standard logging (version 2) can, by
  [AWS's account](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/standard-logging-legacy-s3.html).
  `scripts/check-web-logs.sh` proves it end to end for any deployment.

Where hosting is refused, serve `frontend/dist` from a web server of your own.
Write a `config.json` beside `index.html` with the same keys this stack writes: `apiUrl`,
`signInUrl`, `clientId`, and optionally `collectorTokenUrl` and `ingestScope`. Send the same
headers.

### First deployment: two passes

Sign-in and the API only accept a browser from addresses listed in the configuration
(ADR-0016). The distribution's address does not exist until the first deploy creates it, so the
first time takes two passes:

1. Build and deploy:
   ```bash
   scripts/deploy.sh infrastructure/config/dev.json deploy --all   # builds the interface first
   ```
   The web stack prints `WebUrl`, such as `https://d1234abcd.cloudfront.net`.
2. Add that address to the configuration and deploy again:
   ```json
   "web": {
     "hosting": true,
     "allowedOrigins": ["https://d1234abcd.cloudfront.net"],
     "callbackUrls": ["https://d1234abcd.cloudfront.net/"],
     "logoutUrls": ["https://d1234abcd.cloudfront.net/"]
   }
   ```
   The origin has no trailing slash. The two return addresses do: the interface returns to its
   site root.

`make smoke` checks both halves. The last two web checks fail until step 2 is done.

After that, one `scripts/deploy.sh <config> deploy --all` builds and updates everything. The address stays the
same unless the web stack is deleted.

### When a web stack update fails

Version upgrades that first move the uploads under the prefix have one rough edge. The helper
copies the new build early in the update. If a later part of that update fails, CloudFormation
rolls back. Its rollback cannot read the earlier build, which was uploaded without the prefix,
so the stack stops in `UPDATE_ROLLBACK_FAILED`.

To finish the rollback, skip the helper's resource. The site may then hold the newer build while
the stack describes the older one. Then copy the build you mean to run back onto the site.

Run each command with the profile you deploy with and the configuration's region, and name the
stack by its full ID, so every step reaches the installation that failed:

```bash
CONFIG=infrastructure/config/<env>.json
AWSARGS=(--profile <your deploy profile> --region "$(jq -r .region "$CONFIG")")
STACK=$(aws "${AWSARGS[@]}" cloudformation describe-stacks --stack-name <namePrefix>-<environment>-web \
  --query 'Stacks[0].StackId' --output text)
echo "$STACK"   # the account in it must be the configuration's
# Every failure, and the stack's own steps, newest first (see below).
aws "${AWSARGS[@]}" cloudformation describe-stack-events --stack-name "$STACK" --max-items 500 \
  --query "StackEvents[?contains(ResourceStatus, 'FAILED') || ResourceType=='AWS::CloudFormation::Stack'].[Timestamp,LogicalResourceId,ResourceType,ResourceStatus,ResourceStatusReason]" \
  --output text
aws "${AWSARGS[@]}" cloudformation continue-update-rollback --stack-name "$STACK" --resources-to-skip <that logical ID>
aws "${AWSARGS[@]}" cloudformation wait stack-rollback-complete --stack-name "$STACK"
scripts/deploy.sh "$CONFIG" deploy <namePrefix>-<environment>-web --profile <your deploy profile> --refresh-site
```

The events come newest first. Read down to the stack's own `UPDATE_ROLLBACK_IN_PROGRESS` line,
where the rollback began (raise `--max-items` if the list stops before it). Above that line, the
only failure must be the web deployment (`Custom::CDKBucketDeployment`), failing to copy the
earlier build from CDK's asset bucket: its logical ID is the one to skip. If anything else
failed during the rollback, do not skip it: find out why first. Below that line is what made
the update fail in the first place; put that right before you deploy again.

For a checked configuration, add `--commit <ref>` before the configuration to deploy the commit
you mean, as for any rollback. That commit must have `--refresh-site` (this version or later):
an older build ignores the request, and `deploy.sh` refuses it rather than deploy without the
copy. To go back to an older interface, deploy a commit that has both, such as a revert on
main.

`--refresh-site` makes the deploy copy the build to the site even when nothing else changed. It
checks, before deploying, that the build carries its request. It then fetches the site's
`index.html` and one hashed file the build names, and compares them with the build it uploaded. If they differ, cannot be fetched, or the stack gives no address, it says
so and exits with code 2, after the deploy. Use it whenever you doubt the site holds the build
the stack describes.

### Checking the access logs

After the first deployment with standard logging (version 2), or after upgrading to it, check
that the logs leave sign-in codes out:

```bash
scripts/check-web-logs.sh infrastructure/config/<env>.json
```

- It first confirms the distribution has legacy logging off and has finished deploying, so the
  setting has reached every edge location.
- It then loads the site once with a made-up `?code=…&state=…`, a referrer and a cookie, and
  notes CloudFront's request ID from the answer.
- It waits, 30 minutes at most (`--wait-minutes` changes that), for the record whose
  `x-edge-request-id` is that ID under `cloudfront-v2/`. It fails if the record does not arrive,
  if any made-up value appears anywhere in its file, or if the file's fields are not exactly the
  kept ones.
- It saves the probe, with the account, region, distribution and bucket it went to, under
  `~/.local/state/muster`.
- Run it again with `--legacy` between 24 hours and `logging.retentionDays` days later.
  CloudFront can deliver late legacy files for hours after legacy logging stops. This lists the
  legacy files written since the probe, and fails if any of them holds it. It refuses a probe
  sent to another account, region, distribution or bucket. Once a file that recorded the probe
  may have expired (after `logging.retentionDays` as it was when the probe was sent, or as it is
  now, whichever is shorter), it reports the result as inconclusive (exit code 3): send a new
  probe. A conclusive answer needs `logging.retentionDays` of at least 2 when the probe is sent.
  It sees the retention only at those two moments: if you lowered it and raised it again in
  between, its answer does not count; send a new probe.

If no record arrives, the delivery may have failed after the deploy: a missing record means a
lost log, not lost evidence. Look at the delivery with
`aws logs describe-deliveries --region us-east-1` (the partition's global region; its source is
`<namePrefix>-<environment>-web-…`), and at the `/muster/<environment>/weblogdelivery` log group
(`/muster/<namePrefix>/<environment>/weblogdelivery` with a prefix other than `muster`).

**Older logs.** Legacy files under `cloudfront/` that hold sign-in codes expire with the
bucket's lifecycle rule, after `logging.retentionDays`. To be rid of them sooner, delete the
objects under `cloudfront/` in the log bucket (stack output `WebLogBucket`), in the S3 console or
with the AWS CLI.

**The legacy log-delivery grant.** Turning legacy logging on gave CloudFront's log-delivery
account a grant on the log bucket's access control list, and CloudFront leaves it there. It
stays until no rollback to legacy logging is possible (#163). Once you will not go back to a
Muster version that used legacy logging, you can remove it by resetting the bucket's ACL to
the owner only:

```bash
aws s3api put-bucket-acl --bucket <WebLogBucket> --expected-bucket-owner <account> --acl private
```

### Cost

For a few administrators, this is close to nothing. The CloudFront free tier covers 1 TB and 10
million requests a month, and the bucket holds under a megabyte. The access logs are a few
kilobytes per visit: CloudFront charges nothing extra to deliver them to S3, and their storage
and requests cost under $0.05 a month at a small deployment's load. The function that sets the
delivery up, and the deployment helper, run only during deploys; the helper's log group holds
a few kilobytes per deploy, under $0.01 a month. There is deliberately no WAF in front of the static files: a web ACL costs at
least $5 a month, and the files contain no data.

## Signing in for the first time

1. Create the person and give them a role. See
   [Managing people](deployment.md#managing-people). For example, add them to
   `muster-administrator` to manage sources and collectors.
2. They open `WebUrl` and choose **Sign in**. Cognito's sign-in page asks for the temporary
   password, then a new password (at least 16 characters, every character class), then has
   them enrol an authenticator app.
3. They land on the first screen their role allows. The menu shows only what their role can
   use. That is a courtesy: the API refuses anything else.

The session is kept in the browser tab's memory only. Two different clocks apply:

- **In an open tab**, the interface renews its access quietly for up to 12 hours (the refresh
  token's life). After that it shows "Your session has ended" and asks you to sign in again.
- **After a reload or in a new tab**, the interface has no tokens, so it shows the sign-in
  screen. Within an hour of your last sign-in, choosing **Sign in** usually returns without a
  prompt, because Cognito's sign-in page keeps its own cookie for one hour. After that you sign
  in again, with your authenticator code.

You come back to the screen you were on. **Sign out** revokes the session and ends it at the
sign-in service too.

Sign-in returns to the site root with a one-time code and a state value in the address. The
access logs leave the query string out, so the code never reaches them, and the page sends no
referrer. The code would be useless to anyone else anyway: it works once, within minutes, and
only with a secret that never leaves the browser tab. Logs from before this change, under
`cloudfront/`, can still hold codes until they expire. Keep read access to the log bucket narrow.

## Running it locally

For working on the interface itself:

1. Create `frontend/public/config.json`. It is gitignored. Copy the values from a deployed web
   stack's `config.json`, or from the ingestion stack's outputs.
2. Add `http://localhost:5173` to `web.allowedOrigins`, and `http://localhost:5173/` to
   `web.callbackUrls` and `web.logoutUrls`, in a **dev** configuration only. Loopback addresses
   are refused elsewhere.
3. Run `pnpm --filter @muster/frontend dev` and open `http://localhost:5173`.
