import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createHandler as createAdminHandler } from '../src/admin/handler.js';
import { clientRequestIdFrom, parseJsonBody, requestIdFrom } from '../src/http.js';
import { createHandler as createIngestHandler } from '../src/ingest/handler.js';
import { controlKeys, evidenceKeys, observationKeys } from '../src/keys.js';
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

  it('parses JSON bodies with a byte cap and content-type check', () => {
    expect(parseJsonBody(event({ body: '{"a":1}' }), 100).value).toEqual({ a: 1 });
    expect(parseJsonBody(event({ body: 'x'.repeat(200) }), 100).problem).toMatch(/limit/);
    expect(parseJsonBody(event({ body: '{' }), 100).problem).toMatch(/not valid JSON/);
    expect(
      parseJsonBody(event({ body: '{}', headers: { 'content-type': 'text/plain' } }), 100).problem,
    ).toMatch(/content-type/);
    expect(
      parseJsonBody(
        event({ body: Buffer.from('{"b":2}').toString('base64'), isBase64Encoded: true }),
        100,
      ).value,
    ).toEqual({ b: 2 });
  });

  it('builds percent-encoded keys', () => {
    expect(observationKeys.observation('src#1', 'o%2')).toEqual({
      pk: 'SRC#src%231',
      sk: 'OBS#o%252',
    });
    expect(controlKeys.schemaVersion(7).sk).toBe('V#000007');
    expect(evidenceKeys.raw('s', '2026-09-09T12:00:00.000Z', 'r')).toBe('raw/s/2026/09/09/r.json');
    // An observation id is one path component: slashes and dot segments cannot escape the prefix.
    expect(evidenceKeys.observation('s', '2026-09-09T12:00:00.000Z', 'a/../../x')).toBe(
      'observations/s/2026/09/09/a%2F..%2F..%2Fx.json',
    );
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
  const build = () => {
    const control = new FakeControlStore();
    const handler = createIngestHandler({
      control,
      observations: new FakeObservationStore(),
      evidence: new FakeEvidenceStore(),
      maxBatchSize: 10,
      observationHotDays: 1,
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
});

describe('admin handler', () => {
  it('routes and reports unknown routes', async () => {
    const handler = createAdminHandler({
      control: new FakeControlStore(),
      identity: new FakeIdentity(),
      now: () => new Date(),
    });
    const r = (await handler(event({ method: 'GET', path: '/v1/sources' }))) as {
      statusCode: number;
      body: string;
    };
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ requestId: 'gw-req-1', sources: [] });
    expect(
      (
        (await handler(event({ method: 'DELETE', path: '/v1/sources/x' }))) as {
          statusCode: number;
        }
      ).statusCode,
    ).toBe(404);
    expect(
      ((await handler(event({ method: 'GET', path: '/v1/schema' }))) as { statusCode: number })
        .statusCode,
    ).toBe(404);
  });
});
