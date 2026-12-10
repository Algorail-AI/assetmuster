import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DEFAULT_CLEARANCE, parseConfigText } from '@muster/shared';
import { describe, expect, it } from 'vitest';
import { createHandler as createAdminHandler } from '../src/admin/handler.js';
import { clientRequestIdFrom, parseJsonBody, requestIdFrom } from '../src/http.js';
import { createHandler as createIngestHandler } from '../src/ingest/handler.js';
import { controlKeys, evidenceKeys, keyRef, observationKeys } from '../src/keys.js';
import { createLogger } from '../src/logging.js';
import {
  FakeControlStore,
  FakeEvidenceStore,
  FakeIdentity,
  FakeObservationStore,
} from './fakes.js';

type EventOptions = Partial<APIGatewayProxyEventV2> & {
  method?: string;
  path?: string;
  claims?: Record<string, unknown>;
  scopes?: string[];
};

function event(over: EventOptions = {}): APIGatewayProxyEventV2 {
  const { method = 'POST', path = '/v1/observations', claims, scopes, ...rest } = over;
  const requestContext = {
    accountId: '123456789012',
    apiId: 'api',
    domainName: 'example.com',
    domainPrefix: 'x',
    http: { method, path, protocol: 'HTTP/1.1', sourceIp: '192.0.2.1', userAgent: 'test' },
    requestId: 'gw-req-1',
    routeKey: `${method} ${path}`,
    stage: '$default',
    time: 'now',
    timeEpoch: 0,
    ...(claims ? { authorizer: { jwt: { claims, scopes: scopes ?? [] } } } : {}),
  } as unknown as APIGatewayProxyEventV2['requestContext'];
  return {
    version: '2.0',
    routeKey: `${method} ${path}`,
    rawPath: path,
    rawQueryString: '',
    headers: { 'content-type': 'application/json' },
    requestContext,
    isBase64Encoded: false,
    ...rest,
  } as APIGatewayProxyEventV2;
}

const SCOPE = 'muster-ingest/observations:write';

