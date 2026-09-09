# backend

Lambda handlers and the services behind them.

| Path | What it is |
|---|---|
| `src/ingest/` | `POST /v1/observations` and `/batch`: validates against the active schema, writes raw evidence, the observation item (conditional, so resubmission is a duplicate), the S3 archive copy, and a processing message. Never updates or deletes anything. |
| `src/auth/` | The Lambda authorizer that verifies collector access tokens (signature, issuer, expiry, scope) and passes the client id through. |
| `src/admin/` | Sources, collectors (with one-time credentials), and schema activation. IAM-authorized at the gateway. |
| `src/store/` | Small interfaces over DynamoDB, S3, SQS, and Cognito, so services are tested against in-memory fakes in `test/`. |
| `src/keys.ts` | DynamoDB and S3 key builders, percent-encoded like the validator. |

Run the tests with `pnpm --filter @muster/backend test`. The handlers read their configuration
from environment variables that the CDK stack sets (`src/config.ts`).
