/* eslint-disable @typescript-eslint/no-explicit-any -- these tests assert on response and SDK command shapes */
import { compileSchema, type CompiledSchema } from '@muster/shared';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { indexItems, shardOf, type IndexItem } from '../src/field-index.js';
import { createHandler, DynamoReadStore } from '../src/read/handler.js';
import type { ReviewStore } from '../src/read/review.js';
import {
  INDEX_PAGE,
  MAX_CANDIDATES,
  MAX_FILTERS,
  SEARCH_HARD_STOP_MS,
  SEARCH_TIME_BUDGET_MS,
  searchAssets,
  type SearchQuery,
  type SearchStore,
} from '../src/read/search.js';
import { ReadDeadline } from '../src/read/service.js';
import { silentLog } from './fakes.js';

const schema = compileSchema({
  schemaVersion: '1.0',
  assetTypes: [
    { name: 'server', label: 'Server' },
    { name: 'printer', label: 'Printer' },
  ],
  identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
  fields: [
    { name: 'hostname', label: 'Hostname', type: 'string', searchable: true, sortable: true },
    {
      name: 'env',
      label: 'Environment',
      type: 'enum',
      allowedValues: ['prod', 'test', 'dev'],
      searchable: true,
      sortable: true,
      lowCardinality: true,
    },
    { name: 'cpus', label: 'CPUs', type: 'integer', searchable: true, sortable: true },
    { name: 'site', label: 'Site', type: 'string', searchable: true },
    { name: 'rack', label: 'Rack', type: 'string', sortable: true },
    { name: 'notes', label: 'Notes', type: 'string' },
    {
      name: 'owner',
      label: 'Owner',
      type: 'email',
      sensitivity: 'confidential',
      searchable: true,
      sortable: true,
    },
    { name: 'tray', label: 'Tray', type: 'string', searchable: true, appliesTo: ['printer'] },
  ],
});

const id = (n: number) => `01JASSET${String(n).padStart(18, '0')}`;
const prov = { sourceId: 'cmdb', rule: 'precedence:x' };
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

type Values = Record<string, unknown>;

function record(n: number, values: Values, assetType = 'server') {
  return {
    assetId: id(n),
    assetType,
    sources: [{ sourceId: 'cmdb' }],
    attributes: Object.fromEntries(
      Object.entries(values).map(([k, v]) => [k, { value: v, provenance: prov }]),
    ),
  };
}

const noReviews: ReviewStore = {
  listOpenReviews: async () => ({ items: [] }),
  getReview: async () => undefined,
  getReport: async () => undefined,
};

/** An in-memory inventory: records, and their index entries as the merge writes them. */
function fakeStore(
  records: Record<string, unknown>[],
  extra: IndexItem[] = [],
  active: CompiledSchema = schema,
) {
  const byId = new Map(records.map((r) => [String(r.assetId), r]));
  const index = [...records.flatMap((r) => indexItems(r, active)), ...extra];
  const queries: { partition: string; prefix: string; after?: string; descending: boolean }[] = [];
  const reads: string[][] = [];
  const store: SearchStore & ReviewStore = {
    ...noReviews,
    async queryIndex(partition, prefix, after, descending, limit) {
      queries.push({ partition, prefix, ...(after ? { after } : {}), descending });
      let items = index
        .filter((e) => e.pk === partition && e.sk.startsWith(prefix))
        .sort((a, b) => byBytes(a.sk, b.sk));
      if (descending) items.reverse();
      if (after !== undefined)
        items = items.filter((e) =>
          descending ? byBytes(e.sk, after) < 0 : byBytes(e.sk, after) > 0,
        );
      return {
        entries: items.slice(0, limit).map(({ sk, assetId }) => ({ sk, assetId })),
        done: items.length <= limit,
      };
    },
    async listType() {
      throw new Error('a search never lists the type');
    },
    async getCurrent(ids) {
      reads.push(ids);
      return new Map(
        ids.filter((x) => byId.has(x)).map((x) => [x, byId.get(x) as Record<string, unknown>]),
      );
    },
    async getActiveSchema() {
      return active;
    },
  };
  return { store, queries, reads, index };
}

