# ADR-0016: Human sign-in and application roles for the administration routes

**Status:** Accepted
**Date:** 2026-10-02

## Context

The administration routes (sources, collectors, schema) are authorized by IAM SigV4 at the
gateway (ADR-0010). That suits an administrator with AWS credentials and a terminal. A browser
cannot use it. ADR-0010 says human sign-in with application roles "arrives with the web interface
batch and will front the same routes". The web-interface contract (`docs/design/web-ui.md` §3,
PR #26) makes this the first prerequisite of the Phase 1 slice, before any screen can call the API.

ADR-0007 already decides the shape:
- Cognito by default, federating to the organization's provider through configuration.
- The five application roles (administrator, data steward, operator, auditor, read-only user) are
  enforced by the backend from token claims, never by the interface.
- Authorization is written against standard JWT claims.

This record settles what ADR-0007 left open for people, and how the existing IAM path coexists
with it.

Facts that constrain the design. AWS documentation was checked on 2026-10-02.
- An HTTP API route has exactly one authorization type, so one route cannot accept either IAM or a
  JWT.
- Cognito access tokens carry `cognito:groups` and `client_id`, but no `aud` unless one is
  requested. API Gateway's built-in JWT authorizer validates `client_id` when `aud` is absent.
- Groups from an external OIDC or SAML provider are not mapped into `cognito:groups`
  automatically. That needs a pre-token-generation Lambda trigger.
- Cognito threat protection (compromised-credential detection, adaptive authentication) needs
  the Plus feature plan, at $0.020 per monthly active user with no free tier. Essentials is
  $0.015 per monthly active user, with the first 10,000 free.

## Decision

1. **A separate user pool for people.** The collector pool stays exactly as ADR-0010 describes it:
   machine clients only, no human users. The new pool works like this:
   - Users are created by an administrator. There is no self sign-up.
   - Users sign in with a username. Passwords follow the same policy as the collector pool's
     user path (16 characters, all character classes).
   - **MFA is required, with authenticator apps (TOTP) only.** No SMS.
   - It uses the Plus plan, because people, unlike collectors, are the target of credential
     stuffing. **Required TOTP stays mandatory, and nothing here weakens it.**
     - Threat protection is enabled for compromised-credential detection, which blocks sign-in
       with a known-leaked password, and for its risk and security event logging.
     - Adaptive authentication's automatic responses are *not* relied on. AWS documents them as
       needing MFA set to optional, and this pool keeps it required.
     - Switching a deployment to Essentials means removing the threat-protection settings, not
       just changing the plan.
   - **Lost authenticator:** an administrator verifies the person out of band, then removes their
     registered authenticator with `AdminDeleteSoftwareToken`. Because MFA is required, the person
     must enroll a new authenticator at their next sign-in. The deployment guide gives the
     procedure, and the action is recorded.
   - Sign-in is through Cognito's managed login, using the authorization code flow with PKCE.
     There is one public app client for the web interface, with no client secret, and its
     callback and sign-out URLs come from deployment configuration.
   - Tokens: the access token lasts 15 minutes and the refresh token 12 hours. Token
     revocation and refresh-token rotation are both enabled.
   - **Sign-out** revokes the refresh token, clears the tokens the application holds, and ends
     Cognito's managed-login session.
   - **What revocation does not reach:** disabling a user, removing them from a group, or signing
     out does not invalidate an access token already issued. API Gateway accepts it until it
     expires, at most 15 minutes later. That bound is the reason for the short lifetime.
   - **In the browser,** tokens are held in memory, not in persistent browser storage. The
     authorization code flow uses PKCE and `state`, and redirect URLs must match configuration
     exactly.

2. **Roles are Cognito groups with fixed names**, created by the deployment: `muster-administrator`,
   `muster-steward`, `muster-operator`, `muster-auditor`, `muster-reader`.
   - A user's roles are the groups in `cognito:groups`. A user in several groups has the union of
     their permissions.
   - A signed-in user in no group can do nothing. Every route answers `403`.
   - Group names are not configurable in this batch. A deployment that federates maps its
     directory's groups onto these names (decision 6).

