# Deployment

Muster deploys into your AWS account with the AWS CDK. Everything account-specific lives in one
configuration file that is never committed.

## Prerequisites

- An AWS account and credentials with permission to create the resources (the deploying
  principal needs CloudFormation, IAM, DynamoDB, S3, SQS, Lambda, API Gateway, Cognito, and
  CloudWatch Logs rights; a dedicated deployment role is recommended).
- Node.js 22.13 or later, pnpm 11 (`corepack enable`), and `make`.
- The account and region **bootstrapped** for CDK once: `pnpm --filter @muster/infrastructure exec cdk bootstrap aws://ACCOUNT/REGION`.
  Bootstrapping creates the staging bucket and roles CDK deploys through.

## Configure

```bash
cp infrastructure/config/dev.example.json infrastructure/config/dev.json
```

Edit `account`, `region`, `namePrefix`, and `environment`. For anything beyond development set
`removalPolicy` to `retain` and consider `encryption.customerManagedKey: true`. Set
`fipsEndpoints: true` where FIPS-validated service endpoints are required (GovCloud). Set
`collectorAuthDomainPrefix` if the default hosted-domain prefix is already taken in your region. The file is
gitignored; the reference for every setting is `infrastructure/lib/config.ts`.

## Deploy

```bash
make ci                                                        # everything must be green first
cd infrastructure
MUSTER_CONFIG=config/dev.json pnpm -s cdk diff                 # read-only preview
MUSTER_CONFIG=config/dev.json pnpm -s cdk deploy --all         # storage first, then ingestion
```

Stacks: `<prefix>-<env>-storage` (tables, evidence bucket) and `<prefix>-<env>-ingestion`
(collector user pool, API, functions, queue). The ingestion stack prints the outputs you need:
`ApiUrl`, `TokenUrl`, `UserPoolId`, `IngestScope`.

## First-time setup after deploy

All administration calls are IAM-authorized; the AWS CLI signs them for you.

1. **Activate a schema.** Start from the example and edit it outside the repository.
   ```bash
   pnpm muster-config validate my-schema.yaml
   pnpm muster-config json-schema >/dev/null   # (optional) editor support
   aws apigatewayv2 ... # see docs/api/README.md for the curl-free path below
   ```
   Until a signing helper ships with the collector SDK batch, the simplest way to call the admin
   routes is `awscurl` (`pip install awscurl`):
   ```bash
   awscurl --service execute-api --region REGION -X PUT "$API_URL/v1/schema" \
     -H 'Content-Type: application/json' --data "$(pnpm -s muster-config json my-schema.yaml)"
   ```
2. **Register a source.** `PUT /v1/sources/<source-id>` with the source body from
   `docs/api/openapi.yaml`.
3. **Register a collector.** `POST /v1/collectors`. Save the returned secret immediately; it is
   not shown again.
4. Hand the collector its client id, secret, `TokenUrl`, `ApiUrl`, and scope. See
   `docs/collectors/guide.md`.

To stop a collector, `PUT /v1/collectors/<id>` with `{"enabled": false}` (takes effect within
five minutes), then `DELETE /v1/collectors/<id>` to remove its credentials.

## Verify

Run the smoke test after every deploy:

```bash
make smoke                                   # uses infrastructure/config/dev.json
MUSTER_CONFIG=config/other.json make smoke   # or name another deployment configuration
```

It needs the same AWS credentials as the deploy, plus `curl` 7.75 or later, `jq`, and `pnpm`. Before it
changes anything, it checks four things and stops if any fails:

- The configuration's environment is `dev` or `test`. For any other environment, set
  `SMOKE_CONFIRM=<environment>`, since the run writes permanent observations.
- Your credentials are for the configuration's account.
- The active schema accepts and rejects the test's own observations as expected. The repository's
  validator checks this, so run it from a checkout after `make install`. The example schema
  passes.
- Any existing `smoke-test-*` source was created by the smoke test.

It then drives the public API the way an administrator and a collector would, and checks about
45 results:

- Admin routes refuse unsigned requests, and return the schema, sources, and collectors.
- Registering a collector issues credentials. A duplicate is refused (409), the list never shows
  secrets, and Cognito issues the collector a token.