const search = (store: SearchStore, q: Partial<SearchQuery>, clock?: () => number) =>
  searchAssets(store, { type: 'server', where: [], ...q }, clock);

/** Every page of a search, following its cursor. */
async function allPages(store: SearchStore, q: Partial<SearchQuery>) {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < 100; pages++) {
    const r = await search(store, { ...q, ...(cursor ? { cursor } : {}) });
    expect(r.statusCode).toBe(200);
    const body = r.body as { assets: { assetId: string }[]; nextCursor?: string };
    ids.push(...body.assets.map((a) => a.assetId));
    if (!body.nextCursor) return ids;
    cursor = body.nextCursor;
  }
  throw new Error('the search never ended');
}

const fleet = () => [
  record(1, { hostname: 'Web-01', env: 'prod', cpus: 8, site: 'bldg-1', owner: 'a@example.com' }),
  record(2, { hostname: 'web-02', env: 'test', cpus: 2, site: 'bldg-2' }),
  record(3, { hostname: 'db-01', env: 'prod', cpus: 16, site: 'bldg-1' }),
  record(4, { hostname: 'web-03', env: 'prod', cpus: -1, site: 'bldg-1' }),
  record(5, { env: 'dev', site: 'bldg-3' }),
  record(6, { hostname: 'web 2', env: 'prod', cpus: 4, site: 'Bldg-1' }),
  record(7, { tray: 'a' }, 'printer'),
];

