# Invariants

Rules that must always hold in this repository, each with the mechanism that enforces it and how
strong that mechanism is. A plan or pull request that violates one is a critical finding.

**Strength legend.** *Enforced*: agent-independent (branch protection, a required CI check, a
runtime check). *Cooperative*: a local hook that raises the bar on the honest path but can be
bypassed by another tool or a wrapper script. *Process*: a written rule caught only at review.
Where a rule is process-only today, the table says so; that is a gap to close, not a claim.

| ID | Invariant | Enforced by | Strength |
|---|---|---|---|
| INV-R1 | No direct pushes to `main`; all change arrives by pull request and squash merge. | Branch protection; `scripts/claude-hooks/guard-git-push.sh` | Enforced (protection) + Cooperative (hook) |
| INV-R2 | Every commit carries `Signed-off-by`; agent commits carry `Agent:` trailers. | `dco` CI job (`scripts/check-dco.sh`); `.githooks/prepare-commit-msg` | Enforced (sign-off) + Cooperative (trailers) |
| INV-R3 | `make ci` passes before merge. | Required `ci` check | Enforced |
| INV-S1 | No secrets in the repository. | GitHub secret scanning with push protection; gitleaks in CI; `guard-secrets.sh`; `.gitignore` | Enforced (scanning) + Cooperative (hook) |
| INV-S2 | Nothing real in the public repository: no real inventory data, hostnames, IPs, account IDs, or organization-specific configuration. | `scripts/check-portability.sh` (account IDs, endpoints); review; `.gitignore` for deployment config | Partly enforced; otherwise Process |
| INV-S3 | Least-privilege IAM; every function has its own role; no wildcard resources without a recorded justification. | cdk-nag `AwsSolutions` rules in the infrastructure tests; security review | Enforced (rules) + Process (justifications) |
| INV-S4 | Data encrypted in transit and at rest; S3 denies unencrypted and non-TLS writes. | cdk-nag; infrastructure tests | Enforced |
| INV-P1 | No AWS partition, region, or account literals in shipped code. | `scripts/check-portability.sh` in `make ci` | Enforced |
| INV-D1 | Observations are immutable evidence. No code path updates or deletes an observation item, with two exceptions: retention expiry, and the single housekeeping update of ADR-0011, which the archiver makes once per item after confirming its S3 copy: `SET ttl, archivedAt REMOVE archivePending`, conditioned on the same `instance` and not yet archived. | IAM: the ingest role's observations-table access is `dynamodb:PutItem` on `SRC#*` and `TODO#*` only inside a `TransactWriteItems` with `ReturnValues` `NONE` (the observation and its processing to-do, conditional in code; ADR-0017), standalone `PutItem` on `BATCH#*`, and `GetItem` on `SRC#*` (to repair a missing archive from the committed item), with no update or delete, evidence writes are `s3:PutObject` on the `raw/` and `observations/` prefixes with an `s3:if-none-match` condition, and the role's control-table access is limited by leading key to registration reads and `HEALTH#` writes. The archiver role's only observation write is `dynamodb:UpdateItem` limited by leading key to `SRC#*`, by `dynamodb:Attributes` to `pk`, `sk`, `instance`, `ttl`, `archivedAt`, `archivePending`, and to `ReturnValues` `NONE`; its S3 writes also require if-none-match. The infrastructure tests assert each of these, and `scripts/verify-archiver-iam.sh` proves the deployed archiver and ingest policies against the real services. That the update happens only for the same instance, once, and only after the archive is confirmed is enforced by application code and its tests (`backend/test/archive-confirm.test.ts`). So is one thing IAM cannot express: it does not distinguish creating an item from updating one, so the archiver role could create a placeholder item at an unused `SRC#` key, and set any `ttl` value on an existing one; the code never does either, and the verify script reports the first as a known gap rather than assuming it away. The ingest role has the matching gap: IAM cannot require a condition expression, so it could overwrite an observation with an unconditional transactional Put; the code always writes `attribute_not_exists(pk)`, its tests prove it, and the verify script reports this gap too | Enforced |
| INV-D2 | Every projection (source view, current record, index, listing) is rebuildable from retained observations; a rebuild command exists and is tested. | Rebuild job + test | Planned (Phase 2) |
| INV-D3 | Asset identifiers are internal ULIDs; no externally controlled value is a primary key. | Code review; schema of key builders | Process |
| INV-D4 | Two existing assets are never merged automatically. | The resolver has no merge path: an observation whose evidence names two or more assets, a claim held by another asset, or an asset of another type is parked for a person, and a claim is never moved (`backend/src/processing/resolve.ts`, ADR-0017 section 4); tests prove each case (`backend/test/processing.test.ts`) and `make smoke` parks one in dev. Steward actions arrive in Phase 3 | Enforced (resolver) |
| INV-D5 | Business fields are never hard-coded. Field definitions come from the schema configuration. | Review; schema-driven validation tests | Process |
| INV-D6 | Inventory data is untrusted input at every boundary: validated on ingestion, escaped on export (CSV formula injection), never interpolated into shell, queries, or prompts. | Ingestion validates every observation against the active schema (shared validator, 79 tests) before anything is stored; schema patterns are matched by Muster's linear-time engine, never RegExp; CSV escaping arrives with the export batch | Enforced (ingestion); Planned (export) |
| INV-DEP1 | Staging and production deploy only from a commit reachable from `origin/main`; dev accepts any branch. | `make deploy-*` targets (Phase 1) | Planned |
| INV-DEP2 | Deploys are human-initiated, never automated from a push. | Workflows use `workflow_dispatch` only | Enforced (once deploy workflows exist) |
| INV-A1 | An agent session's outbound network access to a host outside the allowlist is visible to the human before it happens. | `scripts/claude-hooks/guard-egress.sh` | Cooperative |
| INV-A2 | Security-reducing changes (removed validator, widened IAM, disabled hook or check) are called out in the pull request, never buried. | PR template; security review; CODEOWNERS on control surfaces | Process |
| INV-S5 | Every API route has an authorizer. Collector routes verify a collector-pool access token and its scope. Administration routes require a people-pool access token, which the admin function checks against the fail-closed permission table, or IAM on the `/iam/` prefix when enabled (ADR-0016). No route is open. | Infrastructure test asserts every route's authorization type (JWT on `/v1` admin routes, IAM on `/iam/v1`, custom on observations) and that none is `NONE`; backend tests cover every role on every route and the refused token kinds; the smoke test checks the table live; cdk-nag | Enforced |
| INV-S6 | Collector secrets are returned once at registration and never stored or logged by Muster. | Admin service returns the secret only in the creation response; the logger redacts secret-like keys at any depth; tests | Enforced |

## Adding or changing an invariant

Add a row, name the mechanism, and be honest about its strength. If the mechanism does not exist
yet, mark it Planned with the phase. Changing or removing a row is a security-sensitive change
and needs a pull request that says why.
