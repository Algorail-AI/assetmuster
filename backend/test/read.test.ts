/* eslint-disable @typescript-eslint/no-explicit-any -- these tests assert on SDK command and response shapes */
import { compileSchema, DEFAULT_CLEARANCE } from '@muster/shared';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createHandler, DynamoReadStore, readDynamoClient } from '../src/read/handler.js';
import type { ReviewStore } from '../src/read/review.js';
import { BOUNDED_REQUESTS } from '../src/store/bounded-requests.js';
import type { ChangeStore } from '../src/read/changes.js';
import type { SearchStore } from '../src/read/search.js';
import { getAsset, listAssets, ReadDeadline, type Deadline } from '../src/read/service.js';
import { SchemaUnavailable } from '../src/store/schema-revisions.js';
import { readSchemaOf, silentLog } from './fakes.js';

const schema = compileSchema({
  schemaVersion: '1.0',
  assetTypes: [
    { name: 'server', label: 'Server' },
    { name: 'printer', label: 'Printer' },
  ],
  identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
  fields: [
    { name: 'hostname', label: 'Hostname', type: 'string' },
    { name: 'owner', label: 'Owner', type: 'email', sensitivity: 'confidential' },
    { name: 'secret', label: 'Secret', type: 'string', sensitivity: 'restricted' },
    { name: 'notes', label: 'Notes', type: 'string', display: false },
    { name: 'site', label: 'Site', type: 'string', sensitivity: 'internal' },
  ],
});

const id = (n: number) => `01JASSET${String(n).padStart(18, '0')}`;
const prov = { sourceId: 'cmdb', rule: 'precedence:x' };

function record(n: number) {
  return {
    pk: `ASSET#${id(n)}`,
    sk: 'CURRENT',
    assetId: id(n),
    assetType: 'server',
    lastObservedAt: '2026-10-17T10:00:00.000000000Z',
    updatedAt: '2026-10-17T11:00:00.000000000Z',
    sources: [{ sourceId: 'cmdb' }],
    attributes: {
      hostname: { value: `h${n}`, provenance: prov },
      owner: { value: 'person@example.com', provenance: prov },
      secret: { value: 'x', provenance: prov },
      notes: { value: 'long', provenance: prov },
      site: { value: 'bldg-1', provenance: prov },
      unknownField: { value: 'y', provenance: prov },
    },
  };
}

const TABLES = { inventory: 'inv', control: 'ctl', observations: 'obs' };

/** A review store with no reviews, for the asset tests. */
const noReviews: ReviewStore = {
  listOpenReviews: async () => ({ items: [] }),
  getReview: async () => undefined,
  getReport: async () => undefined,
};

function fakeStore(
  count: number,
  merged = (n: number) => n % 5 !== 0,
): SearchStore & ReviewStore & ChangeStore & { calls: unknown[] } {
  const all = Array.from({ length: count }, (_, i) => id(i + 1));
  const calls: unknown[] = [];
  return {
    ...noReviews,
    calls,
    queryIndex: async () => ({ entries: [], done: true }),
    queryChanges: async () => ({ items: [] }),
    async listType(type, startAfter, limit) {
      calls.push({ type, startAfter, limit });
      const from = startAfter ? all.indexOf(startAfter) + 1 : 0;
      const ids = type === 'server' ? all.slice(from, from + limit) : [];
      return { assetIds: ids, more: from + limit < all.length && type === 'server' };
    },
    async getCurrent(ids) {
      return new Map(
        ids
          .filter((x) => merged(Number(x.slice(-18))))
          .map((x) => [x, record(Number(x.slice(-18)))]),
      );
    },
    async getActiveSchema() {
      return readSchemaOf(schema);
    },
  };
}