describe('searchAssets', () => {
  it('finds assets equal to a value, ignoring case, with masked summaries', async () => {
    const { store } = fakeStore(fleet());
    const r = await search(store, { where: ['hostname:equals:WEB-01'] });
    expect(r.statusCode).toBe(200);
    const body = r.body as {
      assets: Record<string, any>[];
      columns: string[];
      nextCursor?: string;
    };
    expect(body.assets.map((a) => a.assetId)).toEqual([id(1)]);
    expect(body.assets[0]!.attributes).toMatchObject({
      hostname: { value: 'Web-01' },
      owner: { masked: true },
    });
    expect(JSON.stringify(body)).not.toContain('a@example.com');
    expect(body.nextCursor).toBeUndefined();
  });

  it('matches a whole value only: "web" is not "web 2" or "web-01"', async () => {
    const { store, queries } = fakeStore([...fleet(), record(8, { hostname: 'web' })]);
    expect(await allPages(store, { where: ['hostname:equals:web'] })).toEqual([id(8)]);
    // The value's own range, ended by its '#': no other value is read.
    expect(queries.map((q) => q.prefix)).toEqual(['=web#']);
  });

  it('finds assets by the start of a value, ignoring case', async () => {
    const { store } = fakeStore(fleet());
    expect(await allPages(store, { where: ['hostname:startsWith:WEB-'] })).toEqual([
      id(1),
      id(2),
      id(4),
    ]);
  });

  it('sorts by a field, either way, with assets that have no value last both times', async () => {
    const { store } = fakeStore(fleet());
    // "web 2" sorts before "web-01": the space is escaped below the hyphen.
    const up = await allPages(store, { sort: 'hostname', limit: '2' });
    expect(up).toEqual([id(3), id(6), id(1), id(2), id(4), id(5)]);
    const down = await allPages(store, { sort: 'hostname', order: 'desc', limit: '2' });
    expect(down).toEqual([id(4), id(2), id(1), id(6), id(3), id(5)]);
  });

  it('sorts numbers by value, negatives first', async () => {
    const { store } = fakeStore(fleet());
    expect(await allPages(store, { sort: 'cpus' })).toEqual([
      id(4),
      id(2),
      id(6),
      id(1),
      id(3),
      id(5),
    ]);
    expect(await allPages(store, { where: ['cpus:equals:16'] })).toEqual([id(3)]);
  });

  it('reads all eight shards of a low-variety field and merges them in order', async () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      record(i + 1, { hostname: `h${i + 1}`, env: i % 4 === 0 ? 'test' : 'prod' }),
    );
    const { store, queries } = fakeStore(many);
    const found = await allPages(store, { where: ['env:equals:prod'], limit: '7' });
    const want = many.filter((_, i) => i % 4 !== 0).map((r) => r.assetId);
    // Within one value, entries are in asset-id order across all the shards.
    expect(found).toEqual([...want].sort());
    expect(new Set(queries.map((q) => q.partition)).size).toBe(8);
    expect(new Set(many.map((r) => shardOf(r.assetId))).size).toBeGreaterThan(1);
  });

  it('sorts by a low-variety field across its shards, either way', async () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      record(i + 1, i % 7 === 0 ? {} : { env: ['prod', 'test', 'dev'][i % 3] }),
    );
    const { store } = fakeStore(many);
    const rank = (r: Record<string, any>) => r.attributes.env?.value as string | undefined;
    const withValue = many.filter((r) => rank(r) !== undefined);
    const none = many.filter((r) => rank(r) === undefined).map((r) => r.assetId);
    const up = [...withValue]
      .sort((a, b) => byBytes(rank(a)!, rank(b)!) || byBytes(a.assetId, b.assetId))
      .map((r) => r.assetId);
    expect(await allPages(store, { sort: 'env', limit: '4' })).toEqual([...up, ...none.sort()]);
    expect(await allPages(store, { sort: 'env', order: 'desc', limit: '4' })).toEqual([
      ...[...up].reverse(),
      ...none.sort().reverse(),
    ]);
  });

  it('checks every other filter against the record, and keeps the sort order', async () => {
    const { store } = fakeStore(fleet());
    expect(
      await allPages(store, { where: ['env:equals:prod', 'site:equals:bldg-1'], sort: 'cpus' }),
    ).toEqual([id(4), id(6), id(1), id(3)]);
  });

  it('walks only a filter range when the filter is on the sort field', async () => {
    const { store, queries } = fakeStore(fleet());
    expect(
      await allPages(store, {
        where: ['hostname:startsWith:web-'],
        sort: 'hostname',
        order: 'desc',
      }),
    ).toEqual([id(4), id(2), id(1)]);
    expect(queries.every((q) => q.prefix === '=web-' && q.descending)).toBe(true);
  });

  it('starts from the narrowest-looking filter: equals, then startsWith, then a low-variety field', async () => {
    const plan = async (where: string[]) => {
      const { store, queries } = fakeStore(fleet());
      await search(store, { where });
      return queries[0]!.partition;
    };
    expect(await plan(['env:equals:prod', 'hostname:startsWith:web', 'site:equals:bldg-1'])).toBe(
      'IDX#server#site',
    );
    expect(await plan(['env:equals:prod', 'hostname:startsWith:web'])).toBe('IDX#server#hostname');
    expect(await plan(['env:equals:prod'])).toMatch(/^IDX#server#env#[0-7]$/);
  });

  it('skips a stale entry and never lists an asset twice', async () => {
    const records = fleet();
    // An entry left by old code for a value since replaced, beside the record's own entry.
    const stale: IndexItem = {
      pk: 'IDX#server#hostname',
      sk: `=web-00#ASSET#${id(3)}`,
      assetId: id(3),
    };
    const ghost: IndexItem = {
      pk: 'IDX#server#hostname',
      sk: `=web-00#ASSET#${id(99)}`,
      assetId: id(99),
    };
    // An entry in a shard its asset id does not pick.
    const shard = (shardOf(id(1)) + 1) % 8;
    const misplaced: IndexItem = {
      pk: `IDX#server#env#${shard}`,
      sk: `=prod#ASSET#${id(1)}`,
      assetId: id(1),
    };
    // A printer's entry in a server partition.
    const printer = record(10, { hostname: 'web-00' }, 'printer');
    const stray: IndexItem = {
      pk: 'IDX#server#hostname',
      sk: `=web-00#ASSET#${id(10)}`,
      assetId: id(10),
    };
    const { store } = fakeStore([...records, printer], [stale, ghost, misplaced, stray]);
    expect(await allPages(store, { where: ['hostname:equals:web-00'] })).toEqual([]);
    // One asset a page, so the stale entry and the real one land on different pages.
    const sorted = await allPages(store, { sort: 'hostname', limit: '1' });
    expect(sorted).toEqual([id(3), id(6), id(1), id(2), id(4), id(5)]);
    const prod = await allPages(store, { where: ['env:equals:prod'] });
    expect(prod.filter((x) => x === id(1))).toHaveLength(1);
  });

  it('reads at most its candidate bound per request, and continues where it stopped', async () => {
    const many = Array.from({ length: 1200 }, (_, i) =>
      record(i + 1, { hostname: `h${String(i + 1).padStart(4, '0')}`, site: 'bldg-1' }),
    );
    // One match, sorted after a thousand non-matching assets.
    many[1100] = record(1101, { hostname: 'h1101', site: 'bldg-9' });
    const { store, reads } = fakeStore(many);
    const first = await search(store, { where: ['site:equals:bldg-9'], sort: 'hostname' });
    const body = first.body as { assets: unknown[]; nextCursor?: string; partial?: boolean };
    expect(body.assets).toEqual([]);
    expect(body.partial).toBe(true);
    expect(body.nextCursor).toBeDefined();
    expect(reads.flat().length).toBeLessThanOrEqual(MAX_CANDIDATES);
    reads.length = 0;
    expect(
      await allPages(store, {
        where: ['site:equals:bldg-9'],
        sort: 'hostname',
        cursor: body.nextCursor!,
      }),
    ).toEqual([id(1101)]);
  });

  it('starts no batch of records after its time budget, and says the page is partial', async () => {
    const many = Array.from({ length: 300 }, (_, i) => record(i + 1, { hostname: `h${i}` }));
    const { store, reads } = fakeStore(many);
    let now = 0;
    const clock = () => {
      now += SEARCH_TIME_BUDGET_MS / 2;
      return now;
    };
    const r = await search(store, { where: ['site:equals:nowhere'], sort: 'hostname' }, clock);
    expect((r.body as { partial?: boolean }).partial).toBe(true);
    expect(reads.length).toBeLessThanOrEqual(1);
  });

  it('starts no index query or record read after its time budget, and loses nothing', async () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      record(i + 1, { hostname: `h${String(i).padStart(3, '0')}`, site: 'bldg-1' }),
    );
    for (const n of [250, 255, 260]) many[n - 1] = record(n, { hostname: `h${n - 1}`, site: 'x' });
    const { store, reads } = fakeStore(many);
    // Each index query takes two seconds and returns at most ten entries, as DynamoDB may when a
    // page hits its size limit, so one batch of records needs several; record reads note when
    // they start.
    let now = 0;
    const startedAt: number[] = [];
    const slow: SearchStore = {
      ...store,
      queryIndex: async (partition, prefix, after, descending, limit) => {
        if (now >= SEARCH_TIME_BUDGET_MS) throw new Error('an index query started late');
        now += 2000;
        return store.queryIndex(partition, prefix, after, descending, Math.min(limit, 10));
      },
      getCurrent: async (ids) => {
        startedAt.push(now);
        return store.getCurrent(ids);
      },
    };
    const first = await search(slow, { where: ['site:equals:x'], sort: 'hostname' }, () => now);
    const body = first.body as { assets: unknown[]; partial?: boolean; nextCursor?: string };
    expect(body).toMatchObject({ assets: [], partial: true });
    expect(Math.max(...startedAt)).toBeLessThan(SEARCH_TIME_BUDGET_MS);
    expect(reads.flat().length).toBeLessThan(250);
    // Whatever the stopped request fetched and did not read is read by the next one.
    expect(
      await allPages(store, {
        where: ['site:equals:x'],
        sort: 'hostname',
        cursor: body.nextCursor!,
      }),
    ).toEqual([id(250), id(255), id(260)]);
  });

  it('compares whole values, not the 256 bytes an index entry holds', async () => {
    const a256 = 'a'.repeat(256);
    // Stored before the field was searchable, so longer than an index entry's value.
    const long = record(1, { hostname: `${a256}b` });
    const exact = record(2, { hostname: a256 });
    // Valid when stored, but longer than 256 bytes once folded to lower case.
    const dotted = 'İ'.repeat(86);
    const foldA = record(3, { hostname: `${dotted}a` });
    const foldB = record(4, { hostname: `${dotted}b` });
    const { store } = fakeStore([long, exact, foldA, foldB]);
    expect(await allPages(store, { where: [`hostname:equals:${a256}`] })).toEqual([id(2)]);
    expect(await allPages(store, { where: [`hostname:equals:${dotted}b`] })).toEqual([id(4)]);
    expect(await allPages(store, { where: [`hostname:startsWith:${a256}`] })).toEqual([
      id(1),
      id(2),
    ]);
    // Every asset still sorts, once each.
    expect((await allPages(store, { sort: 'hostname', limit: '1' })).sort()).toEqual(
      [id(1), id(2), id(3), id(4)].sort(),
    );
  });

  it('always reads its first batch, so a slow index never stops a search making progress', async () => {
    // Codex's case: the asset is fetched, then the query for assets with no value uses up the
    // budget. The asset must still come back.
    const slowly = (store: SearchStore, ms: number, cap: number) => {
      let now = 0;
      const reads: number[] = [];
      return {
        clock: () => now,
        reset: () => {
          now = 0;
          reads.push(0);
        },
        reads,
        store: {
          ...store,
          queryIndex: async (partition, prefix, after, descending, limit) => {
            now += ms;
            return store.queryIndex(partition, prefix, after, descending, Math.min(limit, cap));
          },
          getCurrent: async (ids) => {
            reads[reads.length - 1]! += ids.length;
            return store.getCurrent(ids);
          },
        } as SearchStore,
      };
    };
    const one = slowly(fakeStore([record(1, { hostname: 'a' })]).store, 6000, 100);
    one.reset();
    const r = await search(one.store, { sort: 'hostname' }, one.clock);
    expect((r.body as { assets: { assetId: string }[] }).assets.map((a) => a.assetId)).toEqual([
      id(1),
    ]);
    // Twelve assets, one entry per six-second query: every request still moves on, and the
    // pages together hold every asset once, in order.
    const many = Array.from({ length: 12 }, (_, i) => record(i + 1, { hostname: `h${i + 10}` }));
    const slow = slowly(fakeStore(many).store, 6000, 1);
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 40; pages++) {
      slow.reset();
      const page = (
        await search(slow.store, { sort: 'hostname', ...(cursor ? { cursor } : {}) }, slow.clock)
      ).body as { assets: { assetId: string }[]; nextCursor?: string };
      ids.push(...page.assets.map((a) => a.assetId));
      if (!page.nextCursor) break;
      expect(page.nextCursor).not.toBe(cursor);
      cursor = page.nextCursor;
    }
    expect(ids).toEqual(many.map((m) => m.assetId));
    // Every page that hands back a cursor read something; only the last may find nothing more.
    expect(slow.reads.slice(0, -1).every((n) => n > 0)).toBe(true);
  });

  it('starts no record read or retry after its hard stop, and answers 503 if it read nothing', async () => {
    // Codex's case: two six-second index queries, then record reads that DynamoDB keeps
    // answering in part, three seconds an attempt.
    let now = 0;
    const attemptsAt: number[] = [];
    const base = fakeStore([record(1, { hostname: 'a' })]).store;
    const slow: SearchStore = {
      ...base,
      queryIndex: async (...a) => {
        now += 6000;
        return base.queryIndex(...a);
      },
      getCurrent: async (ids, expired) => {
        for (let attempt = 0; attempt < 6; attempt++) {
          if (attempt > 0 && expired?.()) throw new ReadDeadline();
          attemptsAt.push(now);
          now += 3000;
        }
        return base.getCurrent(ids);
      },
    };
    const r = await search(slow, { sort: 'hostname' }, () => now);
    expect(r.statusCode).toBe(503);
    expect(Math.max(...attemptsAt)).toBeLessThan(SEARCH_HARD_STOP_MS);
    // One attempt in flight at the stop is all that outlasts it, well inside the 29 seconds.
    expect(now).toBeLessThanOrEqual(SEARCH_HARD_STOP_MS + 3000);
  });

  it('starts no record read at all once the hard stop has passed', async () => {
    // One index query of 21 seconds: the stop passes before the first batch is read.
    let now = 0;
    let reads = 0;
    const base = fakeStore([record(1, { hostname: 'a' })]).store;
    const slow: SearchStore = {
      ...base,
      queryIndex: async (...a) => {
        now += 21_000;
        return base.queryIndex(...a);
      },
      getCurrent: async (ids) => {
        reads++;
        return base.getCurrent(ids);
      },
    };
    expect((await search(slow, { sort: 'hostname' }, () => now)).statusCode).toBe(503);
    expect(reads).toBe(0);
  });

  it('puts back the last batch the hard stop cuts off, and the next page reads it', async () => {
    // Forty assets: the second batch is the walk's last, so losing it would end the search.
    const many = Array.from({ length: 40 }, (_, i) =>
      record(i + 1, { hostname: `h${String(i + 1).padStart(3, '0')}`, site: 'bldg-1' }),
    );
    for (const n of [30, 35]) many[n - 1] = record(n, { hostname: `h0${n}`, site: 'x' });
    const { store } = fakeStore(many);
    let now = 0;
    let calls = 0;
    const slow: SearchStore = {
      ...store,
      // The first batch reads at once; the second takes ten four-second attempts.
      getCurrent: async (ids, expired) => {
        if (calls++ === 0) return store.getCurrent(ids);
        for (let attempt = 0; attempt < 10; attempt++) {
          if (attempt > 0 && expired?.()) throw new ReadDeadline();
          now += 4000;
        }
        return store.getCurrent(ids);
      },
    };
    const first = await search(slow, { where: ['site:equals:x'], sort: 'hostname' }, () => now);
    const body = first.body as { assets: unknown[]; partial?: boolean; nextCursor?: string };
    expect(first.statusCode).toBe(200);
    expect(body).toMatchObject({ assets: [], partial: true });
    expect(
      await allPages(store, {
        where: ['site:equals:x'],
        sort: 'hostname',
        cursor: body.nextCursor!,
      }),
    ).toEqual([id(30), id(35)]);
  });

  it('refuses a startsWith longer than an index entry holds, rather than shorten it', async () => {
    const { store, queries } = fakeStore(fleet());
    // The last: 172 bytes as typed, 258 once lower-cased.
    for (const text of [`${'a'.repeat(256)}b`, `${'é'.repeat(128)}x`, 'İ'.repeat(86)]) {
      const r = await search(store, { where: [`hostname:startsWith:${text}`] });
      expect(r.statusCode).toBe(400);
      expect(JSON.stringify(r.body)).toContain('limited to 256 bytes');
    }
    expect(queries).toEqual([]);
    expect(
      (await search(store, { where: [`hostname:startsWith:${'é'.repeat(128)}`] })).statusCode,
    ).toBe(200);
  });

  it('matches a pick-list value in any capitals, and still refuses one not on the list', async () => {
    const { store } = fakeStore(fleet());
    const prod = await allPages(store, { where: ['env:equals:PROD'] });
    expect(prod.sort()).toEqual([id(1), id(3), id(4), id(6)]);
    expect((await search(store, { where: ['env:equals:Staging'] })).statusCode).toBe(400);
  });

  it('keeps a valid pick-list spelling, or takes a valid one that folds the same', async () => {
    // Two spellings that are the same once lower-cased; only the shorter fits an index entry.
    const dotted = 'İ'.repeat(86);
    const combining = 'i\u0307'.repeat(86);
    const picky = compileSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'server', label: 'Server' }],
      identifierTypes: [
        { name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } },
      ],
      fields: [
        {
          name: 'tag',
          label: 'Tag',
          type: 'enum',
          allowedValues: [combining, dotted],
          searchable: true,
        },
      ],
    });
    const { store } = fakeStore([record(1, { tag: dotted })], [], picky);
    for (const text of [dotted, combining, combining.toUpperCase()])
      expect(await allPages(store, { where: [`tag:equals:${text}`] }), text).toEqual([id(1)]);
  });

  it('pages a long walk in index pages, never more than one partition per field', async () => {
    const many = Array.from({ length: 250 }, (_, i) =>
      record(i + 1, { hostname: `h${String(i).padStart(3, '0')}` }),
    );
    const { store, queries } = fakeStore(many);
    expect(await allPages(store, { sort: 'hostname', limit: '100' })).toHaveLength(250);
    expect(new Set(queries.map((q) => q.partition))).toEqual(new Set(['IDX#server#hostname']));
    expect(queries.length).toBeLessThanOrEqual(Math.ceil(250 / INDEX_PAGE) + 4);
  });
});

