import { readFileSync } from 'node:fs';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import {
  checkAccess,
  PERMISSIONS,
  ROLES,
  rolesFrom,
  type AccessConfig,
  type Role,
} from '../src/admin/access.js';

const ISSUER = 'https://cognito-idp.example.com/people-pool';
const WEB = 'web-client-id';
const TEST = 'test-client-id';
const config: AccessConfig = { issuer: ISSUER, clientIds: [WEB, TEST] };

/** The contract from ADR-0016 decision 3, written out independently of the code's table. */
const EXPECTED: Record<string, Role[]> = {
  'GET /v1/schema': ['administrator', 'steward', 'operator', 'auditor', 'reader'],
  'GET /v1/sources': ['administrator', 'operator', 'auditor'],
  'GET /v1/sources/{sourceId}': ['administrator', 'operator', 'auditor'],
  'GET /v1/collectors': ['administrator', 'operator', 'auditor'],
  'PUT /v1/sources/{sourceId}': ['administrator'],
  'POST /v1/collectors': ['administrator'],
  'PUT /v1/collectors/{collectorId}': ['administrator'],
  'DELETE /v1/collectors/{collectorId}': ['administrator'],
  'PUT /v1/schema': ['administrator'],
  // ADR-0015 read routes: every role reads; sensitive fields are masked in the response.
  'GET /v1/assets': ['administrator', 'steward', 'operator', 'auditor', 'reader'],
  'GET /v1/assets/{assetId}': ['administrator', 'steward', 'operator', 'auditor', 'reader'],
  // An asset's change history: everyone who can open the asset (maintainer, 2026-11-03).
  'GET /v1/assets/{assetId}/changes': ['administrator', 'steward', 'operator', 'auditor', 'reader'],
  // CSV export: a read-only user may export (requirements §12.2).
  'GET /v1/assets.csv': ['administrator', 'steward', 'operator', 'auditor', 'reader'],
  // The read-only review queue: stewards work it, auditors oversee it.
  'GET /v1/review': ['administrator', 'steward', 'auditor'],
  'GET /v1/review/{itemId}': ['administrator', 'steward', 'auditor'],
};

function accessClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    token_use: 'access',
    client_id: WEB,
    sub: '11111111-2222-3333-4444-555555555555',
    username: 'pat',
    ...over,
  };
}

function evt(
  routeKey: string,
  authorizer?: { jwt?: { claims: Record<string, unknown> }; iam?: { userArn?: unknown } },
): APIGatewayProxyEventV2 {
  return {
    routeKey,
    requestContext: authorizer ? { authorizer } : {},
  } as unknown as APIGatewayProxyEventV2;
}

const asUser = (routeKey: string, claims: Record<string, unknown>) =>
  checkAccess(evt(routeKey, { jwt: { claims } }), config);