describe('listAssets', () => {
  it('pages with an opaque cursor and returns masked summaries of the display fields', async () => {
    const store = fakeStore(30);
    const first = (await listAssets(store, { type: 'server', limit: '10' }, 'internal')).body as {
      assets: Record<string, any>[];
      columns: string[];
      nextCursor?: string;
    };
    expect(first.assets).toHaveLength(10);
    expect(first.columns).toEqual(['hostname', 'owner', 'secret', 'site']);
    expect(first.assets[0]).toMatchObject({
      assetId: id(1),
      sourceCount: 1,
      attributes: {
        hostname: { value: 'h1' },
        owner: { masked: true, reason: 'clearance' },
        secret: { masked: true, reason: 'clearance' },
        site: { value: 'bldg-1' },
      },
    });
    // Not merged yet: listed as pending, never an error.
    expect(first.assets[4]).toEqual({ assetId: id(5), assetType: 'server', pending: true });
    expect(JSON.stringify(first)).not.toContain('person@example.com');
    const second = (
      await listAssets(
        store,
        { type: 'server', limit: '10', cursor: first.nextCursor! },
        'internal',
      )
    ).body as {
      assets: { assetId: string }[];
    };
    expect(second.assets[0]!.assetId).toBe(id(11));
    const last = (
      await listAssets(
        store,
        { type: 'server', limit: '25', cursor: first.nextCursor! },
        'internal',
      )
    ).body as {
      nextCursor?: string;
    };
    expect(last.nextCursor).toBeUndefined();
  });

  it('refuses a missing or unknown type, a bad limit, and a cursor from another list', async () => {
    const store = fakeStore(5);
    expect((await listAssets(store, {}, 'internal')).statusCode).toBe(400);
    expect((await listAssets(store, { type: 'boat' }, 'internal')).statusCode).toBe(400);
    for (const limit of ['0', '101', 'x', '1.5'])
      expect((await listAssets(store, { type: 'server', limit }, 'internal')).statusCode).toBe(400);
    const page = (await listAssets(fakeStore(30), { type: 'server', limit: '2' }, 'internal'))
      .body as {
      nextCursor: string;
    };
    expect(
      (await listAssets(store, { type: 'printer', cursor: page.nextCursor }, 'internal'))
        .statusCode,
    ).toBe(400);
    expect(
      (await listAssets(store, { type: 'server', cursor: 'garbage' }, 'internal')).statusCode,
    ).toBe(400);
    const forged = Buffer.from(JSON.stringify({ v: 1, t: 'server', a: '../x' })).toString(
      'base64url',
    );
    expect(
      (await listAssets(store, { type: 'server', cursor: forged }, 'internal')).statusCode,
    ).toBe(400);
  });

  it('says so when no schema is active', async () => {
    const store = { ...fakeStore(1), getActiveSchema: async () => undefined };
    expect((await listAssets(store, { type: 'server' }, 'internal')).statusCode).toBe(404);
  });
});

describe('getAsset', () => {
  it('returns every attribute with provenance, masking confidential, restricted and unknown fields', async () => {
    const r = await getAsset(fakeStore(3), id(2), 'internal');
    expect(r.statusCode).toBe(200);
    const asset = (r.body as { asset: Record<string, any> }).asset;
    expect(asset).not.toHaveProperty('pk');
    expect(asset.attributes.hostname).toEqual({ value: 'h2', provenance: prov });
    expect(asset.attributes.notes).toEqual({ value: 'long', provenance: prov });
    expect(asset.attributes.owner).toEqual({ masked: true, reason: 'clearance' });
    expect(asset.attributes.secret).toEqual({ masked: true, reason: 'clearance' });
    expect(asset.attributes.unknownField).toEqual({ masked: true, reason: 'not-applicable' });
    expect(JSON.stringify(r.body)).not.toContain('person@example.com');
  });

  it('is 404 for an unknown or malformed id', async () => {
    expect((await getAsset(fakeStore(3), id(5), 'internal')).statusCode).toBe(404);
    expect((await getAsset(fakeStore(3), 'not-an-id', 'internal')).statusCode).toBe(404);
  });
});

describe('read handler', () => {
  const issuer = 'https://issuer.example.com/pool';
  const event = (
    routeKey: string,
    claims?: Record<string, unknown>,
    extra: Partial<APIGatewayProxyEventV2> = {},
  ) =>
    ({
      routeKey,
      rawPath: '/v1/assets',
      headers: {},
      requestContext: {
        requestId: 'gw-1',
        ...(claims ? { authorizer: { jwt: { claims } } } : {}),
      },
      ...extra,
    }) as unknown as APIGatewayProxyEventV2;
  const reader = {
    iss: issuer,
    token_use: 'access',
    client_id: 'web',
    sub: 'u1',
    'cognito:groups': ['muster-reader'],
  };
  const handler = createHandler({
    store: fakeStore(3),
    access: { issuer, clientIds: ['web'] },
    clearance: DEFAULT_CLEARANCE,
    log: silentLog,
  });

  it('lets every role read, and refuses a caller without a token', async () => {
    const ok = await handler(
      event('GET /v1/assets', reader, { queryStringParameters: { type: 'server' } }),
    );
    expect((ok as { statusCode: number }).statusCode).toBe(200);
    const one = await handler(
      event('GET /v1/assets/{assetId}', reader, { pathParameters: { assetId: id(1) } }),
    );
    expect((one as { statusCode: number }).statusCode).toBe(200);
    const anon = await handler(event('GET /v1/assets'));
    expect((anon as { statusCode: number }).statusCode).toBe(401);
    const noRole = await handler(event('GET /v1/assets', { ...reader, 'cognito:groups': [] }));
    expect((noRole as { statusCode: number }).statusCode).toBe(403);
  });
});