describe('searchAssets refusals, before the index is read', () => {
  const refused = async (q: Partial<SearchQuery>) => {
    const { store, queries, reads } = fakeStore(fleet());
    const r = await search(store, q);
    expect(queries).toEqual([]);
    expect(reads).toEqual([]);
    return r;
  };

  it('refuses a masked field with 403, whether filtered, prefixed or sorted', async () => {
    for (const q of [
      { where: ['owner:equals:a@example.com'] },
      { where: ['owner:startsWith:a'] },
      { sort: 'owner' },
      { where: ['hostname:equals:web-01', 'owner:equals:a@example.com'] },
    ]) {
      const r = await refused(q);
      expect(r.statusCode).toBe(403);
      expect(JSON.stringify(r.body)).not.toContain('a@example.com');
    }
  });

  it('refuses everything else that is wrong with 400', async () => {
    const cases: Partial<SearchQuery>[] = [
      { where: ['nosuch:equals:x'] },
      { where: ['tray:equals:a'] }, // a printer field
      { where: ['notes:equals:x'] }, // not searchable
      { where: ['rack:equals:x'] }, // sortable only
      { sort: 'site' }, // searchable only
      { sort: 'tray' }, // a printer field
      { sort: 'nosuch' },
      { where: ['hostname=web'] },
      { where: ['hostname:contains:web'] },
      { where: ['cpus:equals:eight'] },
      { where: ['cpus:equals:1.5'] },
      { where: ['cpus:startsWith:1'] },
      { where: ['env:equals:staging'] },
      { where: ['hostname:startsWith:'] },
      { where: [`hostname:equals:${'x'.repeat(1100)}`] },
      { where: Array.from({ length: MAX_FILTERS + 1 }, () => 'site:equals:bldg-1') },
      { where: ['site:equals:bldg-1'], order: 'desc' },
      { sort: 'hostname', order: 'down' },
      { sort: 'hostname', limit: '0' },
      { sort: 'hostname', limit: '101' },
      { type: 'boat', sort: 'hostname' },
    ];
    for (const q of cases) expect((await refused(q)).statusCode, JSON.stringify(q)).toBe(400);
    // Refused on length, before it is parsed.
    const long = await refused({ where: [`hostname:equals:${'x'.repeat(1100)}`] });
    expect(JSON.stringify(long.body)).toContain('longer than 1024 characters');
  });

  it('refuses a cursor from another search, a forged one, and one outside the range', async () => {
    const { store } = fakeStore(fleet());
    const page = (await search(store, { where: ['hostname:startsWith:web'], limit: '1' })).body as {
      nextCursor: string;
    };
    const cursor = page.nextCursor;
    expect((await search(store, { where: ['hostname:startsWith:web'], cursor })).statusCode).toBe(
      200,
    );
    const forge = (c: unknown) => Buffer.from(JSON.stringify(c)).toString('base64url');
    const real = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    for (const c of [
      'garbage',
      forge({ ...real, q: 'x' }),
      forge({ ...real, t: 'printer' }),
      forge({ ...real, p: [...real.p, 0] }),
      forge({ ...real, p: [[0, 'web-01', '../x']] }),
      forge({ ...real, p: [[0, 'db-01', id(3)]] }), // before the filter's range
      forge({ ...real, p: [[1]] }),
      forge({ ...real, p: [[0, 'web'.repeat(100), id(1)]] }),
    ])
      expect(
        (await refused({ where: ['hostname:startsWith:web'], cursor: c })).statusCode,
        String(c),
      ).toBe(400);
    expect((await search(store, { where: ['hostname:startsWith:db'], cursor })).statusCode).toBe(
      400,
    );
  });
});

