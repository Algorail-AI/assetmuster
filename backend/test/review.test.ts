/* eslint-disable @typescript-eslint/no-explicit-any -- these tests assert on SDK command and response shapes */
import { compileSchema, type NormalizedObservation } from '@muster/shared';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createHandler, DynamoReadStore } from '../src/read/handler.js';
import {
  getReview,
  itemIdOf,
  listReviews,
  MAX_MONTH_QUERIES,
  type ReviewStore,
  type StoredReport,
  type StoredReview,
} from '../src/read/review.js';
import type { ReadStore } from '../src/read/service.js';
import { silentLog } from './fakes.js';

const schema = compileSchema({
  schemaVersion: '1.0',
  assetTypes: [
    { name: 'server', label: 'Server' },
    { name: 'printer', label: 'Printer' },
  ],
  identifierTypes: [
    { name: 'vm-id', label: 'VM', strength: 'strong', namespace: { kind: 'global' } },
    {
      name: 'serial',
      label: 'Serial',
      strength: 'strong',
      namespace: { kind: 'field', field: 'vendor' },
    },
    {
      name: 'tag',
      label: 'Tag',
      strength: 'strong',
      namespace: { kind: 'field', field: 'owner' },
    },
  ],
  fields: [
    { name: 'hostname', label: 'Hostname', type: 'string' },
    { name: 'vendor', label: 'Vendor', type: 'string' },
    { name: 'owner', label: 'Owner', type: 'email', sensitivity: 'confidential' },
    { name: 'site', label: 'Site', type: 'string', sensitivity: 'public' },
  ],
});

const NOW = new Date('2026-10-25T12:00:00.000Z');
const asset = (n: number) => `01JASSET${String(n).padStart(18, '0')}`;
const rid = (n: number) => `R${n.toString(16).padStart(32, '0')}`;

function review(receivedAt: string, n: number, over: Partial<StoredReview> = {}): StoredReview {
  return {
    pk: `REVIEW#${receivedAt.slice(0, 7)}`,
    sk: `${receivedAt}#${rid(n)}`,
    reviewId: rid(n),
    status: 'open',
    createdAt: receivedAt,
    occurrence: { sourceId: 'cmdb', observationId: `obs-${n}`, instance: `i-${n}`, receivedAt },
    parked: {
      reason: 'ambiguous',
      candidates: [asset(1), asset(2)],
      rules: [{ rule: 'vm-id', count: 2 }],
      total: 2,
      candidatesHash: 'h',
    },
    ...over,
  };
}

function observation(over: Partial<NormalizedObservation> = {}): NormalizedObservation {
  return {
    sourceId: 'cmdb',
    observationId: 'obs-1',
    observedAt: '2026-10-25T09:00:00.000Z',
    receivedAt: '2026-10-25T09:00:01.000Z',
    assetType: 'server',
    observationMode: 'snapshot',
    scope: ['hostname', 'owner', 'site'],
    identifiers: [
      { type: 'vm-id', namespace: '', value: 'VM-1', normalized: 'vm-1', strength: 'strong' },
      {
        type: 'serial',
        namespace: 'attr:vendor#acme',
        value: 'S1',
        normalized: 'S1',
        strength: 'strong',
      },
      {
        type: 'tag',
        namespace: 'attr:owner#person@example.com',
        value: 'T1',
        normalized: 'T1',
        strength: 'strong',
      },
    ],
    attributes: {
      hostname: 'web-01',
      owner: 'person@example.com',
      site: null,
      retiredField: 'gone',
    },
    artifacts: [],
    schemaVersion: '1.0',
    schemaRevision: 'rev-1',
    sourceRegistryVersion: 'reg-1',
    ...over,
  };
}

function current(n: number, assetType = 'server') {
  return {
    pk: `ASSET#${asset(n)}`,
    sk: 'CURRENT',
    assetId: asset(n),
    assetType,
    lastObservedAt: '2026-10-24T10:00:00.000000000Z',
    sources: [{ sourceId: 'cmdb' }],
    attributes: {
      hostname: { value: `h${n}`, provenance: {} },
      owner: { value: 'other@example.com', provenance: {} },
    },
  };
}

/**
 * Review items by month, behaving like a DynamoDB query with a filter: `limit` counts the items
 * read, before the open-only filter, and `last` is the last one read when the month has more.
 */