describe('DynamoReadStore', () => {
  function doc(answer: (cmd: any, n: number) => unknown) {
    const sent: any[] = [];
    return {
      sent,
      client: {
        async send(cmd: any) {
          sent.push(cmd);
          return answer(cmd, sent.length - 1);
        },
      },
    };
  }

  it('lists a type with one extra item to tell whether another page exists', async () => {
    const d = doc(() => ({ Items: [{ assetId: id(1) }, { assetId: id(2) }, { assetId: id(3) }] }));
    const store = new DynamoReadStore(d.client as never, TABLES, async () => undefined);
    expect(await store.listType('server', id(0), 2)).toEqual({
      assetIds: [id(1), id(2)],
      more: true,
    });
    expect(d.sent[0].input).toMatchObject({
      ExpressionAttributeValues: { ':pk': 'TYPE#server', ':a': 'ASSET#' },
      Limit: 3,
      ExclusiveStartKey: { pk: 'TYPE#server', sk: `ASSET#${id(0)}` },
    });
    const last = new DynamoReadStore(
      doc(() => ({ Items: [{ assetId: id(1) }] })).client as never,
      TABLES,
      async () => undefined,
    );
    expect(await last.listType('server', undefined, 2)).toEqual({ assetIds: [id(1)], more: false });
    // A query that stopped at 1 MB read before its limit still has another page.
    const capped = new DynamoReadStore(
      doc(() => ({
        Items: [{ assetId: id(1) }],
        LastEvaluatedKey: { pk: 'TYPE#server', sk: `ASSET#${id(1)}` },
      })).client as never,
      TABLES,
      async () => undefined,
    );
    expect(await capped.listType('server', undefined, 2)).toEqual({
      assetIds: [id(1)],
      more: true,
    });
  });

  it('batch-reads current records and retries unprocessed keys', async () => {
    const d = doc((_c, n) =>
      n === 0
        ? {
            Responses: { inv: [{ assetId: id(1), sk: 'CURRENT' }] },
            UnprocessedKeys: { inv: { Keys: [{ pk: `ASSET#${id(2)}`, sk: 'CURRENT' }] } },
          }
        : { Responses: { inv: [{ assetId: id(2), sk: 'CURRENT' }] } },
    );
    const store = new DynamoReadStore(d.client as never, TABLES, async () => undefined);
    const got = await store.getCurrent([id(1), id(2)]);
    expect([...got.keys()]).toEqual([id(1), id(2)]);
    expect(d.sent).toHaveLength(2);
  });
});

describe('read handler errors', () => {
  const issuer = 'https://issuer.example.com/pool';
  const claims = {
    iss: issuer,
    token_use: 'access',
    client_id: 'web',
    sub: 'u1',
    'cognito:groups': ['muster-reader'],
  };
  const ev = (routeKey: string, extra: Record<string, unknown> = {}) =>
    ({
      routeKey,
      rawPath: '/v1/assets',
      headers: {},
      requestContext: { requestId: 'gw', authorizer: { jwt: { claims } } },
      ...extra,
    }) as never;

  it('answers 500 with a request id when the store fails, and 404 for a malformed path', async () => {
    const failing = createHandler({
      store: {
        ...fakeStore(1),
        queryIndex: async () => ({ entries: [], done: true }),
        listType: async () => {
          throw new Error('boom');
        },
      },
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log: silentLog,
    });
    const r = (await failing(
      ev('GET /v1/assets', { queryStringParameters: { type: 'server' } }),
    )) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(500);
    expect(JSON.parse(r.body).requestId).toBe('gw');
    const h = createHandler({
      store: fakeStore(1),
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log: silentLog,
    });
    const bad = (await h(
      ev('GET /v1/assets/{assetId}', { pathParameters: { assetId: '%E0%A4%A' } }),
    )) as { statusCode: number };
    expect(bad.statusCode).toBe(404);
  });
});