describe('permission table', () => {
  it('lists exactly the routes the ADR names, with exactly the roles it names', () => {
    expect(Object.keys(PERMISSIONS).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const [route, roles] of Object.entries(EXPECTED))
      expect([...PERMISSIONS[route]!].sort(), route).toEqual([...roles].sort());
  });

  for (const [route, allowed] of Object.entries(EXPECTED)) {
    for (const role of ROLES) {
      const want = allowed.includes(role);
      it(`${role} ${want ? 'may' : 'may not'} call ${route}`, () => {
        const res = asUser(route, accessClaims({ 'cognito:groups': [`muster-${role}`] }));
        expect(res.ok).toBe(want);
        if (!res.ok) expect(res.statusCode).toBe(403);
      });
    }
  }

  it('gives a user in several groups the union of their permissions', () => {
    const claims = accessClaims({ 'cognito:groups': ['muster-reader', 'muster-operator'] });
    expect(asUser('GET /v1/sources', claims).ok).toBe(true);
    expect(asUser('PUT /v1/schema', claims).ok).toBe(false);
  });

  it('refuses a signed-in user in no group on every route', () => {
    for (const route of Object.keys(EXPECTED)) {
      for (const groups of [undefined, [], '[]', '']) {
        const res = asUser(
          route,
          accessClaims(groups === undefined ? {} : { 'cognito:groups': groups }),
        );
        expect(res).toMatchObject({ ok: false, statusCode: 403 });
      }
    }
  });

  it('refuses a route that is not in the table, for users and IAM alike', () => {
    const admin = accessClaims({ 'cognito:groups': ['muster-administrator'] });
    expect(asUser('DELETE /v1/sources/{sourceId}', admin)).toMatchObject({
      ok: false,
      statusCode: 403,
    });
    expect(asUser('', admin)).toMatchObject({ ok: false, statusCode: 403 });
    expect(asUser('$default', admin)).toMatchObject({ ok: false, statusCode: 403 });
    expect(
      checkAccess(evt('DELETE /iam/v1/sources/{sourceId}', { iam: { userArn: 'arn:x' } }), config),
    ).toMatchObject({ ok: false, statusCode: 403 });
    // Inherited object properties are not routes.
    expect(asUser('constructor', admin)).toMatchObject({ ok: false });
    expect(asUser('__proto__', admin)).toMatchObject({ ok: false });
  });
});

describe('the published API contract', () => {
  it('lists the same roles for every administration operation as the code', () => {
    // A small line walk over docs/api/openapi.yaml: path keys, method keys, x-muster-roles.
    const text = readFileSync(new URL('../../docs/api/openapi.yaml', import.meta.url), 'utf8');
    const found: Record<string, string[]> = {};
    let path = '';
    let method = '';
    for (const line of text.split('\n')) {
      const p = /^ {2}(\/v1\/\S+):\s*$/.exec(line);
      if (p) path = p[1]!;
      const m = /^ {4}(get|put|post|delete):\s*$/.exec(line);
      if (m) method = m[1]!.toUpperCase();
      const r = /^\s+x-muster-roles: \[(.*)\]\s*$/.exec(line);
      if (r) found[`${method} ${path}`] = r[1]!.split(',').map((x) => x.trim());
    }
    expect(Object.keys(found).sort()).toEqual(Object.keys(PERMISSIONS).sort());
    for (const [route, roles] of Object.entries(found))
      expect([...roles].sort(), route).toEqual([...PERMISSIONS[route]!].sort());
  });
});