describe('http helpers', () => {
  it('never lets the caller choose the request id; echoes theirs separately', () => {
    expect(requestIdFrom(event({ headers: { 'x-request-id': 'abc-123' } }))).toBe('gw-req-1');
    expect(clientRequestIdFrom(event({ headers: { 'x-request-id': 'abc-123' } }))).toBe('abc-123');
    expect(
      clientRequestIdFrom(event({ headers: { 'x-request-id': 'bad id with spaces' } })),
    ).toBeUndefined();
    expect(clientRequestIdFrom(event())).toBeUndefined();
  });

  it('parses JSON bodies with a byte cap and content-type check, refusing with a status and a fixed message', () => {
    const CANARY = 'CANARY-limit-in-the-body-2Gh';
    expect(parseJsonBody(event({ body: '{"a":1}' }), 100)).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonBody(event({ body: 'x'.repeat(200) }), 100)).toEqual({
      ok: false,
      status: 413,
      message: 'request body is larger than 100 bytes',
    });
    // The parser's own message quotes the body; the reply does not.
    expect(parseJsonBody(event({ body: `{"note": limit-${CANARY}}` }), 100)).toEqual({
      ok: false,
      status: 400,
      message: 'body is not valid JSON',
    });
    expect(
      parseJsonBody(
        event({ body: '{}', headers: { 'content-type': `text/plain; limit=${CANARY}` } }),
        100,
      ),
    ).toEqual({ ok: false, status: 400, message: 'content-type must be application/json' });
    expect(parseJsonBody(event({ body: undefined }), 100)).toEqual({
      ok: false,
      status: 400,
      message: 'request body is required',
    });
    expect(
      parseJsonBody(
        event({ body: Buffer.from('{"b":2}').toString('base64'), isBase64Encoded: true }),
        100,
      ),
    ).toEqual({ ok: true, value: { b: 2 } });
  });

  it('builds percent-encoded keys', () => {
    expect(observationKeys.observation('src#1', 'o%2')).toEqual({
      pk: 'SRC#src%231',
      sk: 'OBS#o%252',
    });
    expect(controlKeys.schemaVersion(7).sk).toBe('V#000007');
    expect(evidenceKeys.raw('s', '2026-09-09T12:00:00.000Z', 'r')).toBe('raw/s/2026/09/09/r.json');
    // Each data element is one path component: slashes and dot segments cannot escape the prefix.
    expect(evidenceKeys.occurrence('s/x', '2026-09-09T12:00:00.000Z', 'a/../../x', '01J/..')).toBe(
      'observations/2026-09-09/s%2Fx/a%2F..%2F..%2Fx/01J%2F...json',
    );
    expect(observationKeys.todo('src#1', 'o%2', '01J0')).toEqual({
      pk: 'TODO#src%231#o%252',
      sk: '01J0',
    });
  });

  it("refers to a key by the start of its SHA-256, as the operations guide's command computes it", () => {
    // printf '%s' '["SRC#cmdb","OBS#obs-1"]' | sha256sum | cut -c1-16
    expect(keyRef({ pk: 'SRC#cmdb', sk: 'OBS#obs-1' })).toBe('ref 63cb4f41f5c50223');
    // The guide's own command, hashed as the shell would: the text between the quotes, as is.
    const guide = readFileSync(
      new URL('../../docs/operations/deployment.md', import.meta.url),
      'utf8',
    );
    const command = /`printf '%s' '([^']+)' \| sha256sum \| cut -c1-16`/.exec(guide);
    expect(command, 'the command in docs/operations/deployment.md').not.toBeNull();
    const [pk, sk] = JSON.parse(command![1]!) as [string, string];
    expect(keyRef({ pk, sk })).toBe(
      `ref ${createHash('sha256').update(command![1]!, 'utf8').digest('hex').slice(0, 16)}`,
    );
    expect(keyRef({ pk, sk })).toBe('ref 63cb4f41f5c50223');
    // An object key is hashed as its own text.
    expect(keyRef('observations/2026-09-09/s/o/i.json')).toBe(
      `ref ${createHash('sha256').update('observations/2026-09-09/s/o/i.json').digest('hex').slice(0, 16)}`,
    );
  });

  it('gives two different table keys different references, even when their parts hold the separator', () => {
    // Joined with " / ", both pairs read "a / b / c".
    const one = keyRef({ pk: 'a / b', sk: 'c' });
    const two = keyRef({ pk: 'a', sk: 'b / c' });
    expect(one).toMatch(/^ref [0-9a-f]{16}$/);
    expect(two).toMatch(/^ref [0-9a-f]{16}$/);
    expect(one).not.toBe(two);
  });

  it('redacts secrets in logs at any depth', () => {
    const lines: string[] = [];
    const log = createLogger({ service: 't' }, (l) => lines.push(l));
    log.info('x', {
      clientSecret: 'shh',
      authorization: 'Bearer y',
      fine: 'ok',
      nested: { credentials: { clientSecret: 'deep' }, list: [{ token: 't' }] },
    });
    expect(lines[0]).toContain('"clientSecret":"[redacted]"');
    expect(lines[0]).toContain('"authorization":"[redacted]"');
    expect(lines[0]).toContain('"credentials":"[redacted]"');
    expect(lines[0]).toContain('"token":"[redacted]"');
    expect(lines[0]).not.toContain('deep');
    expect(lines[0]).toContain('"fine":"ok"');
  });
});

