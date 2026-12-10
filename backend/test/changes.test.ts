/* eslint-disable @typescript-eslint/no-explicit-any -- these tests assert on response and SDK shapes */
import { compileSchema, DEFAULT_CLEARANCE } from '@muster/shared';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { changeItems } from '../src/processing/change-log.js';
import { getChanges, PAGE_BYTES, type ChangeItem, type ChangeStore } from '../src/read/changes.js';
import { CHANGE_ATTRIBUTES, createHandler, DynamoReadStore } from '../src/read/handler.js';
import { estimateItemBytes } from '../src/store/item-size.js';
import { readSchemaOf, silentLog } from './fakes.js';

const schema = compileSchema({
  schemaVersion: '1.0',
  assetTypes: [{ name: 'server', label: 'Server' }],
  identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
  fields: [
    { name: 'hostname', label: 'Hostname', type: 'string' },
    { name: 'owner', label: 'Owner', type: 'email', sensitivity: 'confidential' },
    { name: 'secret', label: 'Secret', type: 'string', sensitivity: 'restricted' },
    { name: 'blob', label: 'Blob', type: 'string' },
  ],
});

const ASSET = '01JASSET000000000000000001';
const OTHER = '01JASSET000000000000000002';
const prov = (obs: string) => ({ sourceId: 'cmdb', observationId: obs, rule: 'precedence:x' });
const rec = (attrs: Record<string, unknown>) => ({
  assetId: ASSET,
  assetType: 'server',
  curationState: 'discovered',
  attributes: Object.fromEntries(
    Object.entries(attrs).map(([k, v]) => [
      k,
      { value: v, provenance: prov(`o-${String(v).slice(0, 8)}`) },
    ]),
  ),
  sources: [{ sourceId: 'cmdb' }],
  artifacts: [],
  schemaRevision: '1',
});

/** `n` entries: generation 1 creates the record, each later one changes the hostname. */
function history(n: number, extra: Record<string, unknown> = {}): ChangeItem[] {
  const items: ChangeItem[] = [];
  let before: Record<string, unknown> | undefined;
  for (let g = 1; g <= n; g++) {
    const after = rec({ hostname: `h${g}`, owner: 'person@example.com', ...extra });
    items.push(
      ...changeItems(
        {
          assetId: ASSET,
          mergeGen: g,
          kind: 'merge',
          at: `2026-11-03T00:00:${String(g % 60).padStart(2, '0')}Z`,
        },
        before,
        after,
      ),
    );
    before = after;
  }
  return items;
}

/**
 * DynamoDB's semantics for one partition: newest first by sort key, `sk < below`, from the
 * exclusive start key, at most `limit` items and at most `maxBytes` read per page.
 */
function fakeStore(
  items: ChangeItem[],
  opts: { record?: boolean; maxBytes?: number } = {},
): ChangeStore & { queries: { below?: number; limit: number }[] } {
  const queries: { below?: number; limit: number }[] = [];
  return {
    queries,
    listType: async () => ({ assetIds: [], more: false }),
    getActiveSchema: async () => readSchemaOf(schema),
    async getCurrent(ids) {
      return new Map(
        opts.record === false ? [] : ids.filter((i) => i === ASSET).map((i) => [i, rec({})]),
      );
    },
    async queryChanges(assetId, below, start, limit) {
      queries.push({ ...(below !== undefined ? { below } : {}), limit });
      const all = items
        .filter((i) => i.pk === `CHANGE#${assetId}`)
        .filter((i) => below === undefined || i.sk < `${String(below).padStart(12, '0')}#`)
        .sort((a, b) => (a.sk < b.sk ? 1 : -1));
      let from = start ? all.findIndex((i) => i.sk === start.sk) + 1 : 0;
      const out: ChangeItem[] = [];
      let bytes = 0;
      while (from < all.length && out.length < limit && bytes < (opts.maxBytes ?? 1024 * 1024)) {
        bytes += estimateItemBytes(all[from]!);
        out.push(all[from++]!);
      }
      const last = out.at(-1);
      return {
        items: structuredClone(out),
        ...(from < all.length && last ? { next: { pk: last.pk, sk: last.sk } } : {}),
      };
    },
  };
}