describe('token checks', () => {
  const admin = { 'cognito:groups': ['muster-administrator'] };

  it('accepts an access token from the web client or the test client', () => {
    expect(asUser('PUT /v1/schema', accessClaims(admin)).ok).toBe(true);
    expect(asUser('PUT /v1/schema', accessClaims({ ...admin, client_id: TEST })).ok).toBe(true);
  });

  it('refuses an ID token, even one with the right audience and groups', () => {
    const id = { iss: ISSUER, token_use: 'id', aud: WEB, sub: 'abc', ...admin };
    expect(asUser('GET /v1/schema', id)).toMatchObject({ ok: false, statusCode: 403 });
  });

  it('refuses a token for another client, a collector token, and a token from another issuer', () => {
    expect(asUser('GET /v1/schema', accessClaims({ ...admin, client_id: 'other' }))).toMatchObject({
      ok: false,
      statusCode: 403,
    });
    // A collector token: another pool, client credentials, no groups.
    const collector = {
      iss: 'https://cognito-idp.example.com/collector-pool',
      token_use: 'access',
      client_id: 'collector-client',
      sub: 'collector-client',
      scope: 'muster-ingest/observations:write',
    };
    expect(asUser('GET /v1/schema', collector)).toMatchObject({ ok: false, statusCode: 403 });
    expect(asUser('GET /v1/schema', accessClaims({ ...admin, iss: `${ISSUER}x` }))).toMatchObject({
      ok: false,
    });
  });

  it('refuses malformed claims', () => {
    for (const bad of [
      { client_id: 42 },
      { client_id: undefined },
      { sub: '' },
      { sub: 7 },
      { token_use: undefined },
      { iss: undefined },
      { 'cognito:groups': 42 },
      { 'cognito:groups': { 0: 'muster-administrator' } },
    ]) {
      const claims = accessClaims({ ...admin, ...bad });
      const res = asUser('PUT /v1/schema', claims);
      expect(res.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('refuses a request with no verified identity, or with the wrong kind for the route', () => {
    expect(checkAccess(evt('GET /v1/schema'), config)).toMatchObject({
      ok: false,
      statusCode: 401,
    });
    expect(
      checkAccess(evt('GET /v1/schema', { iam: { userArn: 'arn:example:admin' } }), config),
    ).toMatchObject({ ok: false, statusCode: 401 });
    expect(
      checkAccess(
        evt('GET /v1/schema', { iam: { userArn: 'arn:x' }, jwt: { claims: accessClaims(admin) } }),
        config,
      ),
    ).toMatchObject({ ok: false, statusCode: 401 });
  });

  it('names the user as user:<sub> and carries the username separately', () => {
    const res = asUser('PUT /v1/schema', accessClaims(admin));
    expect(res).toMatchObject({
      ok: true,
      route: 'PUT /v1/schema',
      principal: {
        kind: 'user',
        actor: 'user:11111111-2222-3333-4444-555555555555',
        username: 'pat',
      },
    });
  });
});

describe('IAM routes', () => {
  it('treats a verified IAM caller on /iam/v1 as an administrator on every route', () => {
    for (const route of Object.keys(EXPECTED)) {
      const iamRoute = route.replace(' /v1/', ' /iam/v1/');
      expect(
        checkAccess(evt(iamRoute, { iam: { userArn: 'arn:example:role/ops' } }), config),
      ).toEqual({ ok: true, route, principal: { kind: 'iam', actor: 'arn:example:role/ops' } });
    }
  });

  it('never grants IAM authority from the prefix alone or from a token', () => {
    for (const authorizer of [
      undefined,
      {},
      { iam: {} },
      { iam: { userArn: '' } },
      { iam: { userArn: 5 } },
      { jwt: { claims: accessClaims({ 'cognito:groups': ['muster-administrator'] }) } },
      {
        iam: { userArn: 'arn:x' },
        jwt: { claims: accessClaims({ 'cognito:groups': ['muster-administrator'] }) },
      },
    ]) {
      expect(
        checkAccess(evt('PUT /iam/v1/schema', authorizer), config),
        JSON.stringify(authorizer),
      ).toMatchObject({ ok: false, statusCode: 401 });
    }
  });
});

describe('group claim parsing', () => {
  it('reads the JSON array of a raw token and the bracketed string the gateway passes', () => {
    const both = ['operator', 'auditor'];
    expect([...rolesFrom(['muster-operator', 'muster-auditor'])]).toEqual(both);
    expect([...rolesFrom('[muster-operator muster-auditor]')]).toEqual(both);
    expect([...rolesFrom('muster-operator')]).toEqual(['operator']);
  });

  it('ignores names it does not recognize, near misses and non-strings', () => {
    expect(
      rolesFrom(['admin', 'Muster-Administrator', 'muster-administrators', 1, null]).size,
    ).toBe(0);
    expect(rolesFrom('[__proto__ constructor toString]').size).toBe(0);
    expect(rolesFrom('[muster-administrator,muster-operator]').size).toBe(0);
    // A group literally named "muster-administrator" (quotes included) is not the role, in
    // either serialization; neither is a JSON-looking string.
    expect(rolesFrom('["muster-administrator"]').size).toBe(0);
    expect(rolesFrom(['"muster-administrator"']).size).toBe(0);
    expect(rolesFrom('["muster-operator","muster-auditor"]').size).toBe(0);
    expect(rolesFrom(undefined).size).toBe(0);
  });
});