function fakeStore(
  items: StoredReview[],
  opts: {
    activated?: string;
    reports?: Record<string, StoredReport>;
    records?: Record<string, Record<string, unknown>>;
  } = {},
): ReadStore & ReviewStore & { queries: { month: string; after?: string; limit: number }[] } {
  const queries: { month: string; after?: string; limit: number }[] = [];
  return {
    queries,
    async listOpenReviews(month, after, limit) {
      queries.push({ month, ...(after ? { after } : {}), limit });
      const sorted = items
        .filter((i) => i.pk === `REVIEW#${month}` && (!after || i.sk < after))
        .sort((a, b) => (a.sk < b.sk ? 1 : -1));
      const read = sorted.slice(0, limit);
      return {
        items: read.filter((i) => i.status === 'open'),
        ...(sorted.length > limit ? { last: read.at(-1)!.sk } : {}),
      };
    },
    async getReview(month, sk) {
      return items.find((i) => i.pk === `REVIEW#${month}` && i.sk === sk);
    },
    async getReport(sourceId, observationId) {
      return opts.reports?.[`${sourceId}/${observationId}`];
    },
    async firstActivation() {
      return 'activated' in opts ? opts.activated : '2026-08-03T00:00:00.000Z';
    },
    async listType() {
      return { assetIds: [], more: false };
    },
    async getCurrent(ids) {
      const all = opts.records ?? { [asset(1)]: current(1), [asset(2)]: current(2) };
      return new Map(ids.filter((i) => all[i]).map((i) => [i, all[i]!]));
    },
    async getActiveSchema() {
      return schema;
    },
  };
}

type Listed = {
  items: { itemId: string; reason: string; candidateCount: number; [k: string]: unknown }[];
  nextCursor?: string;
};
const list = async (store: ReviewStore, q: { cursor?: string; limit?: string } = {}) => {
  const r = await listReviews(store, q, NOW);
  return { status: r.statusCode, body: r.body as Listed };
};