- An observation is accepted (202). Its DynamoDB item, raw request, and archived copy are checked
  right away, before anything could repair them. The archiver must then confirm it (it gains
  `archivedAt` and leaves the pending index) within two minutes (`SMOKE_ARCHIVE_SECONDS`), with an
  expiry counted from its receipt time. A resubmission is a duplicate, invalid values
  are rejected field by field (400), a mixed batch is partly accepted, and an oversized batch is
  refused (413).
- Requests without a token, or with a token whose signature has been altered, are refused.
- Re-scoping, disabling, and re-enabling take effect. Each refusal is checked for its reason: out
  of scope, source disabled, or collector disabled.
- After deletion, the collector is gone from the list, Cognito no longer issues it tokens, and its
  existing token is refused.

Checks that follow a change retry for up to 20 seconds (`SMOKE_SETTLE_SECONDS`), because those
reads are eventually consistent.

Exit code 0 means every check passed and cleanup finished. Exit 1 means a check or cleanup failed.
Exit 2 means a setup or safety refusal, and nothing was changed. A failed check prints what it
got, what it expected, and the response body with any secret-looking values redacted. Secrets
never appear on a command line.

The script always deletes its collector. If cleanup can't finish, the run fails and says what to
delete by hand. It leaves two disabled sources (`smoke-test-a`, `smoke-test-b`; there is no source
delete route) and a few immutable observations, which age out of the table
`retention.observationHotDays` after receipt, once the archiver has confirmed their S3 copy. Run
one copy at a time per environment.

Two responses are not exercised live, and unit tests cover them instead. "Source not
registered" (404) can't be reached, because collectors can only be scoped to registered sources.
"No active schema" (503) would mean deactivating the environment's schema.

Also check that the function log groups `/muster/<env>/ingest` and `/muster/<env>/admin` show
one JSON line per request with the request id.

After a deploy that changes the archiver's permissions, prove them against the real services:

```bash
scripts/verify-archiver-iam.sh               # uses infrastructure/config/dev.json
```

It copies the deployed archiver role's policies onto a temporary role, checks that the one
housekeeping update is allowed and every other kind of write is refused, and deletes the role.

## The archiver

The archiver (ADR-0011) lets an observation expire from DynamoDB only after its S3 copy is
confirmed. It runs from the observations table's stream and from an hourly sweep, in its own stack
(`<prefix>-<env>-archive`). Four alarms watch it, all in the `Muster/Archive` metric namespace:

| Alarm | Fires when |
|---|---|
| `<prefix>-<env>-archive-content-mismatch` | An archive differs from its item. That item will not expire until a human resolves it. |
| `<prefix>-<env>-archive-backlog-age` | The oldest unconfirmed observation is over 24 hours old. |
| `<prefix>-<env>-archive-heartbeat` | The sweep has not finished a run in two of the last three clock hours. It fires at the top of the second empty clock hour, so between about 2 and 3 hours after the last run. Measured in dev on 2026-10-02: last run 20:33 UTC, schedule stopped 21:01, alarm 23:00 (2 h 27 min after the last run). |
| `<prefix>-<env>-archive-incomplete-pass` | A sweep run finished fewer than all 16 shards. |

On a brand-new deployment the heartbeat alarm starts in ALARM, because it has no history yet. It
clears once the sweep has reported in two of the last three clock hours, about two hours after the
first deploy. The alarms have no notification target yet; wire them to your paging or email topic. The sweep's
interval and budgets are in the optional `archive` section of the deployment configuration (see
`config/dev.example.json`). Upgrading a deployment that already holds observations needs a
one-time conversion: `docs/operations/archive-legacy-conversion.md`.

## Partition notes

Cognito hosted domains, threat protection, and some log features differ between the commercial
and GovCloud partitions. Before deploying to GovCloud, confirm the user pool feature plan and
hosted domain are available in the target region, and set `region` accordingly; nothing in the
code assumes a partition.

## Remove

```bash
MUSTER_CONFIG=config/dev.json pnpm -s cdk destroy --all
```

With `removalPolicy: destroy` (development), this deletes the tables and empties and removes
the buckets. With `retain`, the data stores survive stack deletion and must be removed by hand.
