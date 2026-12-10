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
- Submissions: each observation gets its own result, and a rejected one does not stop the rest of
  the request. The raw request is kept once the request as a whole has passed its checks, so a
  status alone does not say what was kept: a `400` that rejects every observation, and a `500`,
  can both follow a stored raw copy. An observation is acknowledged only by a `2xx` result of
  `accepted` or `duplicate`, and a resend counts as a duplicate only while Muster still holds the
  observation (at least `retention.observationHotDays`). Refusal messages name the rule
  that was broken in Muster's own words, never the field's settings, the value, or other text
  the collector sent. The collector guide has the details: what is kept, when to resend, numbers (zero or a
  magnitude from 1e-130 to 9,007,199,254,740,991, larger integers as strings, decimals past about
  17 significant digits rounded), the stored-size limit, and `observedAt` at most 5 minutes after
  the API received the request.