describe('listReviews', () => {
  const items = [
    review('2026-10-25T08:00:00.000Z', 1),
    review('2026-10-20T08:00:00.000Z', 2),
    review('2026-10-19T08:00:00.000Z', 3, { status: 'decided' }),
    review('2026-09-30T23:59:59.999Z', 4),
    // August: the month schema version 1 was activated, after two empty months' worth of gap.
    review('2026-08-03T00:00:01.000Z', 5, {
      parked: {
        reason: 'holder-overflow',
        candidates: [asset(1)],
        rules: [{ rule: 'host', count: 26, truncated: true }],
        truncated: true,
        countAtLeast: 26,
      },
    }),
  ];

  it('lists open items newest first across months, paging with a cursor', async () => {
    const store = fakeStore(items);
    const first = await list(store, { limit: '2' });
    expect(first.status).toBe(200);
    expect(first.body.items.map((i) => i.reviewId)).toEqual([rid(1), rid(2)]);
    expect(first.body.items[0]).toEqual({
      itemId: `2026-10-25T08:00:00.000Z~${rid(1)}`,
      reviewId: rid(1),
      status: 'open',
      createdAt: '2026-10-25T08:00:00.000Z',
      sourceId: 'cmdb',
      observationId: 'obs-1',
      receivedAt: '2026-10-25T08:00:00.000Z',
      reason: 'ambiguous',
      candidateCount: 2,
    });
    const second = await list(store, { limit: '2', cursor: first.body.nextCursor! });
    // The decided item is skipped; the walk crosses into September and then August.
    expect(second.body.items.map((i) => i.reviewId)).toEqual([rid(4), rid(5)]);
    expect(second.body.items[1]).toMatchObject({
      reason: 'holder-overflow',
      candidateCount: 26,
      candidateCountIsMinimum: true,
    });
    expect(second.body.nextCursor).toBeUndefined();
    // August is the first month, so the walk never reads July.
    expect(store.queries.map((q) => q.month)).not.toContain('2026-07');
  });

  it('starts at the month a minute ahead, so an item from a clock just past midnight is not missed', async () => {
    const store = fakeStore([review('2026-11-01T00:00:00.010Z', 9)]);
    const r = await listReviews(store, {}, new Date('2026-10-31T23:59:59.990Z'));
    expect((r.body as Listed).items.map((i) => i.reviewId)).toEqual([rid(9)]);
  });

  it('is empty before any schema was activated', async () => {
    const r = await list(fakeStore(items, { activated: undefined }));
    expect(r).toEqual({ status: 200, body: { items: [] } });
  });

  it('hands back a cursor after a bounded number of reads, however many months are empty', async () => {
    const store = fakeStore([review('2020-01-15T00:00:00.000Z', 7)], {
      activated: '2020-01-01T00:00:00.000Z',
    });
    let r = await list(store);
    expect(store.queries).toHaveLength(MAX_MONTH_QUERIES);
    expect(r.body.items).toEqual([]);
    let pages = 1;
    while (r.body.nextCursor && r.body.items.length === 0) {
      r = await list(store, { cursor: r.body.nextCursor });
      pages++;
    }
    expect(r.body.items.map((i) => i.reviewId)).toEqual([rid(7)]);
    expect(r.body.nextCursor).toBeUndefined();
    expect(pages).toBe(Math.ceil(82 / MAX_MONTH_QUERIES));
  });

  it('continues inside a month when the read stopped part-way through it', async () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      review(`2026-10-2${i}T00:00:00.000Z`, 20 + i, { status: i % 2 ? 'open' : 'decided' }),
    );
    const r = await list(fakeStore(many), { limit: '1' });
    expect(r.body.items.map((i) => i.reviewId)).toEqual([rid(23)]);
    const next = await list(fakeStore(many), { limit: '5', cursor: r.body.nextCursor! });
    expect(next.body.items.map((i) => i.reviewId)).toEqual([rid(21)]);
  });

  it('refuses a bad limit and a cursor that is not one, or points outside the walk', async () => {
    const store = fakeStore(items);
    for (const limit of ['0', '101', 'x', '1.5'])
      expect((await list(store, { limit })).status).toBe(400);
    const c = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    for (const cursor of [
      'garbage',
      c({ v: 2, m: '2026-10' }),
      c({ v: 1, m: '2026-13' }),
      c({ v: 1, m: '2026-07' }), // before the first activation
      c({ v: 1, m: '2026-12' }), // after now
      c({ v: 1, m: '2026-10', s: `2026-09-01T00:00:00.000Z#${rid(1)}` }), // another month's key
      c({ v: 1, m: '2026-10', s: 'SOURCE#x' }),
    ])
      expect((await list(store, { cursor })).status, cursor).toBe(400);
    expect((await list(fakeStore([], { activated: undefined }), { cursor: 'x' })).status).toBe(400);
  });
});

