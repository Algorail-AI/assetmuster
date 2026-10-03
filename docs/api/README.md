# API

`openapi.yaml` is the machine-readable contract for the ingestion and administration API. It
references the generated JSON Schemas in `../schema/` for the observation envelope and the
inventory schema, so there is one definition of each.

- Collectors: see [../collectors/guide.md](../collectors/guide.md).
- Administration routes (`/v1/schema`, `/v1/sources`, `/v1/collectors`) take a people-pool access
  token and check the caller's role (ADR-0016). The same routes are served under `/iam/v1/...`
  with IAM authorization for automation, when the deployment enables them. The deployment guide
  shows both.
- Every response carries `requestId`. Quote it when asking for help; it ties the response to the
  access log, the function log, and the raw request kept as evidence.