describe("the read functions' DynamoDB client", () => {
  it('makes at most three attempts at a call, each with bounded connection, request and socket times', async () => {
    const client = readDynamoClient();
    expect(await client.config.maxAttempts()).toBe(3);
    const handler = client.config.requestHandler as unknown as { configProvider: Promise<unknown> };
    expect(await handler.configProvider).toMatchObject(BOUNDED_REQUESTS);
  });
});

describe('DynamoReadStore: strong schema reads, projected attributes and blocked envelopes', () => {
  const doc = (answer: (cmd: any, n: number) => unknown) => {
    const sent: any[] = [];
    return {
      sent,
      client: {
        async send(cmd: any) {
          sent.push(cmd);
          return answer(cmd, sent.length - 1);
        },
      },
    };
  };

  it('reads the masking schema strongly and caches each immutable revision', async () => {
    const schemaDoc = {
      schemaVersion: '1.0',
      assetTypes: [{ name: 's', label: 's' }],
      identifierTypes: [
        { name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } },
      ],
      fields: [],
    };
    const d = doc((cmd) =>
      cmd.input.Key.sk === 'ACTIVE'
        ? { Item: { version: 2 } }
        : { Item: { version: Number(cmd.input.Key.sk.slice(2)), document: schemaDoc } },
    );
    const store = new DynamoReadStore(d.client as never, TABLES);
    const active = (await store.getActiveSchema())!;
    expect(active.compiled.assetTypes.has('s')).toBe(true);
    expect(active.revision).toBe(2);
    await store.getActiveSchema();
    expect(d.sent.every((c) => c.input.ConsistentRead === true)).toBe(true);
    // The pointer, the active revision, revision 1 for the lineage, then the pointer again.
    expect(d.sent.map((c) => c.input.Key.sk)).toEqual(['ACTIVE', 'V#000002', 'V#000001', 'ACTIVE']);
    const none = new DynamoReadStore(doc(() => ({})).client as never, TABLES);
    expect(await none.getActiveSchema()).toBeUndefined();
  });

  it('projects only current-record attributes and fails rather than report unread records missing', async () => {
    const d = doc(() => ({
      UnprocessedKeys: { inv: { Keys: [{ pk: `ASSET#${id(1)}`, sk: 'CURRENT' }] } },
    }));
    const store = new DynamoReadStore(d.client as never, TABLES, async () => undefined);
    await expect(store.getCurrent([id(1)])).rejects.toThrow(/could not all be read/);
    const req = d.sent[0].input.RequestItems.inv;
    expect(Object.values(req.ExpressionAttributeNames)).not.toContain('values');
    expect(Object.values(req.ExpressionAttributeNames)).toContain('attributes');
    expect(d.sent[0].input.RequestItems.inv.ProjectionExpression).toMatch(/^#a0/);
    const q = doc(() => ({ Items: [] }));
    await new DynamoReadStore(q.client as never, TABLES).listType('server', undefined, 5);
    expect(q.sent[0].input.ProjectionExpression).toBe('pk, sk, assetId');
  });

  it('presents a blocked envelope with empty sources and artifacts', async () => {
    const store = {
      ...fakeStore(1),
      getCurrent: async () =>
        new Map([
          [id(1), { assetId: id(1), assetType: 'server', blocked: true, sizes: { record: 999 } }],
        ]),
    };
    const r = await getAsset(store, id(1), 'internal');
    expect((r.body as { asset: Record<string, unknown> }).asset).toMatchObject({
      blocked: true,
      sources: [],
      artifacts: [],
      attributes: {},
    });
  });
});