describe('the list route', () => {
  const issuer = 'https://cognito-idp.example-region-1.amazonaws.com/pool';
  const reader = {
    iss: issuer,
    token_use: 'access',
    client_id: 'web',
    sub: 'u1',
    'cognito:groups': ['muster-reader'],
  };
  const event = (rawQueryString: string, q: Record<string, string>) =>
    ({
      routeKey: 'GET /v1/assets',
      rawQueryString,
      queryStringParameters: q,
      requestContext: { requestId: 'r1', authorizer: { jwt: { claims: reader } } },
      headers: {},
    }) as unknown as APIGatewayProxyEventV2;

  it('reads repeated filters from the raw query string, commas and all', async () => {
    const { store } = fakeStore([...fleet(), record(9, { hostname: 'a,b', site: 'bldg-1' })]);
    const handler = createHandler({
      store,
      access: { issuer, clientIds: ['web'] },
      log: silentLog,
    });
    const raw = 'type=server&where=hostname%3Aequals%3Aa%2Cb&where=site:equals:bldg-1';
    // What the gateway makes of the repeated parameter.
    const r = (await handler(
      event(raw, { type: 'server', where: 'hostname:equals:a,b,site:equals:bldg-1' }),
    )) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).assets.map((a: { assetId: string }) => a.assetId)).toEqual([id(9)]);
    const sorted = (await handler(
      event('type=server&sort=cpus&order=desc', { type: 'server', sort: 'cpus', order: 'desc' }),
    )) as { body: string };
    expect(JSON.parse(sorted.body).assets[0].assetId).toBe(id(3));
    const masked = (await handler(
      event('type=server&sort=owner', { type: 'server', sort: 'owner' }),
    )) as { statusCode: number };
    expect(masked.statusCode).toBe(403);
  });
});

