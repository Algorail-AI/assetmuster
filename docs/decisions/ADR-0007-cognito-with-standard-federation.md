# ADR-0007: Cognito by default, federation through configuration

**Status:** Accepted
**Date:** 2026-09-07

## Context

The platform needs standards-based authentication for people and a separate machine identity
mechanism for collectors. Deploying organizations have their own identity providers (OIDC, SAML,
Keycloak, enterprise directories), and federal environments may restrict which Cognito features
are available.

## Decision

- Amazon Cognito user pools are the default identity layer for the web UI and API, configured
  by deployment settings to federate with the organization's OIDC or SAML provider. No provider
  details are hard-coded.
- Application roles (administrator, data steward, operator, auditor, read-only user) are
  enforced by the backend from claims, never by the UI alone.
- Collectors authenticate as machine clients (OAuth client credentials against a Cognito
  resource server, or IAM SigV4 for AWS-native collectors). API Gateway API keys are not an
  authentication mechanism.
- The authorization layer is written against standard JWT claims so a deployment can swap
  Cognito for another OIDC provider without touching business logic.

## Alternatives considered

- **Bring-your-own OIDC only, no Cognito.** Cleaner for enterprises, but leaves a small
  organization with nothing usable on day one.
- **IAM-only authentication for everything.** Works for AWS-native collectors and nothing else.

## Consequences

Cognito feature availability differs by partition and must be verified at deployment time; the
deployment guide will list what to check. Token validation, role mapping, and the collector
credential rotation story get their own design note before Phase 1 authentication work begins.
