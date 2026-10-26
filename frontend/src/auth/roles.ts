/**
 * Roles, read from the access token's group claim, for showing and hiding navigation only. The
 * browser does not verify the token and enforces nothing: the API checks every call against its
 * own permission table (ADR-0016, web-ui.md R2). Group names mirror backend/src/admin/access.ts.
 */
export const ROLES = ['administrator', 'steward', 'operator', 'auditor', 'reader'] as const;
export type Role = (typeof ROLES)[number];

const GROUP_PREFIX = 'muster-';

function decodePayload(token: string): Record<string, unknown> {
  const part = token.split('.')[1];
  if (!part) return {};
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const text = new TextDecoder().decode(
      Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')), (c) => c.charCodeAt(0)),
    );
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface Identity {
  username: string;
  roles: ReadonlySet<Role>;
}

export function identityFrom(accessToken: string): Identity {
  const claims = decodePayload(accessToken);
  const groups = Array.isArray(claims['cognito:groups']) ? claims['cognito:groups'] : [];
  const roles = new Set<Role>();
  for (const g of groups) {
    if (typeof g !== 'string' || !g.startsWith(GROUP_PREFIX)) continue;
    const role = g.slice(GROUP_PREFIX.length);
    if ((ROLES as readonly string[]).includes(role)) roles.add(role as Role);
  }
  return { username: typeof claims.username === 'string' ? claims.username : '', roles };
}

/** Who may see each screen. Mirrors the API's permission table; the API is what decides. */
export const SCREEN_ROLES = {
  inventory: ROLES,
  review: ['administrator', 'steward', 'auditor'],
  sources: ['administrator', 'operator', 'auditor'],
  collectors: ['administrator', 'operator', 'auditor'],
  schema: ROLES,
} as const satisfies Record<string, readonly Role[]>;

export type Screen = keyof typeof SCREEN_ROLES;

export function canSee(identity: Identity, screen: Screen): boolean {
  return SCREEN_ROLES[screen].some((r) => identity.roles.has(r));
}

export function isAdministrator(identity: Identity): boolean {
  return identity.roles.has('administrator');
}

/** The label shown in the header: the most privileged role held. */
export function primaryRole(identity: Identity): string {
  const role = ROLES.find((r) => identity.roles.has(r));
  return role ? role[0]!.toUpperCase() + role.slice(1) : 'No role';
}
