/**
 * Who may call which administration route (ADR-0016).
 *
 * The gateway authenticates: the JWT authorizer checks the people pool's signature, issuer,
 * expiry and audience on `/v1/...`, and IAM checks SigV4 on `/iam/v1/...`. This module
 * authorizes. It reads only the identity the gateway verified, turns Cognito group names into
 * application roles at this one point, and checks one fixed permission table. A route missing
 * from the table is refused.
 */
import { ROLES, type Role } from '@muster/shared';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';

// One list of roles for the permission table and the clearance map (ADR-0012).
export { ROLES, type Role };

/** Cognito group name to application role. Names are fixed (ADR-0016 decision 2). */
export const GROUP_ROLES: Readonly<Record<string, Role>> = {
  'muster-administrator': 'administrator',
  'muster-steward': 'steward',
  'muster-operator': 'operator',
  'muster-auditor': 'auditor',
  'muster-reader': 'reader',
};

const VIEWERS: readonly Role[] = ['administrator', 'operator', 'auditor'];
const ADMIN: readonly Role[] = ['administrator'];
/** The review queue: stewards work it, auditors oversee it (web-ui.md §2). */
const REVIEWERS: readonly Role[] = ['administrator', 'steward', 'auditor'];

/**
 * The permission table, keyed by the gateway's route key without the `/iam` prefix. Every route
 * the gateway exposes to the admin function must appear here, or every caller is refused.
 */
export const PERMISSIONS: Readonly<Record<string, readonly Role[]>> = {
  'GET /v1/schema': ROLES,
  'GET /v1/sources': VIEWERS,
  'GET /v1/sources/{sourceId}': VIEWERS,
  'GET /v1/collectors': VIEWERS,
  'PUT /v1/sources/{sourceId}': ADMIN,
  'POST /v1/collectors': ADMIN,
  'PUT /v1/collectors/{collectorId}': ADMIN,
  'DELETE /v1/collectors/{collectorId}': ADMIN,
  'PUT /v1/schema': ADMIN,
  // The inventory read routes (ADR-0015), served by the read function. Every role may read;
  // fields above the caller's clearance (ADR-0012) are masked in the response.
  'GET /v1/assets': ROLES,
  'GET /v1/assets/{assetId}': ROLES,
  // An asset's change history: everyone who can open the asset (maintainer decision, 2026-11-03).
  'GET /v1/assets/{assetId}/changes': ROLES,
  // CSV export of one asset type (requirements §12.2: read-only users may export).
  'GET /v1/assets.csv': ROLES,
  // The review queue, read-only; also served by the read function.
  'GET /v1/review': REVIEWERS,
  'GET /v1/review/{itemId}': REVIEWERS,
};

export interface AccessConfig {
  /** The people pool's issuer URL, as it appears in the token's `iss` claim. */
  issuer: string;
  /** App clients whose access tokens are accepted: the web client, and the test client if enabled. */
  clientIds: readonly string[];
}

export type Principal =
  | { kind: 'iam'; actor: string }
  | { kind: 'user'; actor: string; username?: string; roles: ReadonlySet<Role> };

export type Access =
  | { ok: true; principal: Principal; route: string }
  | { ok: false; statusCode: 401 | 403; reason: string };

/** Group claim to roles. Unknown group names are ignored; so is anything that is not a string. */
export function rolesFrom(groups: unknown): Set<Role> {
  const roles = new Set<Role>();
  for (const g of groupNames(groups)) {
    // Only plain names map to a role, so a group whose name embeds quotes or brackets around a
    // role name can never be read as that role, however the claim was serialized.
    if (/^[a-z-]+$/.test(g) && Object.hasOwn(GROUP_ROLES, g)) roles.add(GROUP_ROLES[g]!);
  }
  return roles;
}

/**
 * A raw token has a JSON array; API Gateway passes array claims to the function as a string
 * such as `[a b]`. Cognito group names cannot contain whitespace, so splitting is safe. There is
 * deliberately no JSON parsing of the string form: one reading only.
 */
function groupNames(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value !== 'string') return [];
  const text = value.trim();
  const inner = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text;
  return inner.split(/\s+/).filter(Boolean);
}

interface Authorizer {
  iam?: { userArn?: unknown };
  jwt?: { claims?: Record<string, unknown> };
}

const IAM_PREFIX = /^([A-Z]+) \/iam(\/v1\/.*)$/;

/** Decide whether this request may proceed. Never throws. */
export function checkAccess(event: APIGatewayProxyEventV2, config: AccessConfig): Access {
  const routeKey = typeof event.routeKey === 'string' ? event.routeKey : '';
  const iamRoute = IAM_PREFIX.exec(routeKey);
  const route = iamRoute ? `${iamRoute[1]} ${iamRoute[2]}` : routeKey;
  const authorizer = (event.requestContext as { authorizer?: Authorizer }).authorizer ?? {};
  const allowed = Object.hasOwn(PERMISSIONS, route) ? PERMISSIONS[route] : undefined;

  if (iamRoute) {
    // Administrator authority comes only from the gateway's verified IAM context on a route
    // configured for IAM. A token on this prefix, or no identity at all, is refused.
    const arn = authorizer.iam?.userArn;
    if (typeof arn !== 'string' || arn === '' || authorizer.jwt)
      return { ok: false, statusCode: 401, reason: 'this route requires IAM authorization' };
    if (!allowed) return { ok: false, statusCode: 403, reason: 'route is not permitted' };
    return { ok: true, principal: { kind: 'iam', actor: arn }, route };
  }

  const claims = authorizer.jwt?.claims;
  if (!claims || authorizer.iam)
    return { ok: false, statusCode: 401, reason: 'this route requires a sign-in token' };
  // The gateway checked signature, expiry, issuer and audience. An ID token from the web client
  // passes that too, so insist on an access token from one of our clients before anything else.
  if (claims.iss !== config.issuer)
    return { ok: false, statusCode: 403, reason: 'token is from the wrong issuer' };
  if (claims.token_use !== 'access')
    return { ok: false, statusCode: 403, reason: 'an access token is required' };
  if (typeof claims.client_id !== 'string' || !config.clientIds.includes(claims.client_id))
    return { ok: false, statusCode: 403, reason: 'token is for the wrong client' };
  if (typeof claims.sub !== 'string' || claims.sub === '')
    return { ok: false, statusCode: 403, reason: 'token has no subject' };

  const roles = rolesFrom(claims['cognito:groups']);
  if (!allowed || !allowed.some((r) => roles.has(r)))
    return { ok: false, statusCode: 403, reason: 'your roles do not permit this action' };
  const username = typeof claims.username === 'string' ? claims.username : undefined;
  return {
    ok: true,
    principal: {
      kind: 'user',
      actor: `user:${claims.sub}`,
      ...(username ? { username } : {}),
      roles,
    },
    route,
  };
}