describe('ingest handler', () => {
  const build = (paused = false) => {
    const control = new FakeControlStore();
    const handler = createIngestHandler({
      paused,
      control,
      observations: new FakeObservationStore(),
      evidence: new FakeEvidenceStore(),
      maxBatchSize: 10,
      observationHotDays: 400,
      now: () => new Date('2026-09-09T12:00:00Z'),
      requiredScope: SCOPE,
    });
    return { control, handler };
  };
  const status = (r: unknown) => (r as { statusCode: number }).statusCode;

  it('requires a client identity and the ingest scope', async () => {
    const { handler } = build();
    expect(status(await handler(event({ body: '{}' })))).toBe(401);
    expect(
      status(await handler(event({ body: '{}', claims: { client_id: 'c1' }, scopes: [] }))),
    ).toBe(403);
    expect(
      status(await handler(event({ body: '{}', claims: { client_id: 'c1' }, scopes: [SCOPE] }))),
    ).toBe(403);
    // Lambda-authorizer shape: context.clientId / context.scope.
    const lambdaShaped = event({ body: '{}' });
    (lambdaShaped.requestContext as unknown as { authorizer: unknown }).authorizer = {
      lambda: { clientId: 'c1', scope: SCOPE },
    };
    expect(status(await handler(lambdaShaped))).toBe(403); // known identity, but no collector registered for it
  });

  it('answers 503 with Retry-After while ingestion is paused, before reading anything', async () => {
    const { control, handler } = build(true);
    let reads = 0;
    control.getCollectorByClientId = async () => {
      reads++;
      return undefined;
    };
    const r = (await handler(
      event({ body: '{}', claims: { client_id: 'c1' }, scopes: [SCOPE] }),
    )) as { statusCode: number; headers: Record<string, string>; body: string };
    expect(r.statusCode).toBe(503);
    expect(r.headers['retry-after']).toBe('300');
    expect(JSON.parse(r.body)).toMatchObject({ requestId: 'gw-req-1', error: /paused/ });
    expect(reads).toBe(0);
    // Off, the same request goes on to the collector lookup.
    const off = build();
    expect(
      status(
        await off.handler(event({ body: '{}', claims: { client_id: 'c1' }, scopes: [SCOPE] })),
      ),
    ).toBe(403);
  });

  it('rejects malformed bodies before touching stores and echoes the request id', async () => {
    const { control, handler } = build();
    await control.createCollector({
      collectorId: 'c',
      displayName: 'c',
      sourceIds: ['s'],
      clientId: 'c1',
      registryVersion: 'r',
      enabled: true,
      createdAt: 'x',
      updatedAt: 'x',
    });
    const bad = (await handler(
      event({ body: '{', claims: { client_id: 'c1' }, scopes: [SCOPE] }),
    )) as { statusCode: number; body: string };
    expect(bad.statusCode).toBe(400);
    expect(JSON.parse(bad.body).requestId).toBe('gw-req-1');
  });

  it('chooses 400 or 413 from what the parser found, never from its text, and repeats no body text', async () => {
    const { control, handler } = build();
    await control.createCollector({
      collectorId: 'c',
      displayName: 'c',
      sourceIds: ['s'],
      clientId: 'c1',
      registryVersion: 'r',
      enabled: true,
      createdAt: 'x',
      updatedAt: 'x',
    });
    const CANARY = 'CANARY-limit-in-the-body-6Tp';
    const send = async (over: EventOptions) =>
      (await handler(event({ claims: { client_id: 'c1' }, scopes: [SCOPE], ...over }))) as {
        statusCode: number;
        body: string;
      };
    // Malformed JSON, and a content type, that both contain the word "limit".
    const malformed = await send({ body: `{"over the limit": ${CANARY}}` });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body).not.toContain(CANARY);
    const typed = await send({
      body: '{}',
      headers: { 'content-type': `text/plain; limit=${CANARY}` },
    });
    expect(typed.statusCode).toBe(400);
    expect(typed.body).not.toContain(CANARY);
    // Genuinely too large.
    const big = await send({ body: JSON.stringify({ pad: 'x'.repeat(6 * 1024 * 1024) }) });
    expect(big.statusCode).toBe(413);
  });
});