describe('getReview', () => {
  const item = review('2026-10-25T08:00:00.000Z', 1);
  const id = itemIdOf(item.sk);
  const hot: StoredReport = {
    instance: 'i-1',
    receivedAt: '2026-10-25T08:00:00.000Z',
    observation: observation(),
  };

  it('returns the item, its report masked as on the asset page, and its candidates', async () => {
    const store = fakeStore([item], { reports: { 'cmdb/obs-1': hot } });
    const r = await getReview(store, id);
    expect(r.statusCode).toBe(200);
    const body = r.body as any;
    expect(body.item).toMatchObject({
      itemId: id,
      instance: 'i-1',
      reason: 'ambiguous',
      rules: [{ rule: 'vm-id', count: 2 }],
    });
    expect(body.report).toEqual({
      observedAt: '2026-10-25T09:00:00.000Z',
      receivedAt: '2026-10-25T08:00:00.000Z',
      assetType: 'server',
      observationMode: 'snapshot',
      schemaRevision: 'rev-1',
      identifiers: [
        { type: 'vm-id', strength: 'strong', value: 'VM-1', normalized: 'vm-1' },
        { type: 'serial', strength: 'strong', value: 'S1', namespace: 'attr:vendor#acme' },
        // Namespaced by a confidential field's value: the namespace is masked with it.
        { type: 'tag', strength: 'strong', value: 'T1', namespace: { masked: true } },
      ],
      attributes: {
        hostname: { value: 'web-01' },
        owner: { masked: true },
        site: { value: null },
        // Not in the active schema: masked, so an unknown field fails closed.
        retiredField: { masked: true },
      },
      artifactCount: 0,
    });
    expect(body.candidates).toEqual([
      {
        assetId: asset(1),
        assetType: 'server',
        lastObservedAt: '2026-10-24T10:00:00.000000000Z',
        sourceCount: 1,
        attributes: { hostname: { value: 'h1' }, owner: { masked: true } },
      },
      expect.objectContaining({ assetId: asset(2) }),
    ]);
    expect(JSON.stringify(body)).not.toContain('example.com');
    expect(body.reportUnavailable).toBeUndefined();
  });

  it('shows each candidate with its own type, and one not merged yet as pending', async () => {
    const store = fakeStore([item], { records: { [asset(1)]: current(1, 'printer') } });
    const body = (await getReview(store, id)).body as any;
    expect(body.candidates).toEqual([
      expect.objectContaining({ assetId: asset(1), assetType: 'printer' }),
      { assetId: asset(2), pending: true },
    ]);
  });

  it('says the report is unavailable once it is out of the table, or the key holds another occurrence', async () => {
    const gone = (await getReview(fakeStore([item]), id)).body as any;
    expect(gone.reportUnavailable).toBe(true);
    expect(gone.report).toBeUndefined();
    const other = fakeStore([item], { reports: { 'cmdb/obs-1': { ...hot, instance: 'i-other' } } });
    expect(((await getReview(other, id)).body as any).reportUnavailable).toBe(true);
    const legacy = fakeStore([item], {
      reports: { 'cmdb/obs-1': { observation: hot.observation } },
    });
    expect(((await getReview(legacy, id)).body as any).reportUnavailable).toBe(true);
  });

  it('is 404 for an unknown or malformed id, and when no schema is active', async () => {
    const store = fakeStore([item]);
    for (const bad of [
      '',
      'x',
      `2026-10-25T08:00:00.000Z~${rid(2)}`,
      `2026-10-25T08:00:00.000Z#${rid(1)}`,
      `2026-10-25~${rid(1)}`,
      `2026-10-25T08:00:00.000Z~R1`,
      `SOURCE#x~${rid(1)}`,
    ])
      expect((await getReview(store, bad)).statusCode, bad).toBe(404);
    const noSchema = { ...store, getActiveSchema: async () => undefined };
    expect((await getReview(noSchema, id)).body).toEqual({ error: 'no active schema' });
  });
});

describe('review routes', () => {
  const issuer = 'https://issuer.example.com/pool';
  const claims = (role: string) => ({
    iss: issuer,
    token_use: 'access',
    client_id: 'web',
    sub: 'u1',
    'cognito:groups': [`muster-${role}`],
  });
  const event = (routeKey: string, role: string, extra: Partial<APIGatewayProxyEventV2> = {}) =>
    ({
      routeKey,
      rawPath: '/v1/review',
      headers: {},
      requestContext: { requestId: 'gw-1', authorizer: { jwt: { claims: claims(role) } } },
      ...extra,
    }) as unknown as APIGatewayProxyEventV2;
  const item = review('2026-10-25T08:00:00.000Z', 1);
  const handler = createHandler({
    store: fakeStore([item]),
    access: { issuer, clientIds: ['web'] },
    log: silentLog,
    now: () => NOW,
  });
  const status = async (e: APIGatewayProxyEventV2) =>
    ((await handler(e)) as { statusCode: number }).statusCode;

  it('serves stewards, auditors and administrators, and refuses operators and readers', async () => {
    const one = {
      pathParameters: { itemId: encodeURIComponent(itemIdOf(item.sk)) },
    };
    for (const role of ['administrator', 'steward', 'auditor']) {
      expect(await status(event('GET /v1/review', role)), role).toBe(200);
      expect(await status(event('GET /v1/review/{itemId}', role, one)), role).toBe(200);
    }
    for (const role of ['operator', 'reader']) {
      expect(await status(event('GET /v1/review', role)), role).toBe(403);
      expect(await status(event('GET /v1/review/{itemId}', role, one)), role).toBe(403);
    }
    const listed = JSON.parse(
      ((await handler(event('GET /v1/review', 'steward'))) as { body: string }).body,
    );
    expect(listed.requestId).toBe('gw-1');
    expect(listed.items).toHaveLength(1);
    expect(
      await status(
        event('GET /v1/review/{itemId}', 'steward', { pathParameters: { itemId: '%E0' } }),
      ),
    ).toBe(404);
  });
});