const body = (r: { body: unknown }) => r.body as Record<string, any>;

describe('getChanges', () => {
  it('lists entries newest first, whole, with the report and rule behind each value', async () => {
    const r = await getChanges(fakeStore(history(3)), ASSET, {}, 'internal');
    expect(r.statusCode).toBe(200);
    const changes = body(r).changes as Record<string, any>[];
    expect(changes.map((c) => c.mergeGen)).toEqual([3, 2, 1]);
    expect(changes[0]).toMatchObject({
      kind: 'merge',
      at: '2026-11-03T00:00:03Z',
      fields: [
        {
          field: 'hostname',
          before: { value: 'h2', provenance: prov('o-h2') },
          after: { value: 'h3', provenance: prov('o-h3') },
        },
      ],
    });
    expect(changes[2]!.created).toBe(true);
    expect(body(r).nextCursor).toBeUndefined();
  });

  it("masks confidential and restricted fields by the record's rule, keeping only the name", async () => {
    const items = history(2, { secret: 's3cr3t' });
    const changes = body(await getChanges(fakeStore(items), ASSET, {}, 'internal'))
      .changes as any[];
    const created = changes.at(-1)!;
    expect(created.fields).toEqual([
      { field: 'hostname', after: { value: 'h1', provenance: prov('o-h1') } },
      { field: 'owner', masked: true, reason: 'clearance' },
      { field: 'secret', masked: true, reason: 'clearance' },
    ]);
    expect(JSON.stringify(changes)).not.toContain('person@example.com');
    expect(JSON.stringify(changes)).not.toContain('s3cr3t');
  });

  it('masks a field the active schema does not define', async () => {
    const items = history(1, { gone: 'old value' });
    const [entry] = body(await getChanges(fakeStore(items), ASSET, {}, 'internal'))
      .changes as any[];
    expect(entry.fields).toContainEqual({ field: 'gone', masked: true, reason: 'not-applicable' });
    expect(JSON.stringify(entry)).not.toContain('old value');
  });

  it('pages by whole entries with an opaque cursor, with no gaps or repeats', async () => {
    const store = fakeStore(history(30));
    const seen: number[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const r = body(
        await getChanges(store, ASSET, { limit: '12', ...(cursor ? { cursor } : {}) }, 'internal'),
      );
      seen.push(...(r.changes as { mergeGen: number }[]).map((c) => c.mergeGen));
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(Array.from({ length: 30 }, (_, i) => 30 - i));
  });

  it('assembles an entry whose parts a DynamoDB page split, and stops a page near 1 MB', async () => {
    // Each change about 220 KB (before and after), so each entry is three parts, and DynamoDB
    // pages of about 300 KB split every entry.
    const big = (g: number) => ({
      blob: `${g}`.repeat(110_000),
      hostname: `${g}`.repeat(110_000),
      owner: `${g}`.repeat(110_000),
    });
    const items: ChangeItem[] = [];
    let before: Record<string, unknown> | undefined;
    for (let g = 1; g <= 4; g++) {
      const after = rec(big(g));
      items.push(
        ...changeItems({ assetId: ASSET, mergeGen: g, kind: 'merge', at: 't' }, before, after),
      );
      before = after;
    }
    const parts = items.filter((i) => i.mergeGen === 4).length;
    expect(parts).toBe(3);
    const store = fakeStore(items, { maxBytes: 300 * 1024 });
    const first = body(await getChanges(store, ASSET, {}, 'internal'));
    // About 660 KB an entry: the second would pass 1 MB, so the page stops after the first.
    expect(first.changes.map((c: any) => c.mergeGen)).toEqual([4]);
    expect(first.changes[0].incomplete).toBeUndefined();
    expect(first.changes[0].fields.map((f: any) => f.field)).toEqual(['blob', 'hostname', 'owner']);
    expect(PAGE_BYTES).toBe(1024 * 1024);
    const second = body(await getChanges(store, ASSET, { cursor: first.nextCursor }, 'internal'));
    expect(second.changes.map((c: any) => c.mergeGen)).toEqual([3]);
  });

  it('reads an entry again when a part is not yet visible, before paging past it', async () => {
    const items: ChangeItem[] = [];
    for (const g of [3, 2, 1]) {
      const parts = g === 2 ? 2 : 1;
      for (let part = 0; part < parts; part++)
        items.push({
          pk: `CHANGE#${ASSET}`,
          sk: `${String(g).padStart(12, '0')}#${part}`,
          assetId: ASSET,
          mergeGen: g,
          part,
          parts,
          kind: 'merge',
          at: 't',
          // The header, on part 0, names the asset's type, as the change log writes it.
          ...(part === 0 ? { assetType: 'server' } : {}),
          fields: [{ field: 'hostname', after: { value: `h${g}.${part}`, provenance: prov('o') } }],
        });
    }
    const store = fakeStore(items);
    // The first query sees generation 2's part 0 but not yet its part 1, as a query can while
    // the transaction commits; the re-read sees both.
    const query = store.queryChanges.bind(store);
    let first = true;
    store.queryChanges = async (...args) => {
      const r = await query(...args);
      if (first) {
        first = false;
        return { ...r, items: r.items.filter((i) => i.sk !== '000000000002#1') };
      }
      return r;
    };
    const changes = body(await getChanges(store, ASSET, {}, 'internal')).changes as any[];
    expect(changes.map((c) => [c.mergeGen, c.incomplete ?? false])).toEqual([
      [3, false],
      [2, false],
      [1, false],
    ]);
    expect(changes[1].fields.map((f: any) => f.after.value)).toEqual(['h2.0', 'h2.1']);
    expect(store.queries.at(-1)).toEqual({ below: 3, limit: 3 });
  });

  it('passes a truncated entry through with the changed field names', async () => {
    const items = changeItems(
      { assetId: ASSET, mergeGen: 1, kind: 'merge', at: 't' },
      undefined,
      rec(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}`, 'x'.repeat(100_000)]))),
    );
    const [entry] = body(await getChanges(fakeStore(items), ASSET, {}, 'internal'))
      .changes as any[];
    expect(entry).toMatchObject({ truncated: true, fields: [] });
    expect(entry.changedFields).toHaveLength(12);
  });

  it('flags an entry missing a part rather than joining it to another', async () => {
    const items = history(3).filter((i) => !(i.mergeGen === 2));
    const two = history(3).find((i) => i.mergeGen === 2)!;
    // Generation 2 as a two-part entry whose part 0 is lost.
    items.push({ ...two, sk: '000000000002#1', part: 1, parts: 2 });
    const changes = body(await getChanges(fakeStore(items), ASSET, {}, 'internal'))
      .changes as any[];
    expect(changes.map((c) => [c.mergeGen, c.incomplete ?? false])).toEqual([
      [3, false],
      [2, true],
      [1, false],
    ]);
  });

  it('answers an empty list for an asset with no history yet, and 404 for none at all', async () => {
    const r = await getChanges(fakeStore([]), ASSET, {}, 'internal');
    expect(r).toEqual({ statusCode: 200, body: { assetId: ASSET, changes: [] } });
    expect(
      (await getChanges(fakeStore([], { record: false }), ASSET, {}, 'internal')).statusCode,
    ).toBe(404);
    expect((await getChanges(fakeStore([]), 'not-an-id', {}, 'internal')).statusCode).toBe(404);
  });

  it('refuses a bad limit, a garbage cursor, and a cursor for another asset', async () => {
    const store = fakeStore(history(30));
    for (const limit of ['0', '101', 'x', '1.5'])
      expect((await getChanges(store, ASSET, { limit }, 'internal')).statusCode).toBe(400);
    expect((await getChanges(store, ASSET, { cursor: 'garbage' }, 'internal')).statusCode).toBe(
      400,
    );
    const page = body(await getChanges(store, ASSET, { limit: '2' }, 'internal'));
    expect(
      (await getChanges(store, OTHER, { cursor: page.nextCursor }, 'internal')).statusCode,
    ).toBe(400);
    for (const g of [0, 1_000_000_000_000, 1.5]) {
      const forged = Buffer.from(JSON.stringify({ v: 1, a: ASSET, g })).toString('base64url');
      expect(
        (await getChanges(store, ASSET, { cursor: forged }, 'internal')).statusCode,
        String(g),
      ).toBe(400);
    }
  });

  it('every attribute a change item can carry is one the read role may fetch', () => {
    const items = [
      ...history(2),
      ...changeItems(
        { assetId: ASSET, mergeGen: 9, kind: 'rebuild', at: 't', runId: 'r' },
        { ...rec({}), blocked: true, curationState: 'x' },
        { ...rec({}), artifacts: [{ sha256: 'a' }] },
      ),
      ...changeItems({ assetId: ASSET, mergeGen: 10, kind: 'merge', at: 't' }, rec({}), {
        ...rec(
          Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}`, 'x'.repeat(100_000)])),
        ),
        sources: [],
      }),
    ];
    const seen = new Set(items.flatMap((i) => Object.keys(i)));
    for (const k of seen) expect(CHANGE_ATTRIBUTES, k).toContain(k);
  });
});