describe('DynamoReadStore.queryIndex', () => {
  const TABLES = { inventory: 'inv', control: 'ctl', observations: 'obs' };
  it('starts no retry of a record read once its caller says time is up', async () => {
    const sent: any[] = [];
    const client = {
      async send(cmd: any) {
        sent.push(cmd);
        return { UnprocessedKeys: { inv: { Keys: [{ pk: `ASSET#${id(1)}`, sk: 'CURRENT' }] } } };
      },
    };
    const slept: number[] = [];
    const store = new DynamoReadStore(client as never, TABLES, async (ms) => {
      slept.push(ms);
    });
    // Time is up before the retry's pause: no pause, no retry.
    await expect(store.getCurrent([id(1)], () => sent.length >= 1)).rejects.toBeInstanceOf(
      ReadDeadline,
    );
    expect([sent.length, slept.length]).toEqual([1, 0]);
    // Time runs out during the pause: still no retry.
    sent.length = 0;
    await expect(store.getCurrent([id(1)], () => slept.length >= 1)).rejects.toBeInstanceOf(
      ReadDeadline,
    );
    expect(sent).toHaveLength(1);
    // Without a deadline it keeps to its own retry limit.
    sent.length = 0;
    await expect(store.getCurrent([id(1)])).rejects.toThrow(/could not all be read/);
    expect(sent).toHaveLength(6);
  });

  it('queries one range for key attributes only, either way, and reads past empty pages', async () => {
    const sent: any[] = [];
    const answers = [
      { Items: [], LastEvaluatedKey: { pk: 'IDX#server#hostname', sk: '=a#ASSET#x' } },
      { Items: [{ pk: 'IDX#server#hostname', sk: `=web#ASSET#${id(1)}`, assetId: id(1) }] },
    ];
    const client = {
      async send(cmd: any) {
        sent.push(cmd);
        return answers[sent.length - 1];
      },
    };
    const store = new DynamoReadStore(client as never, TABLES);
    const after = `=w#ASSET#${id(9)}`;
    const r = await store.queryIndex('IDX#server#hostname', '=w', after, true, 50);
    expect(r).toEqual({ entries: [{ sk: `=web#ASSET#${id(1)}`, assetId: id(1) }], done: true });
    expect(sent[0].input).toMatchObject({
      TableName: 'inv',
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': 'IDX#server#hostname', ':p': '=w' },
      ProjectionExpression: 'pk, sk, assetId',
      ScanIndexForward: false,
      Limit: 50,
      ExclusiveStartKey: { pk: 'IDX#server#hostname', sk: after },
    });
    expect(sent[1].input.ExclusiveStartKey).toEqual(answers[0]!.LastEvaluatedKey);
  });
});
