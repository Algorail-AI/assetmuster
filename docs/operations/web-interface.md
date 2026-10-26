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
- **A log bucket** for CloudFront and bucket access logs, kept for `logging.retentionDays`.

CloudFront is not offered in GovCloud or the China regions, so the configuration refuses
`web.hosting` there. It is also refused in AWS's opt-in regions (those launched since 2019, such
as `eu-south-1`). CloudFront's standard logging cannot write to a bucket in those regions, and the
log bucket lives in the deployment region. In those partitions, serve `frontend/dist` from a web server of your own.
Write a `config.json` beside `index.html` with the same keys this stack writes: `apiUrl`,
`signInUrl`, `clientId`, and optionally `collectorTokenUrl` and `ingestScope`. Send the same
headers.

### First deployment: two passes

Sign-in and the API only accept a browser from addresses listed in the configuration
(ADR-0016). The distribution's address does not exist until the first deploy creates it, so the
first time takes two passes:

1. Build and deploy:
   ```bash
   make web                                                   # builds frontend/dist
   cd infrastructure
   MUSTER_CONFIG=config/dev.json pnpm -s cdk deploy --all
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

After that, one `cdk deploy --all` (after `make web`) updates everything. The address stays the
same unless the web stack is deleted.

### Cost

For a few administrators, this is close to nothing. The CloudFront free tier covers 1 TB and 10
million requests a month, and the bucket holds under a megabyte. CloudFront logs are a few
kilobytes per visit. There is deliberately no WAF in front of the static files: a web ACL costs at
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

CloudFront's logs record each sign-in return address, which includes a one-time sign-in code.
The code is useless to anyone else: it works once, within minutes, and only with a secret that
never leaves the browser tab. Still, treat the log bucket as sensitive and keep read access to it
narrow.

## Running it locally

For working on the interface itself:

1. Create `frontend/public/config.json`. It is gitignored. Copy the values from a deployed web
   stack's `config.json`, or from the ingestion stack's outputs.
2. Add `http://localhost:5173` to `web.allowedOrigins`, and `http://localhost:5173/` to
   `web.callbackUrls` and `web.logoutUrls`, in a **dev** configuration only. Loopback addresses
   are refused elsewhere.
3. Run `pnpm --filter @muster/frontend dev` and open `http://localhost:5173`.
