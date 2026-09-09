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

- `aws cloudformation describe-stacks` shows both stacks `CREATE_COMPLETE` or `UPDATE_COMPLETE`.
- A collector token request returns an access token.
- A test observation returns 202 and appears in the observations table and under
  `observations/` in the evidence bucket.
- The function log groups `/muster/<env>/ingest` and `/muster/<env>/admin` show one JSON line
  per request with the request id.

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
