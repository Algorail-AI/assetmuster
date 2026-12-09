# ADR-0010: Collector credentials via Cognito client credentials; admin API via IAM in Phase 1

**Status:** Accepted
**Date:** 2026-09-09

## Context

Collectors are machines, not people. They need credentials that can be issued per collector,
scoped to exactly one capability (submit observations), rotated, and revoked, without API keys
masquerading as authentication (ADR-0007). Administrators need to register sources and
collectors and activate schemas before there is any web interface or human sign-in.

## Decision

- Each collector is an **app client** in a Cognito user pool that has no human users at all:
  self sign-up disabled, admin-only creation, MFA required for the (nonexistent) user path.
  The client uses the OAuth **client credentials** grant against the pool's token endpoint and
  receives a short-lived access token (fifteen minutes) carrying the scope
  `muster-ingest/observations:write`. A small Lambda authorizer verifies the token (signature
  against the pool's published keys, issuer, expiry, token use, scope); API Gateway's built-in
  JWT authorizer was not usable because it needs a fixed audience list and collector client ids
  are created at registration time. The ingest handler then maps the client id to the registered
  collector, which lists the sources it may submit for, and refuses disabled collectors and sources
  on every request.
- The client secret is returned exactly once at registration and never stored by Muster.
  Re-issuing means creating a new collector.
- **Revocation** has two levels, and both take effect on the collector's next request: the
  gateway keeps no authorizer cache, and the ingest handler reads the collector's current record
  (a strongly consistent read) on every request. Disabling a collector (`PUT /v1/collectors/{id}`
  with `enabled: false`) refuses its next request. Deleting a collector
  (`DELETE /v1/collectors/{id}`) removes its record, so its next request is refused too, and
  removes its app client, so no new tokens can be issued. A token's 15-minute life is separate
  from permission to submit: a token still within its life is refused once its collector is
  disabled or deleted. The one exception is a request already in progress when the change is
  made: it was checked when it began, and the ingest function's 29-second timeout bounds it.
  Disable first, then delete.
- The **administration routes** (sources, collectors, schema) are authorized by **IAM (SigV4)**
  at the gateway in Phase 1. An administrator calls them with AWS credentials that have
  `execute-api:Invoke` on those routes. The caller's ARN is logged as the audit actor. Human
  sign-in with application roles (administrator, steward, operator, auditor, read-only) arrives
  with the web interface batch and will front the same routes.

## Alternatives considered

- **API Gateway API keys.** Usage-plan identifiers, not authentication. Rejected (ADR-0007).
- **IAM credentials for external collectors.** Fine for AWS-native collectors, unusable for a
  script on an on-premises box without a credential broker.
- **A Cognito user per collector with a password.** Users are for people; client credentials
  are the standard machine flow and need no interactive step.

## Consequences

Collector authentication works identically in commercial and GovCloud partitions, subject to
Cognito feature availability that the deployment guide tells operators to verify. Rotating a
collector's secret is a registration operation, not a code change. Admin calls need SigV4
signing, which the AWS CLI and SDKs do for free and curl does not.