describe('admin handler', () => {
  const ISSUER = 'https://cognito-idp.example.com/people-pool';
  const access = { issuer: ISSUER, clientIds: ['web-client'] };
  const user = (groups: string[]) => ({
    iss: ISSUER,
    token_use: 'access',
    client_id: 'web-client',
    sub: 'sub-1',
    username: 'pat',
    'cognito:groups': `[${groups.join(' ')}]`,
  });
  type Result = { statusCode: number; body: string };
  function setup(paused = false) {
    const lines: Record<string, unknown>[] = [];
    const handler = createAdminHandler({
      paused,
      control: new FakeControlStore(),
      identity: new FakeIdentity(),
      access,
      clearance: DEFAULT_CLEARANCE,
      now: () => new Date('2026-10-03T12:00:00Z'),
      log: createLogger({ service: 'admin' }, (l) => lines.push(JSON.parse(l))),
    });
    const call = async (
      method: string,
      routeKey: string,
      path: string,
      auth: { claims?: Record<string, unknown>; iam?: string },
      body?: unknown,
    ) => {
      const e = event({
        method,
        path,
        ...(auth.claims ? { claims: auth.claims } : {}),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      e.routeKey = `${method} ${routeKey}`;
      if (auth.iam)
        (e.requestContext as unknown as { authorizer: unknown }).authorizer = {
          iam: { userArn: auth.iam },
        };
      return (await handler(e)) as Result;
    };
    return { call, lines };
  }

  it('serves a permitted user and refuses an unpermitted one before reading the body', async () => {
    const { call } = setup();
    const r = await call('GET', '/v1/sources', '/v1/sources', { claims: user(['muster-auditor']) });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ requestId: 'gw-req-1', sources: [] });
    const denied = await call('PUT', '/v1/schema', '/v1/schema', {
      claims: user(['muster-reader']),
    });
    expect(denied.statusCode).toBe(403); // not 400, although there is no body
    expect(JSON.parse(denied.body)).toMatchObject({ requestId: 'gw-req-1', error: /roles/ });
    const none = await call('GET', '/v1/schema', '/v1/schema', {});
    expect(none.statusCode).toBe(401);
  });

  it('serves the same handlers under /iam/v1 for an IAM caller', async () => {
    const { call, lines } = setup();
    const r = await call(
      'PUT',
      '/iam/v1/sources/{sourceId}',
      '/iam/v1/sources/new%20src',
      {
        iam: 'arn:example:role/ops',
      },
      {},
    );
    // The id is decoded from the path after the prefix is removed; validation then runs.
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body)).toMatchObject({ error: 'invalid source id' });
    expect(
      (await call('GET', '/iam/v1/collectors', '/iam/v1/collectors', { iam: 'arn:x' })).statusCode,
    ).toBe(200);
    expect(lines.some((l) => l.actor === 'arn:x')).toBe(false); // reads write no audit line
  });

  it('records the user as the actor of a change, with their username', async () => {
    const { call, lines } = setup();
    const r = await call(
      'PUT',
      '/v1/collectors/{collectorId}',
      '/v1/collectors/nope',
      {
        claims: user(['muster-administrator']),
      },
      { enabled: false },
    );
    expect(r.statusCode).toBe(404);
    const denied = await call('DELETE', '/v1/collectors/{collectorId}', '/v1/collectors/c1', {
      claims: user(['muster-operator']),
    });
    expect(denied.statusCode).toBe(403);
    const warn = lines.find((l) => l.message === 'access denied')!;
    expect(warn).toMatchObject({
      level: 'warn',
      routeKey: 'DELETE /v1/collectors/{collectorId}',
      reason: 'your roles do not permit this action',
    });
    const schema = readFileSync(
      new URL('../../config/example-schema.yaml', import.meta.url),
      'utf8',
    );
    const put = await call(
      'PUT',
      '/v1/schema',
      '/v1/schema',
      {
        claims: user(['muster-administrator']),
      },
      parseConfigText(schema),
    );
    expect(put.statusCode).toBe(201);
    expect(lines.find((l) => l.message === 'audit')).toMatchObject({
      action: 'schema.activate',
      actor: 'user:sub-1',
      actorName: 'pat',
    });
  });

  it('answers 404 when the path does not fit the matched route, and 400 for a bad body', async () => {
    const { call } = setup();
    const admin = { claims: user(['muster-administrator']) };
    expect((await call('GET', '/v1/sources/{sourceId}', '/v1/sources/a/b', admin)).statusCode).toBe(
      404,
    );
    expect(
      (await call('GET', '/v1/sources/{sourceId}', '/v1/sources/%E0%A4%A', admin)).statusCode,
    ).toBe(404);
    expect((await call('GET', '/v1/sources/{sourceId}', '/v1/sources/x', admin)).statusCode).toBe(
      404,
    );
    expect((await call('POST', '/v1/collectors', '/v1/collectors', admin)).statusCode).toBe(400);
  });

  it('refuses every write while configuration is paused, after the access check; reads go on', async () => {
    const { call } = setup(true);
    const admin = { claims: user(['muster-administrator']) };
    for (const [method, route, path] of [
      ['PUT', '/v1/schema', '/v1/schema'],
      ['PUT', '/v1/sources/{sourceId}', '/v1/sources/s1'],
      ['POST', '/v1/collectors', '/v1/collectors'],
      ['PUT', '/v1/collectors/{collectorId}', '/v1/collectors/c1'],
      ['DELETE', '/v1/collectors/{collectorId}', '/v1/collectors/c1'],
    ] as const) {
      const r = (await call(method, route, path, admin, {})) as Result & {
        headers: Record<string, string>;
      };
      expect(r.statusCode, `${method} ${route}`).toBe(503);
      expect(r.headers['retry-after']).toBe('300');
    }
    const iam = await call('PUT', '/iam/v1/schema', '/iam/v1/schema', { iam: 'arn:x' }, {});
    expect(iam.statusCode).toBe(503);
    expect((await call('GET', '/v1/sources', '/v1/sources', admin)).statusCode).toBe(200);
    expect((await call('GET', '/v1/schema', '/v1/schema', admin)).statusCode).toBe(404);
    // Who may not write learns that first.
    const reader = await call('PUT', '/v1/schema', '/v1/schema', {
      claims: user(['muster-reader']),
    });
    expect(reader.statusCode).toBe(403);
  });
});