3. **The gateway authenticates; the backend authorizes.**
   - The user-facing administration routes use API Gateway's built-in JWT authorizer. It checks
     the issuer (the people pool), the signature and the expiry. It also checks the audience,
     which is the web client id, plus the test client id only when decision 7 is enabled. Both
     ids are fixed when the stack is deployed. Collector tokens come from the other pool and fail
     the issuer check.
   - **The gateway alone is not enough.** A web-client *ID* token carries the same audience and
     the same groups, and it lasts an hour. So before any permission check, the admin function
     requires the gateway-verified claims to show `token_use` = `access` and a `client_id` from
     that same short list. It then turns the group claim into a set of application roles at that
     one point, ignoring group names it does not recognize, so the rest of the code never reads a
     Cognito-specific claim (ADR-0007's provider portability).
   - It then checks those roles against **one permission table in code**, keyed by route. A route
     missing from the table is refused (fail closed). Tests cover every role on every route.
     Negative tests cover an ID token, a wrong-client token, a collector token, and expired,
     malformed and group-less tokens.
   - This table is the initial **fixed** policy. Requirement §12.2 asks for configurable roles and
     permissions. That is deferred, and recorded here as a known gap.
   - For the routes that exist today:

     | Route | Allowed roles |
     |---|---|
     | `GET /v1/schema` | all five. The interface builds every screen from the schema (UI rule R1), so every signed-in role must be able to read it. It reports the caller's clearance, and a field above it keeps only its descriptive settings (ADR-0012) |
     | `GET /v1/sources`, `GET /v1/sources/{id}` | administrator, operator, auditor |
     | `GET /v1/collectors` | administrator, operator, auditor. The list never contains secrets |
     | `PUT /v1/sources/{id}`, `POST /v1/collectors`, `PUT`/`DELETE /v1/collectors/{id}`, `PUT /v1/schema` | administrator |
     | `GET /v1/assets`, `GET /v1/assets/{id}` | all five; fields above the caller's clearance are masked (ADR-0012; ADR-0015 read routes, added with the pipeline) |
     | `GET /v1/review`, `GET /v1/review/{id}` | administrator, steward, auditor. Read-only review queue, added 2026-10-25; deciding an item is Phase 3 |

     Routes added after this decision join the table as they ship.
   - The audit actor becomes `user:<sub>` with the username for people, and the IAM ARN, as
     today, for the IAM path.

4. **The IAM path stays, at its own prefix, for automation and break-glass access.**
   - The same handlers are also reachable under `/iam/v1/...` with IAM authorization. An IAM
     caller is treated as an administrator, which is what holding `execute-api:Invoke` on these
     routes means today.
   - That authority comes only from the gateway's verified IAM context on a route configured for
     IAM. It never comes from the path prefix, or from a JWT claim being absent. IAM grants should
     name the exact API, stage, method and path. A GET-only grant does not confer PUT.
   - The path deliberately bypasses the human controls: MFA, groups and threat protection. A
     compromised workload holding a broad `execute-api:Invoke` grant could administer Muster.
     That is today's exposure, not a new one.
   - The path keeps scripts, CI-style operations and the smoke test working without a human
     login. It also gives a way back in if the people pool is misconfigured.
   - `adminApi.iamRoutes` controls it. The example configuration sets it explicitly. The
     deployment guide recommends off for a new production installation, and on only where
     automation or recovery needs it. If the setting is omitted, it defaults to on, so existing
     deployments keep working through the upgrade.
   - The unprefixed `/v1/...` routes move from IAM to the JWT authorizer. That is a breaking
     change for anyone calling them with SigV4 today. The upgrade note says to change both the
     URLs and the IAM resource ARNs in their policies to `/iam/v1/...`.
   - IAM and STS activity appears in CloudTrail. The API calls themselves, and what they changed,
     appear in API Gateway access logs and the application's structured audit log, not in
     CloudTrail.

5. **Browser access is limited to configured origins.** The HTTP API's CORS configuration allows
   only `web.allowedOrigins` from deployment configuration, the `Authorization` and
   `Content-Type` headers, and the methods the routes use. API requests carry credentials in the
   `Authorization` header, never in cookies, so cross-site request forgery does not apply to
   them. CORS limits which web pages can make requests in a browser. It does nothing against a
   stolen token used outside a browser, which is what the short access-token lifetime limits.

6. **Federation is a follow-up, not this batch.** ADR-0007's federation needs a
   pre-token-generation trigger that maps a directory group claim onto the five group names. It
   also needs a precedence rule for when a user is both local and federated. This batch ships
   local users only, behind the same token shape, so the follow-up adds a trigger and
   configuration without changing authorization code. Overriding groups works with trigger event
   version 1. Broader access-token customization needs version 2, which the Plus plan includes.

7. **A test sign-in path for dev and test only.** To exercise real user tokens in `make smoke`, a
   second app client allowing `ADMIN_USER_PASSWORD_AUTH` is created only when
   `adminApi.testSignIn: true`. The default is false.
   - Configuration validation accepts it only when `environment` is exactly `dev` or `test` *and*
     `removalPolicy` is `destroy`. The smoke test applies the same environment rule.
   - The client has OAuth disabled (`disableOAuth`) and allows no other flow: no
     `USER_PASSWORD_AUTH`, no SRP, no choice-based sign-in.
   - `ADMIN_USER_PASSWORD_AUTH` is reachable only through Cognito's IAM-signed admin API
     (`cognito-idp:AdminInitiateAuth`), so the test client adds no unauthenticated sign-in flow.
     The person or role running the smoke test needs that permission on this pool only.
   - The smoke test creates one temporary user per role, enrolls TOTP from the returned secret
     (HMAC-SHA1, computed by a small script with no new dependency), signs in, checks the
     permission table against the live API, and deletes the users on exit.

## Alternatives considered

- **Replace IAM entirely.** One door instead of two. But every script, the smoke test and any
  automation would need a human-style login with MFA, and a broken people pool would lock
  administrators out with no way back. Rejected for now. Turning `iamRoutes` off gives this
  outcome per deployment.
- **A machine admin client (client credentials with an admin scope) instead of IAM.** No AWS
  credentials needed, but it creates a long-lived secret with full administrative power. IAM roles
  issue short-lived credentials and are already audited by CloudTrail. Rejected.
- **A Lambda authorizer that accepts both IAM and JWT on one route.** It can't verify SigV4
  without reimplementing it. Rejected.
- **Roles from a custom attribute instead of groups.** Groups appear in the access token by
  default and are what directories map onto. A custom attribute needs a trigger even for local
  users. Rejected.
- **Reject ID tokens with a custom OAuth scope instead of a `token_use` check.** Tokens from
  `AdminInitiateAuth` do not normally carry application scopes, so the test client could not
  pass. Rejected in favour of checking `token_use` and `client_id`.
- **Use the collector pool for people.** Fewer resources, but it breaks ADR-0010's "no human users
  at all" property, which is what makes that pool easy to reason about. Requirement §13 also asks
  that collector and human permissions be separate. Rejected.
- **Essentials instead of Plus.** It costs a quarter less and has a free tier, but no threat
  protection, which matters most for the accounts that can change the schema and register
  collectors. Rejected as the default. A deployment that wants Essentials changes the plan and
  removes the threat-protection settings (decision 1).

## Consequences

- **Security impact (flagged): a new authentication surface for people.** Mitigations are
  required MFA, threat protection, admin-created users only, short access tokens, server-side role
  checks with a fail-closed table, and CORS limited to configured origins. The IAM path is no
  wider than today, but it is a second door. That is a deliberate trade for automation and
  recovery, it can be switched off, and its callers are recorded as administrators.
- **Breaking change** for SigV4 callers of `/v1/...` admin routes. They move to `/iam/v1/...`.
- **INV-S5 changes** from "administration routes require IAM" to "administration routes require
  a people-pool access token checked against the permission table, or IAM on the `/iam/` prefix
  when enabled". It is amended in the implementing PR, together with its enforcement test. The
  "no route is open" rule is unchanged.
- **Authentication events and recovery ship with sign-in, not later.** That means Cognito's
  threat-protection event logging, the API access logs, and the lost-authenticator runbook.
- **Cost.** $0.02 per monthly active person, so a handful of administrators cost cents. There is
  no charge for groups or app clients. Federated users above 50 per month are billed separately
  when the follow-up lands.
- **GovCloud.** The Plus plan and managed login are available there. Custom domains for user
  pools are not, so the deployment uses the Cognito-hosted domain, as the collector pool already
  does.
- **New deployment configuration:** `web.allowedOrigins`, `web.callbackUrls`, `web.logoutUrls`,
  `adminApi.iamRoutes`, `adminApi.testSignIn`. All are validated, with safe defaults (no origins,
  IAM routes on, test sign-in off).
- **Later work this does not do:** the interface itself; a user-management screen (administrators
  manage users in the Cognito console or the CLI until then); persisting audit events to the
  control table (they go to structured logs today); federation (decision 6).

## Implementation notes

Added with the implementing change. They record what the build found; the decisions above stand.

- **Where it lives.** The people pool is `infrastructure/lib/people.ts`, inside the ingestion
  stack because the API is there. The permission table and the token checks are
  `backend/src/admin/access.ts`. The admin function authorizes every request before it reads the
  body, so a refused write answers 403, never 400.
- **Issuer.** The gateway and the function both use
  `https://cognito-idp.<region>.<partition URL suffix>/<pool id>`, built from parts so it is right
  in every partition. (The pool's `ProviderURL` attribute was tried first; API Gateway rejected it
  as an issuer.) The function compares `iss` too, as a second check behind the gateway.
- **Groups claim.** API Gateway does not document how it passes an array claim to the function.
  The code accepts a JSON array, a JSON-array string, and the bracketed, space-separated string
  the gateway is known to send. Anything else yields no roles, so a format change fails closed.
  The smoke test proves the live format on every run.
- **PKCE is not enforceable in Cognito.** Cognito checks the PKCE verifier only if the
  authorization request sent a challenge. The web interface must always send one; its batch
  carries a test for that.
- **Refresh-token rotation** rules out the `REFRESH_TOKEN_AUTH` API flow, so browsers refresh
  through the token endpoint. Rotation has a 10-second grace period for a retried request.
- **The web client's sign-in flow list is never empty.** Cognito treats an empty list as unset
  and enables its defaults, including SRP sign-in on the public API. SRP is not covered by
  compromised-credential detection, and a right password would show as an MFA challenge. The
  security review found this live in dev. The list now names only `ALLOW_ADMIN_USER_PASSWORD_AUTH`,
  which needs IAM credentials and is covered by those checks. The smoke test confirms that SRP and
  plain password sign-in are refused on the web client.
- **Loopback return URLs** (`localhost`, `127.0.0.1`, `[::1]`) are accepted only in dev and test.
  Because PKCE is not enforceable, a loopback callback in production would let any local process
  on a user's machine receive an authorization code.
- **Group names map to roles only when they are plain** (lowercase letters and hyphens), and the
  gateway's string form is read one way only, by splitting on spaces. A group whose name embeds
  quotes or brackets around a role name is never that role.
- **Managed login** needs a branding style per app client. The web client gets Cognito's default
  style, created only once `web.callbackUrls` is set. Until then the web client has OAuth turned
  off, and nothing can sign in through managed login.
- **Risk configuration.** Compromised credentials are blocked at sign-in, sign-up and password
  change. Every adaptive-authentication risk level is set to no action, without notification, so
  no email setup is needed.
- **Sign-in events** go to `/aws/vendedlogs/<prefix>/<env>/people-auth-events`. The `vendedlogs`
  prefix avoids adding a CloudWatch Logs resource policy, which is limited to 10 per region.
- **Account recovery** is administrator-only. There is no self-service reset by email or SMS.
- **Expired tokens** are refused by the gateway, which the function trusts. The tests cover the
  claims the function checks, and the smoke test covers a tampered signature, not expiry: waiting
  out 15 minutes is too slow for a smoke run.
- **New configuration** beyond the list above: `peopleAuthDomainPrefix`, for when the default
  `<prefix>-<env>-signin` hosted-domain prefix is taken.