describe('a schema that cannot be used answers 503 on every read route', () => {
  const schemaDocument = {
    schemaVersion: '1.0',
    assetTypes: [{ name: 'server', label: 'Server' }],
    identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
    fields: [{ name: 'hostname', label: 'Hostname', type: 'string', searchable: true }],
  };
  /** A control table holding `pointer` at ACTIVE and `revision` at version 2, read strongly. */
  const control = (pointer: unknown, revision: Record<string, unknown> | undefined) => {
    const sent: any[] = [];
    const client = {
      async send(cmd: any) {
        sent.push(cmd);
        if (cmd.input.Key?.sk === 'ACTIVE')
          return pointer === undefined ? {} : { Item: { version: pointer } };
        return { Item: revision };
      },
    };
    return { sent, store: new DynamoReadStore(client as never, TABLES) };
  };
  const revisions = (sent: any[]) => sent.filter((c) => c.input.Key?.sk !== 'ACTIVE').length;

  it('the store says the schema is unavailable for a pointer whose revision cannot be used, and caches nothing', async () => {
    const cases: [string, unknown, Record<string, unknown> | undefined][] = [
      ['missing revision', 2, undefined],
      ['mislabelled revision', 2, { version: 1, document: schemaDocument }],
      ['revision that does not compile', 2, { version: 2, document: { schemaVersion: 'x' } }],
      ['pointer as text', '2', { version: 2, document: schemaDocument }],
      ['pointer in a list', [2], { version: 2, document: schemaDocument }],
    ];
    for (const [label, pointer, revision] of cases) {
      const { sent, store } = control(pointer, revision);
      await expect(store.getActiveSchema(), label).rejects.toBeInstanceOf(SchemaUnavailable);
      await expect(store.getActiveSchema(), label).rejects.toBeInstanceOf(SchemaUnavailable);
      // Read again on the next request, never cached.
      expect(revisions(sent), label).toBe(typeof pointer === 'number' ? 2 : 0);
    }
    // A revision read that fails is retried on the next request.
    let fail = true;
    const client = {
      async send(cmd: any) {
        if (cmd.input.Key?.sk === 'ACTIVE') return { Item: { version: 2 } };
        if (fail) {
          fail = false;
          throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
        }
        return { Item: { version: 2, document: schemaDocument } };
      },
    };
    const flaky = new DynamoReadStore(client as never, TABLES);
    await expect(flaky.getActiveSchema()).rejects.toBeInstanceOf(SchemaUnavailable);
    expect((await flaky.getActiveSchema())!.compiled.assetTypes.has('server')).toBe(true);
    // Only an absent pointer is no schema at all.
    expect(await control(undefined, undefined).store.getActiveSchema()).toBeUndefined();
  });

  it('a request deadline that passes during the schema read is still the deadline', async () => {
    const stop = new AbortController();
    stop.abort();
    const { store } = control(2, { version: 2, document: schemaDocument });
    await expect(
      store.getActiveSchema({ expired: () => true, signal: stop.signal }),
    ).rejects.toBeInstanceOf(ReadDeadline);
  });

  it('answers 503 with the request id on the list, search, asset, history, review and export routes', async () => {
    const issuer = 'https://issuer.example.com/pool';
    const claims = {
      iss: issuer,
      token_use: 'access',
      client_id: 'web',
      sub: 'u1',
      'cognito:groups': ['muster-administrator'],
    };
    const { store: unusable } = control(2, undefined);
    const store = {
      ...fakeStore(3),
      getActiveSchema: (deadline?: Deadline) => unusable.getActiveSchema(deadline),
    };
    const handler = createHandler({
      store,
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log: silentLog,
    });
    const routes: [string, Partial<APIGatewayProxyEventV2>][] = [
      ['GET /v1/assets', { queryStringParameters: { type: 'server' } }],
      [
        'GET /v1/assets',
        {
          queryStringParameters: { type: 'server' },
          rawQueryString: 'type=server&where=hostname:equals:h1',
        },
      ],
      ['GET /v1/assets/{assetId}', { pathParameters: { assetId: id(1) } }],
      ['GET /v1/assets/{assetId}/changes', { pathParameters: { assetId: id(1) } }],
      [
        'GET /v1/review/{itemId}',
        { pathParameters: { itemId: `2026-10-25T08:00:00.000Z~R${'0'.repeat(32)}` } },
      ],
      ['GET /v1/assets.csv', { queryStringParameters: { type: 'server' } }],
    ];
    for (const [routeKey, extra] of routes) {
      const r = (await handler({
        routeKey,
        rawPath: '/v1/assets',
        headers: {},
        requestContext: { requestId: 'gw-9', authorizer: { jwt: { claims } } },
        ...extra,
      } as unknown as APIGatewayProxyEventV2)) as { statusCode: number; body: string };
      expect(r.statusCode, routeKey).toBe(503);
      expect(JSON.parse(r.body), routeKey).toMatchObject({ requestId: 'gw-9' });
    }
  });
});
