# API

`openapi.yaml` is the machine-readable contract for the ingestion and administration API. It
references the generated JSON Schemas in `../schema/` for the observation envelope and the
inventory schema, so there is one definition of each.

- Collectors: see [../collectors/guide.md](../collectors/guide.md).
- Administrators: the `PUT /v1/schema`, `PUT /v1/sources/{id}`, and `POST /v1/collectors`
  routes are authorized by IAM. The deployment guide shows how to call them with the AWS CLI.
- Every response carries `requestId`. Quote it when asking for help; it ties the response to the
  access log, the function log, and the raw request kept as evidence.