describe('the changes route', () => {
  const issuer = 'https://issuer.example.com/pool';
  const handler = createHandler({
    store: {
      ...fakeStore(history(2)),
      queryIndex: async () => ({ entries: [], done: true }),
      listOpenReviews: async () => ({ items: [] }),
      getReview: async () => undefined,
      getReport: async () => undefined,
    },
    access: { issuer, clientIds: ['web'] },
    clearance: DEFAULT_CLEARANCE,
    log: silentLog,
  });
  const event = (groups?: string[]) =>
    ({
      routeKey: 'GET /v1/assets/{assetId}/changes',
      rawPath: `/v1/assets/${ASSET}/changes`,
      headers: {},
      pathParameters: { assetId: ASSET },
      requestContext: {
        requestId: 'gw-1',
        ...(groups
          ? {
              authorizer: {
                jwt: {
                  claims: {
                    iss: issuer,
                    token_use: 'access',
                    client_id: 'web',
                    sub: 'u1',
                    'cognito:groups': groups,
                  },
                },
              },
            }
          : {}),
      },
    }) as unknown as APIGatewayProxyEventV2;

  it('lets every role read history, and refuses a caller without a token or a role', async () => {
    for (const g of ['administrator', 'steward', 'operator', 'auditor', 'reader']) {
      const r = (await handler(event([`muster-${g}`]))) as { statusCode: number; body: string };
      expect(r.statusCode, g).toBe(200);
      expect(JSON.parse(r.body).changes).toHaveLength(2);
    }
    expect(((await handler(event())) as { statusCode: number }).statusCode).toBe(401);
    expect(((await handler(event([]))) as { statusCode: number }).statusCode).toBe(403);
  });
});