describe('DynamoReadStore review reads', () => {
  function doc(answer: (cmd: any) => unknown) {
    const sent: any[] = [];
    return {
      sent,
      client: {
        async send(cmd: any) {
          sent.push(cmd);
          return answer(cmd);
        },
      },
    };
  }
  const TABLES = { inventory: 'inv', control: 'ctl', observations: 'obs' };
  const names = (input: any) =>
    String(input.ProjectionExpression)
      .split(', ')
      .map((n) => input.ExpressionAttributeNames[n]);

  it('queries one month newest first, open items only, with a projection of review attributes', async () => {
    const d = doc(() => ({
      Items: [review('2026-10-25T08:00:00.000Z', 1)],
      LastEvaluatedKey: { pk: 'REVIEW#2026-10', sk: 'k' },
    }));
    const store = new DynamoReadStore(d.client as never, TABLES);
    const r = await store.listOpenReviews('2026-10', 'after-key', 3);
    expect(r.last).toBe('k');
    expect(r.items).toHaveLength(1);
    const input = d.sent[0].input;
    expect(input).toMatchObject({
      TableName: 'ctl',
      ScanIndexForward: false,
      Limit: 3,
      ExclusiveStartKey: { pk: 'REVIEW#2026-10', sk: 'after-key' },
      ExpressionAttributeValues: { ':pk': 'REVIEW#2026-10', ':open': 'open' },
    });
    expect(input.ExpressionAttributeNames[input.KeyConditionExpression.split(' ')[0]]).toBe('pk');
    expect(input.ExpressionAttributeNames[input.FilterExpression.split(' ')[0]]).toBe('status');
    expect(names(input)).toEqual([
      'pk',
      'sk',
      'kind',
      'reviewId',
      'status',
      'createdAt',
      'updatedAt',
      'occurrence',
      'parked',
    ]);
    const end = new DynamoReadStore(doc(() => ({})).client as never, TABLES);
    expect(await end.listOpenReviews('2026-10', undefined, 3)).toEqual({ items: [] });
  });

  it('reads one review, a report and the first activation by key, each with a projection', async () => {
    const d = doc((cmd) => {
      const t = cmd.input.TableName;
      if (t === 'obs') return { Item: { observation: observation(), instance: 'i-1' } };
      if (cmd.input.Key.pk === 'SCHEMA') return { Item: { activatedAt: '2026-08-03T00:00:00Z' } };
      return { Item: { ...review('2026-10-25T08:00:00.000Z', 1), kind: 'review' } };
    });
    const store = new DynamoReadStore(d.client as never, TABLES);
    expect(await store.getReview('2026-10', 'sk-1')).toMatchObject({ reviewId: rid(1) });
    expect(d.sent[0].input).toMatchObject({
      TableName: 'ctl',
      Key: { pk: 'REVIEW#2026-10', sk: 'sk-1' },
    });
    expect(names(d.sent[0].input)).toContain('parked');
    expect(await store.getReport('cmdb', 'obs#1')).toMatchObject({ instance: 'i-1' });
    expect(d.sent[1].input).toMatchObject({
      TableName: 'obs',
      Key: { pk: 'SRC#cmdb', sk: 'OBS#obs%231' },
    });
    expect(names(d.sent[1].input)).toEqual(['pk', 'sk', 'instance', 'receivedAt', 'observation']);
    expect(await store.firstActivation()).toBe('2026-08-03T00:00:00Z');
    expect(d.sent[2].input).toMatchObject({
      TableName: 'ctl',
      Key: { pk: 'SCHEMA', sk: 'V#000001' },
      ProjectionExpression: 'activatedAt',
    });
  });

  it('treats anything at a review key that is not a review item as absent', async () => {
    const store = new DynamoReadStore(
      doc(() => ({ Item: { pk: 'REVIEW#2026-10', sk: 'x' } })).client as never,
      TABLES,
    );
    expect(await store.getReview('2026-10', 'x')).toBeUndefined();
    const empty = new DynamoReadStore(doc(() => ({})).client as never, TABLES);
    expect(await empty.getReport('cmdb', 'o')).toBeUndefined();
    expect(await empty.firstActivation()).toBeUndefined();
  });
});
