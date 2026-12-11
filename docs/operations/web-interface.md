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
    The function may touch only the delivery named for this installation
    (`<namePrefix>-<environment>-web`): for this distribution, into this bucket's
    `cloudfront-v2/` prefix, and tagged with this stack's ID. It refuses to take over a delivery
    of that name that another stack, or a person, made.

The configuration checks `web.hosting` against aws-cdk-lib's own list of regions:
- CloudFront is not offered in GovCloud, China, the European Sovereign Cloud or the isolated
  regions, so hosting is refused there.
- A region that the installed aws-cdk-lib does not know is refused too. Upgrade aws-cdk-lib, or
  choose a known region.
- AWS's opt-in regions (those launched since 2019, such as `eu-south-1`) are allowed. Legacy
  logging could not write to a bucket in them; version 2 can.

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
- It waits, 30 minutes at most (`--wait-minutes` changes that), for the record with that ID
  under `cloudfront-v2/`. It fails if the record does not arrive, if any made-up value or a
  left-out field appears, or if a kept field is missing.
- Run it again with `--legacy` at least 24 hours later. CloudFront can deliver late legacy files
  for hours after legacy logging stops. This lists the legacy files written since the probe, and
  fails if any of them holds it.

If no record arrives, the delivery may have failed after the deploy: a missing record means a
lost log, not lost evidence. Look at the delivery with
`aws logs describe-deliveries --region us-east-1` (the partition's global region), and at the
`/muster/<environment>/weblogdelivery` log group.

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
delivery up runs only during deploys. There is deliberately no WAF in front of the static files: a web ACL costs at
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