describe('DynamoReadStore.queryChanges', () => {
  it("queries one asset's history partition newest first, projected, below a generation", async () => {
    const sent: any[] = [];
    const doc = {
      async send(cmd: any) {
        sent.push(cmd);
        return {
          Items: [{ pk: `CHANGE#${ASSET}`, sk: '000000000004#0' }],
          LastEvaluatedKey: { k: 1 },
        };
      },
    };
    const store = new DynamoReadStore(doc as never, {
      inventory: 'inv',
      control: 'ctl',
      observations: 'obs',
    });
    const r = await store.queryChanges(ASSET, 5, { pk: 'p', sk: 's' }, 30);
    expect(r).toEqual({ items: [{ pk: `CHANGE#${ASSET}`, sk: '000000000004#0' }], next: { k: 1 } });
    expect(sent[0].input).toMatchObject({
      TableName: 'inv',
      KeyConditionExpression: 'pk = :pk AND sk < :below',
      ExpressionAttributeValues: { ':pk': `CHANGE#${ASSET}`, ':below': '000000000005#' },
      // Strongly consistent: a committed entry is read whole.
      ConsistentRead: true,
      ScanIndexForward: false,
      Limit: 30,
      ExclusiveStartKey: { pk: 'p', sk: 's' },
    });
    expect(Object.values(sent[0].input.ExpressionAttributeNames).sort()).toEqual(
      [...CHANGE_ATTRIBUTES].sort(),
    );
    await store.queryChanges(ASSET, undefined, undefined, 3);
    expect(sent[1].input.KeyConditionExpression).toBe('pk = :pk');
    expect(sent[1].input.ExpressionAttributeValues).toEqual({ ':pk': `CHANGE#${ASSET}` });
  });
});
