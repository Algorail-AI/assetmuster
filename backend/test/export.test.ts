import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { compileSchema, DEFAULT_CLEARANCE } from '@muster/shared';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acceptsGzip,
  compressedSink,
  csvCell,
  csvResponse,
  defaultExportColumns,
  defuse,
  EXPORT_HARD_STOP_MS,
  EXPORT_MAX_ROWS,
  EXPORT_TIME_BUDGET_MS,
  exportAssets,
  MAX_BODY_BYTES,
} from '../src/read/export.js';
import { createHandler, DynamoReadStore } from '../src/read/handler.js';
import { SchemaUnavailable } from '../src/store/schema-revisions.js';
import type { ReviewStore } from '../src/read/review.js';
import type { ChangeStore } from '../src/read/changes.js';
import type { SearchStore } from '../src/read/search.js';
import { ReadDeadline, type Deadline, type ReadStore } from '../src/read/service.js';
import type { Logger } from '../src/logging.js';
import { readSchemaOf } from './fakes.js';

const schema = compileSchema({
  schemaVersion: '1.0',
  assetTypes: [
    { name: 'server', label: 'Server' },
    { name: 'printer', label: 'Printer' },
  ],
  identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
  fields: [
    { name: 'hostname', label: 'Hostname', type: 'string', includeInDefaultExport: true },
    {
      name: 'owner',
      label: 'Owner',
      type: 'email',
      sensitivity: 'confidential',
      includeInDefaultExport: true,
    },
    { name: 'secret', label: 'Secret', type: 'string', sensitivity: 'restricted' },
    { name: 'notes', label: '=Notes', type: 'string', display: false },
    { name: 'cpus', label: 'CPUs', type: 'integer', includeInDefaultExport: true },
    { name: 'tags', label: 'Tags', type: 'list', items: 'string' },
    { name: 'labels', label: 'Labels', type: 'object' },
    { name: 'managed', label: 'Managed', type: 'boolean' },
    { name: 'internalRef', label: 'Internal ref', type: 'string', exportable: false },
    {
      name: 'toner',
      label: 'Toner',
      type: 'string',
      appliesTo: ['printer'],
      includeInDefaultExport: true,
    },
  ],
});

const id = (n: number) => `01JASSET${String(n).padStart(18, '0')}`;
const prov = { sourceId: 'cmdb', rule: 'precedence:x' };
const v = (value: unknown) => ({ value, provenance: prov });

function record(n: number, attributes: Record<string, unknown> = {}) {
  return {
    assetId: id(n),
    assetType: 'server',
    lastObservedAt: '2026-10-17T10:00:00.000000000Z',
    updatedAt: '2026-10-17T11:00:00.000000000Z',
    sources: [{ sourceId: 'cmdb' }, { sourceId: 'scan' }],
    attributes: {
      hostname: v(`h${n}`),
      owner: v('person@example.com'),
      secret: v('s3cret-value'),
      notes: v('a note'),
      cpus: v(4),
      internalRef: v('ref-1'),
      unknownField: v('stray'),
      ...attributes,
    },
  };
}

const noReviews: ReviewStore = {
  listOpenReviews: async () => ({ items: [] }),
  getReview: async () => undefined,
  getReport: async () => undefined,
};

/** `count` servers; records come from `make`, and `undefined` means not merged yet. */
function fakeStore(
  count: number,
  make: (n: number) => Record<string, unknown> | undefined = (n) => record(n),
) {
  const all = Array.from({ length: count }, (_, i) => id(i + 1));
  const reads: string[][] = [];
  const lists: { startAfter?: string; limit: number }[] = [];
  const store: SearchStore & ReviewStore & ChangeStore = {
    ...noReviews,
    queryIndex: async () => ({ entries: [], done: true }),
    queryChanges: async () => ({ items: [] }),
    async listType(type, startAfter, limit) {
      lists.push({ ...(startAfter ? { startAfter } : {}), limit });
      if (type !== 'server') return { assetIds: [], more: false };
      const from = startAfter ? all.indexOf(startAfter) + 1 : 0;
      return { assetIds: all.slice(from, from + limit), more: from + limit < all.length };
    },
    async getCurrent(ids) {
      reads.push(ids);
      const out = new Map<string, Record<string, unknown>>();
      for (const x of ids) {
        const r = make(Number(x.slice(-18)));
        if (r) out.set(x, r);
      }
      return out;
    },
    async getActiveSchema() {
      return readSchemaOf(schema);
    },
  };
  return { store, reads, lists };
}

const NOW = new Date('2026-10-26T14:05:33.123Z');

const OPTS = { now: NOW, gzip: false, clearance: 'internal' as const };

async function csvOf(store: ReadStore, query: Record<string, string>) {
  const r = await exportAssets(store, query, OPTS);
  if (!('filename' in r)) throw new Error(`export refused: ${JSON.stringify(r.body)}`);
  return { ...r, csv: r.body.toString('utf8') };
}

/** Lines of a file, without the byte-order mark and the final line ending. */
const lines = (csv: string) =>
  csv
    .replace(/^\uFEFF/, '')
    .replace(/\r\n$/, '')
    .split('\r\n');

describe('exportAssets', () => {
  it("exports the default columns with labels: masked and other types' fields left out", async () => {
    const { store } = fakeStore(3, (n) => (n === 2 ? undefined : record(n)));
    const r = await csvOf(store, { type: 'server' });
    expect(defaultExportColumns(schema, 'server', 'internal')).toEqual(['hostname', 'cpus']);
    expect(r.columns).toEqual(['hostname', 'cpus']);
    expect(r.csv.startsWith('\uFEFF')).toBe(true);
    expect(r.csv.endsWith('\r\n')).toBe(true);
    expect(lines(r.csv)).toEqual([
      '"Asset ID","Asset type","Hostname","CPUs"',
      `"${id(1)}","server","h1","4"`,
      // Listed but not merged yet: the row is there, with empty values.
      `"${id(2)}","server",,`,
      `"${id(3)}","server","h3","4"`,
    ]);
    expect(r.filename).toBe('muster-server-2026-10-26T1405Z.csv');
    expect(r.rows).toBe(3);
    for (const hidden of ['person@example.com', 's3cret-value', 'stray', 'ref-1'])
      expect(r.csv).not.toContain(hidden);
  });

  it('exports named columns in the order given, with field names and the system columns', async () => {
    const { store } = fakeStore(2, (n) =>
      n === 2
        ? undefined
        : record(n, { tags: v(['web', 'prod']), labels: v({ env: 'test' }), managed: v(false) }),
    );
    const r = await csvOf(store, {
      type: 'server',
      columns: 'managed,tags,hostname,labels,notes',
      header: 'name',
      system: 'true',
    });
    expect(lines(r.csv)).toEqual([
      '"assetId","assetType","managed","tags","hostname","labels","notes","lastObservedAt","updatedAt","sourceCount"',
      `"${id(1)}","server","false","web; prod","h1","{""env"":""test""}","a note","2026-10-17T10:00:00.000000000Z","2026-10-17T11:00:00.000000000Z","2"`,
      `"${id(2)}","server",,,,,,,,`,
    ]);
    expect(r).toMatchObject({ header: 'name', system: true });
  });

  it('allows an export with no fields at all', async () => {
    const r = await csvOf(fakeStore(1).store, { type: 'server', columns: '' });
    expect(lines(r.csv)).toEqual(['"Asset ID","Asset type"', `"${id(1)}","server"`]);
  });

  it('refuses masked fields with 403, and unknown, other-type, unexportable and repeated fields with 400', async () => {
    const { store, reads, lists } = fakeStore(2);
    const refusal = async (columns: string) => {
      const r = await exportAssets(store, { type: 'server', columns }, OPTS);
      return [r.statusCode, (r as { body: { problems: { path: string }[] } }).body.problems[0]!];
    };
    expect(await refusal('hostname,owner')).toEqual([
      403,
      expect.objectContaining({ path: 'columns' }),
    ]);
    expect((await refusal('secret'))[0]).toBe(403);
    expect((await refusal('unknownField'))[0]).toBe(400);
    expect((await refusal('toner'))[0]).toBe(400);
    expect((await refusal('internalRef'))[0]).toBe(400);
    expect((await refusal('hostname,hostname'))[0]).toBe(400);
    expect((await refusal('hostname,'))[0]).toBe(400);
    // Nothing was read for a refused export: no listing, no record (INV-S7).
    expect(reads).toHaveLength(0);
    expect(lists).toHaveLength(0);
  });

  it('refuses a missing or unknown type, a bad header or system flag, and answers 404 with no schema', async () => {
    const { store } = fakeStore(1);
    expect((await exportAssets(store, {}, OPTS)).statusCode).toBe(400);
    expect((await exportAssets(store, { type: 'boat' }, OPTS)).statusCode).toBe(400);
    expect((await exportAssets(store, { type: 'server', header: 'Label' }, OPTS)).statusCode).toBe(
      400,
    );
    expect((await exportAssets(store, { type: 'server', system: '1' }, OPTS)).statusCode).toBe(400);
    const none = { ...store, getActiveSchema: async () => undefined };
    expect((await exportAssets(none, { type: 'server' }, OPTS)).statusCode).toBe(404);
  });

  it('pages through a large type in key order, reading at most 25 records per batch', async () => {
    const { store, reads, lists } = fakeStore(2_345);
    const r = await csvOf(store, { type: 'server', columns: 'hostname' });
    const rows = lines(r.csv).slice(1);
    expect(rows).toHaveLength(2_345);
    expect(rows[0]).toBe(`"${id(1)}","server","h1"`);
    expect(rows.at(-1)).toBe(`"${id(2345)}","server","h2345"`);
    expect(lists.map((l) => l.startAfter)).toEqual([undefined, id(1000), id(2000)]);
    expect(Math.max(...reads.map((x) => x.length))).toBe(25);
    expect(reads.flat()).toHaveLength(2_345);
  });

  it(`refuses a type with more than ${EXPORT_MAX_ROWS} assets with 413, before reading any record`, async () => {
    const big = fakeStore(EXPORT_MAX_ROWS + 1);
    const r = await exportAssets(big.store, { type: 'server' }, OPTS);
    expect(r.statusCode).toBe(413);
    expect(big.reads).toHaveLength(0);
    const fits = fakeStore(EXPORT_MAX_ROWS, () => undefined);
    expect((await exportAssets(fits.store, { type: 'server', columns: '' }, OPTS)).statusCode).toBe(
      200,
    );
  });

  it('defuses spreadsheet formulas in values and labels, and quotes everything else safely', async () => {
    const values = [
      '=1+1',
      '+SUM(A1)',
      '-2+3',
      '@cmd',
      '\tx',
      '\rx',
      '\nx',
      '  =HYPERLINK("http://x.example.com")',
      '\uFF1D1+1',
      '\u0000=1+1',
      ' \u0000=1+1',
      '\u200B@x',
      'x;=1+1;y',
      'a, -5',
      'line1\n@SUM(A1)',
      'x;"=1+1;z',
      'x;" =1;',
      'plain',
      'a,b',
      'say "hi"',
      'two\nlines',
      'trailing=fine',
    ];
    const { store } = fakeStore(values.length, (n) =>
      record(n, { hostname: v(values[n - 1]), cpus: v(n === 1 ? -5 : n) }),
    );
    const r = await csvOf(store, { type: 'server', columns: 'hostname,cpus,notes' });
    const body = r.csv.replace(/^\uFEFF/, '');
    // The label "=Notes" is defused in the header too.
    expect(body.startsWith('"Asset ID","Asset type","Hostname","CPUs","\'=Notes"\r\n')).toBe(true);
    expect(body).toContain(`"'=1+1","-5"`);
    for (const expected of [
      `"'+SUM(A1)"`,
      `"'-2+3"`,
      `"'@cmd"`,
      `"'\tx"`,
      `"'\rx"`,
      `"'\nx"`,
      `"'  =HYPERLINK(""http://x.example.com"")"`,
      `"'\uFF1D1+1"`,
      // A NUL or an invisible character before a formula: LibreOffice drops NULs.
      `"'\u0000=1+1"`,
      `"' \u0000=1+1"`,
      `"'\u200B@x"`,
      // After a break, where Excel in a semicolon locale, or a lost quote, starts a new cell.
      `"x;'=1+1;y"`,
      `"a, '-5"`,
      `"line1\n'@SUM(A1)"`,
      // A quote a confused parser consumes is skipped too.
      `"x;""'=1+1;z"`,
      `"x;"" '=1;"`,
      `"plain"`,
      `"a,b"`,
      `"say ""hi"""`,
      `"two\nlines"`,
      `"trailing=fine"`,
    ])
      expect(body).toContain(expected);
  });
});

describe('csvCell', () => {
  it('leaves numbers and booleans alone and writes nothing for an empty value', () => {
    expect(csvCell('-5', false)).toBe('"-5"');
    expect(csvCell('-5')).toBe(`"'-5"`);
    expect(csvCell('')).toBe('');
  });

  it('defuses lists entry by entry, and stays linear on hostile text', () => {
    expect(defuse('web; =cmd|calc; @x')).toBe("web; '=cmd|calc; '@x");
    expect(defuse('\u0001plain')).toBe("'\u0001plain");
    expect(defuse('"=1')).toBe(`'"=1`);
    expect(defuse('a=b; c - d')).toBe('a=b; c - d');
    // 100 KB of breaks and spaces with no formula: one pass, not one per position.
    const started = Date.now();
    expect(defuse(`${';  '.repeat(35_000)}x`)).toHaveLength(105_001);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('the file and the response', () => {
  it('compresses for a caller that accepts gzip, base64 for the gateway either way', async () => {
    const { store } = fakeStore(3);
    const zipped = await exportAssets(store, { type: 'server' }, { ...OPTS, gzip: true });
    const plain = await exportAssets(store, { type: 'server' }, OPTS);
    if (!('filename' in zipped) || !('filename' in plain)) throw new Error('refused');
    expect(gunzipSync(zipped.body).toString('utf8')).toBe(plain.body.toString('utf8'));
    const res = csvResponse(zipped, 'req-1');
    expect(res.isBase64Encoded).toBe(true);
    expect(res.headers).toMatchObject({
      'content-type': 'text/csv; charset=utf-8',
      'content-encoding': 'gzip',
      'content-disposition': 'attachment; filename="muster-server-2026-10-26T1405Z.csv"',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-request-id': 'req-1',
    });
    expect(Buffer.from(res.body, 'base64').equals(zipped.body)).toBe(true);
    const unzipped = csvResponse(plain, 'req-1');
    expect(unzipped.isBase64Encoded).toBe(true);
    expect(unzipped.headers['content-encoding']).toBeUndefined();
    expect(Buffer.from(unzipped.body, 'base64').toString('utf8')).toBe(plain.body.toString('utf8'));
  });

  it('stops reading as soon as the file outgrows the body limit, compressed or not', async () => {
    // Quote-heavy text doubles in the file; 1 KB of noise barely compresses.
    for (const [gzip, make] of [
      [false, () => '"'.repeat(1_000)],
      [true, () => randomBytes(750).toString('base64')],
    ] as const) {
      const big = fakeStore(20_000, (n) => record(n, { hostname: v(make()) }));
      const r = await exportAssets(
        big.store,
        { type: 'server', columns: 'hostname' },
        { ...OPTS, gzip },
      );
      expect(r.statusCode, `gzip ${gzip}`).toBe(413);
      expect((r.body as { error: string }).error).toMatch(/too large/);
      // Stopped within a window or two of the limit, not after reading everything.
      expect(big.reads.flat().length).toBeLessThan(12_000);
    }
    expect(MAX_BODY_BYTES * (4 / 3)).toBeLessThanOrEqual(5_000_000);
  });

  it('checks the time budget while listing and after the last read, not only between windows', async () => {
    let t = 0;
    const clock = () => t;
    // Listing: three pages, the third would start after the budget (and before the hard stop).
    const listing = fakeStore(2_500);
    const listType = listing.store.listType.bind(listing.store);
    listing.store.listType = async (...a) => {
      t += EXPORT_TIME_BUDGET_MS * 0.55;
      return listType(...a);
    };
    const r1 = await exportAssets(listing.store, { type: 'server' }, { ...OPTS, clock });
    expect(r1.statusCode).toBe(413);
    expect(listing.reads).toHaveLength(0);
    // The only window's read runs past the budget: no file, though every row was read.
    t = 0;
    const last = fakeStore(50);
    const getCurrent = last.store.getCurrent.bind(last.store);
    last.store.getCurrent = async (ids) => {
      t = EXPORT_TIME_BUDGET_MS + 1_000;
      return getCurrent(ids);
    };
    const r2 = await exportAssets(last.store, { type: 'server' }, { ...OPTS, clock });
    expect(r2.statusCode).toBe(413);
    expect((r2.body as { error: string }).error).toMatch(/did not finish in time/);
  });

  it('checks the hard stop before the work budget after a read: 413 at 21 seconds, 503 at 24 and after', async () => {
    for (const [at, status, reason] of [
      [21_000, 413, 'too-slow'],
      [EXPORT_HARD_STOP_MS, 503, 'hard-stop'],
      [30_000, 503, 'hard-stop'],
    ] as const) {
      let t = 0;
      const last = fakeStore(50);
      const getCurrent = last.store.getCurrent.bind(last.store);
      last.store.getCurrent = async (ids) => {
        t = at;
        return getCurrent(ids);
      };
      const r = await exportAssets(last.store, { type: 'server' }, { ...OPTS, clock: () => t });
      expect(r.statusCode, `${at}`).toBe(status);
      expect(r, `${at}`).toMatchObject({ audit: { reason } });
    }
  });

  it('checks the time after the schema read before its outcome: no schema at 24 seconds is 503, never 404', async () => {
    for (const [at, status, reason] of [
      [0, 404, 'no-schema'],
      [21_000, 413, 'too-slow'],
      [EXPORT_HARD_STOP_MS, 503, 'hard-stop'],
    ] as const) {
      let t = 0;
      const none = {
        ...fakeStore(3).store,
        getActiveSchema: async () => {
          t = at;
          return undefined;
        },
      };
      const r = await exportAssets(none, { type: 'server' }, { ...OPTS, clock: () => t });
      expect(r.statusCode, `${at}`).toBe(status);
      expect(r, `${at}`).toMatchObject({ audit: { reason } });
    }
  });

  it('checks the time after a listing page before counting it: a late page is 503 or 413 by the clock, never too many rows', async () => {
    for (const [at, status, reason] of [
      [0, 413, 'too-many-rows'],
      [21_000, 413, 'too-slow'],
      [EXPORT_HARD_STOP_MS, 503, 'hard-stop'],
    ] as const) {
      let t = 0;
      const big = fakeStore(EXPORT_MAX_ROWS + 1);
      const listType = big.store.listType.bind(big.store);
      // One page that holds every asset, and finishes at `at`.
      big.store.listType = async (type, startAfter, _limit, deadline) => {
        t = at;
        return listType(type, startAfter, EXPORT_MAX_ROWS + 1, deadline);
      };
      const r = await exportAssets(big.store, { type: 'server' }, { ...OPTS, clock: () => t });
      expect(r.statusCode, `${at}`).toBe(status);
      expect(r, `${at}`).toMatchObject({ audit: { reason } });
      expect(big.reads, `${at}`).toHaveLength(0);
    }
  });

  it('checks the time after a flush before the size: a late flush of a file too large is 503 or 413 by the clock', async () => {
    for (const [at, status, reason] of [
      [0, 413, 'too-large'],
      [21_000, 413, 'too-slow'],
      [EXPORT_HARD_STOP_MS, 503, 'hard-stop'],
    ] as const) {
      let t = 0;
      const { store } = fakeStore(50);
      const r = await exportAssets(
        store,
        { type: 'server' },
        {
          ...OPTS,
          gzip: true,
          clock: () => t,
          sink: (deadline) => {
            const s = compressedSink(deadline);
            return {
              ...s,
              settle: async () => {
                await s.settle();
                t = at;
                return MAX_BODY_BYTES + 1;
              },
            };
          },
        },
      );
      expect(r.statusCode, `${at}`).toBe(status);
      expect(r, `${at}`).toMatchObject({ audit: { reason } });
    }
  });

  it('checks both limits after the final compression: finished at 21 seconds is 413, at 24 seconds 503, never a file', async () => {
    for (const [at, status, reason] of [
      [21_000, 413, 'too-slow'],
      [EXPORT_HARD_STOP_MS, 503, 'hard-stop'],
    ] as const) {
      let t = 0;
      const { store } = fakeStore(50);
      const r = await exportAssets(
        store,
        { type: 'server' },
        {
          ...OPTS,
          gzip: true,
          clock: () => t,
          // The compression itself is what takes the time.
          sink: (deadline) => {
            const s = compressedSink(deadline);
            return {
              ...s,
              finish: async () => {
                const body = await s.finish();
                t = at;
                return body;
              },
            };
          },
        },
      );
      expect(r.statusCode, `${at}`).toBe(status);
      expect(r, `${at}`).toMatchObject({ audit: { reason } });
    }
  });

  it('starts the final compression only inside the work budget, even for a type with no assets', async () => {
    let t = 0;
    let finished = false;
    const { store } = fakeStore(0);
    const r = await exportAssets(
      store,
      { type: 'server' },
      {
        ...OPTS,
        gzip: true,
        clock: () => t,
        sink: (deadline) => {
          const s = compressedSink(deadline);
          return {
            ...s,
            // The header is written after the listing's check; the budget runs out here.
            write: (text: string) => {
              s.write(text);
              t = 20_001;
            },
            finish: async () => {
              finished = true;
              const body = await s.finish();
              t = EXPORT_HARD_STOP_MS;
              return body;
            },
          };
        },
      },
    );
    expect(r.statusCode).toBe(413);
    expect(r).toMatchObject({ audit: { reason: 'too-slow' } });
    expect(finished).toBe(false);
  });

  it('answers 503 when the schema cannot be used, and keeps a timed-out schema read a storage timeout', async () => {
    const base = fakeStore(3).store;
    const unusable = {
      ...base,
      getActiveSchema: async (): Promise<never> => {
        throw new SchemaUnavailable();
      },
    };
    const r = await exportAssets(unusable, { type: 'server' }, OPTS);
    expect(r.statusCode).toBe(503);
    expect(r).toMatchObject({
      body: { reason: 'schema-unavailable' },
      audit: { reason: 'schema-unavailable' },
    });
    const timedOut = {
      ...base,
      getActiveSchema: async (): Promise<never> => {
        throw new SchemaUnavailable({
          cause: Object.assign(new Error('socket timed out'), { name: 'TimeoutError' }),
        });
      },
    };
    const t = await exportAssets(timedOut, { type: 'server' }, OPTS);
    expect(t.statusCode).toBe(503);
    expect(t).toMatchObject({ audit: { reason: 'storage-timeout' } });
  });

  it('gives up with 413 once the time budget is spent', async () => {
    const { store, reads } = fakeStore(1_000);
    let t = 0;
    const clock = () => {
      const now = t;
      t += EXPORT_TIME_BUDGET_MS / 2 + 1;
      return now;
    };
    const r = await exportAssets(store, { type: 'server' }, { ...OPTS, clock });
    expect(r.statusCode).toBe(413);
    expect((r.body as { error: string }).error).toMatch(/did not finish in time/);
    expect(reads.flat().length).toBeLessThan(1_000);
  });

  it('reads Accept-Encoding: gzip unless refused with q=0', () => {
    expect(acceptsGzip('gzip')).toBe(true);
    expect(acceptsGzip('br;q=1.0, GZIP;q=0.5')).toBe(true);
    expect(acceptsGzip('gzip;q=0')).toBe(false);
    expect(acceptsGzip('gzip; q=0.000')).toBe(false);
    expect(acceptsGzip('x-gzip, deflate')).toBe(false);
    expect(acceptsGzip('*')).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });
});

describe('export route', () => {
  const issuer = 'https://issuer.example.com/pool';
  const claims = (group: string) => ({
    iss: issuer,
    token_use: 'access',
    client_id: 'web',
    sub: 'u1',
    'cognito:groups': [group],
  });
  const event = (
    group: string | undefined,
    query: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    ({
      routeKey: 'GET /v1/assets.csv',
      rawPath: '/v1/assets.csv',
      headers,
      queryStringParameters: query,
      requestContext: {
        requestId: 'gw-1',
        ...(group ? { authorizer: { jwt: { claims: claims(group) } } } : {}),
      },
    }) as unknown as APIGatewayProxyEventV2;

  function recordingLog() {
    const lines: { message: string; fields: Record<string, unknown> }[] = [];
    const make = (base: Record<string, unknown>): Logger => ({
      child: (f) => make({ ...base, ...f }),
      debug: () => undefined,
      info: (message, fields = {}) => void lines.push({ message, fields: { ...base, ...fields } }),
      warn: (message, fields = {}) => void lines.push({ message, fields: { ...base, ...fields } }),
      error: (message, fields = {}) => void lines.push({ message, fields: { ...base, ...fields } }),
    });
    return { log: make({}), lines };
  }
  const audits = (logged: { message: string; fields: Record<string, unknown> }[]) =>
    logged.filter((l) => l.message === 'audit').map((l) => l.fields);

  it('lets every role export, records an audit line without values, and refuses no token', async () => {
    const { log, lines: logged } = recordingLog();
    const handler = createHandler({
      store: fakeStore(3).store,
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log,
      now: () => NOW,
    });
    for (const group of [
      'muster-reader',
      'muster-operator',
      'muster-auditor',
      'muster-steward',
      'muster-administrator',
    ]) {
      const res = (await handler(
        event(group, { type: 'server' }, { 'accept-encoding': 'gzip' }),
      )) as APIGatewayProxyStructuredResultV2;
      expect(res.statusCode, group).toBe(200);
      expect(res.isBase64Encoded).toBe(true);
      expect(res.headers?.['content-encoding']).toBe('gzip');
      const text = gunzipSync(Buffer.from(res.body!, 'base64')).toString('utf8');
      expect(text).toContain('"h1"');
    }
    const audit = audits(logged);
    // A started line once the caller is authorized, then a finished line with the outcome.
    expect(audit).toHaveLength(10);
    expect(audit[0]).toEqual({
      action: 'inventory.export.started',
      actor: 'user:u1',
      requestId: 'gw-1',
      clearance: 'internal',
      authority: 'user',
      roles: ['reader'],
    });
    expect(audit[1]).toMatchObject({
      action: 'inventory.export.finished',
      status: 200,
      reason: 'exported',
      actor: 'user:u1',
      requestId: 'gw-1',
      assetType: 'server',
      columns: ['hostname', 'cpus'],
      header: 'label',
      system: false,
      rows: 3,
    });
    expect(JSON.stringify(audit)).not.toContain('"h1"');
    const anon = (await handler(event(undefined, { type: 'server' }))) as { statusCode: number };
    expect(anon.statusCode).toBe(401);
    // Refused by the access check: logged there, not as an export.
    expect(audits(logged)).toHaveLength(10);
  });

  it('answers a refusal as JSON with the request id and audits it, and 413 when too large', async () => {
    const { log, lines: logged } = recordingLog();
    const handler = createHandler({
      store: fakeStore(6_000, (n) => record(n, { hostname: v(`h${n}-${'x'.repeat(1_000)}`) }))
        .store,
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log,
    });
    const refused = (await handler(
      event('muster-reader', { type: 'server', columns: 'owner' }),
    )) as APIGatewayProxyStructuredResultV2;
    expect(refused.statusCode).toBe(403);
    expect(refused.headers?.['content-type']).toBe('application/json');
    expect(JSON.parse(refused.body!)).toMatchObject({ requestId: 'gw-1' });
    expect(audits(logged)[1]).toMatchObject({
      action: 'inventory.export.finished',
      actor: 'user:u1',
      status: 403,
      reason: 'column-masked',
      assetType: 'server',
      columns: ['owner'],
      unknownColumns: 0,
      problems: ['columns'],
    });
    // About 6 MB uncompressed, for a caller that does not take gzip.
    const big = (await handler(
      event('muster-reader', { type: 'server', columns: 'hostname' }),
    )) as APIGatewayProxyStructuredResultV2;
    expect(big.statusCode).toBe(413);
    expect(JSON.parse(big.body!).error).toMatch(/too large/);
    expect(audits(logged).at(-1)).toMatchObject({
      action: 'inventory.export.finished',
      status: 413,
      reason: 'too-large',
    });
  });

  it('records a refusal with its reason, the asset type only if it exists, and only the column names that exist', async () => {
    // The type and columns are the caller's text: a confidential string typed into either must
    // never reach the audit log.
    const CANARY = 'CANARY-typed-by-mistake-3Rv';
    const { log, lines: logged } = recordingLog();
    const handler = createHandler({
      store: fakeStore(3).store,
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log,
    });
    const unknownType = (await handler(
      event('muster-reader', { type: `server-${CANARY}`, columns: `hostname,${CANARY}` }),
    )) as APIGatewayProxyStructuredResultV2;
    expect(unknownType.statusCode).toBe(400);
    // Nor the response: an unknown name is refused on its parameter with a fixed message.
    expect(unknownType.body).not.toContain(CANARY);
    expect(JSON.parse(unknownType.body!).problems).toEqual([
      { path: 'type', message: 'not an asset type in the active schema' },
    ]);
    const first = audits(logged).at(-1)!;
    expect(first).toMatchObject({
      action: 'inventory.export.finished',
      status: 400,
      reason: 'type-unknown',
      columns: ['hostname'],
      unknownColumns: 1,
    });
    expect(first).not.toHaveProperty('assetType');
    const unknownColumn = (await handler(
      event('muster-reader', { type: 'server', columns: `hostname,${CANARY},owner,${CANARY}` }),
    )) as APIGatewayProxyStructuredResultV2;
    expect(unknownColumn.statusCode).toBe(400);
    expect(unknownColumn.body).not.toContain(CANARY);
    expect(JSON.parse(unknownColumn.body!).problems).toEqual([
      { path: 'columns', message: 'not a field of server' },
    ]);
    expect(audits(logged).at(-1)).toMatchObject({
      status: 400,
      reason: 'column-unknown',
      assetType: 'server',
      columns: ['hostname', 'owner'],
      unknownColumns: 2,
    });
    expect(JSON.stringify(logged)).not.toContain(CANARY);
  });

  /** A handler over a store whose call at `step` stalls or times out, on a test clock. */
  function stalling(step: 'schema' | 'listing' | 'records', how: 'timeout' | 'stall') {
    const time = { now: 0 };
    const base = fakeStore(300).store;
    const fail = async (deadline: Deadline | undefined): Promise<never> => {
      if (!deadline) throw new Error('the call was not given the deadline');
      if (how === 'stall') {
        // Still running at the hard stop: the deadline cancels it there, as the SDK's abort does.
        time.now = EXPORT_HARD_STOP_MS;
        throw new ReadDeadline();
      }
      // The SDK gave up on its attempts well before the hard stop; parallel calls give up together.
      time.now = Math.max(time.now, 9_000);
      throw Object.assign(new Error('socket timed out'), { name: 'TimeoutError' });
    };
    const store: SearchStore & ReviewStore & ChangeStore = {
      ...base,
      getActiveSchema: (deadline) => (step === 'schema' ? fail(deadline) : base.getActiveSchema()),
      listType: (type, after, limit, deadline) =>
        step === 'listing' ? fail(deadline) : base.listType(type, after, limit),
      getCurrent: (ids, deadline) => (step === 'records' ? fail(deadline) : base.getCurrent(ids)),
    };
    const { log, lines: logged } = recordingLog();
    const handler = createHandler({
      store,
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log,
      clock: () => time.now,
    });
    return { handler, logged };
  }

  it('answers 503 with a finished audit line when a storage call stalls at any step: storage-timeout before the hard stop, hard-stop at it', async () => {
    for (const step of ['schema', 'listing', 'records'] as const)
      for (const [how, reason] of [
        ['timeout', 'storage-timeout'],
        ['stall', 'hard-stop'],
      ] as const) {
        const label = `${step} ${how}`;
        const { handler, logged } = stalling(step, how);
        const r = (await handler(
          event('muster-reader', { type: 'server' }, { 'accept-encoding': 'gzip' }),
        )) as APIGatewayProxyStructuredResultV2;
        expect(r.statusCode, label).toBe(503);
        expect(JSON.parse(r.body!), label).toMatchObject({ requestId: 'gw-1', reason });
        const audit = audits(logged);
        expect(
          audit.map((a) => a.action),
          label,
        ).toEqual(['inventory.export.started', 'inventory.export.finished']);
        expect(audit[1], label).toMatchObject({ status: 503, reason, actor: 'user:u1' });
      }
  });

  it('answers 500 with a finished audit line when the export fails, without the error text', async () => {
    const CANARY = 'CANARY-storage-said-8Lm';
    const { log, lines: logged } = recordingLog();
    const handler = createHandler({
      store: {
        ...fakeStore(3).store,
        getCurrent: async () => {
          throw Object.assign(new Error(`failed on ${CANARY}`), { name: CANARY });
        },
      },
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log,
    });
    const r = (await handler(
      event('muster-reader', { type: 'server' }),
    )) as APIGatewayProxyStructuredResultV2;
    expect(r.statusCode).toBe(500);
    expect(JSON.parse(r.body!)).toMatchObject({ requestId: 'gw-1' });
    const audit = audits(logged);
    expect(audit.map((a) => a.action)).toEqual([
      'inventory.export.started',
      'inventory.export.finished',
    ]);
    expect(audit[1]).toMatchObject({ status: 500, reason: 'error', errorCategory: 'other' });
    expect(JSON.stringify(logged)).not.toContain(CANARY);
  });

  it('records a failed export, not a sent one, when building the response fails', async () => {
    const CANARY = 'CANARY-response-said-2Hv';
    const { log, lines: logged } = recordingLog();
    let built = 0;
    const handler = createHandler({
      store: fakeStore(3).store,
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log,
      respond: () => {
        built++;
        throw Object.assign(new Error(`failed on ${CANARY}`), { name: CANARY });
      },
    });
    const r = (await handler(
      event('muster-reader', { type: 'server' }),
    )) as APIGatewayProxyStructuredResultV2;
    expect(built).toBe(1);
    expect(r.statusCode).toBe(500);
    expect(JSON.parse(r.body!)).toMatchObject({ requestId: 'gw-1' });
    const audit = audits(logged);
    expect(audit.map((a) => a.action)).toEqual([
      'inventory.export.started',
      'inventory.export.finished',
    ]);
    expect(audit[1]).toMatchObject({ status: 500, reason: 'error', errorCategory: 'other' });
    expect(JSON.stringify(logged)).not.toContain(CANARY);
    // With the response built, the file is recorded as sent once, after it was built.
    const ok = recordingLog();
    const working = createHandler({
      store: fakeStore(3).store,
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log: ok.log,
      respond: (file, requestId) => {
        ok.lines.push({ message: 'built', fields: {} });
        return csvResponse(file, requestId);
      },
    });
    const sent = (await working(
      event('muster-reader', { type: 'server' }),
    )) as APIGatewayProxyStructuredResultV2;
    expect(sent.statusCode).toBe(200);
    expect(
      ok.lines
        .filter((l) => l.message === 'audit' || l.message === 'built')
        .map((l) => (l.message === 'audit' ? l.fields.action : l.message)),
    ).toEqual(['inventory.export.started', 'built', 'inventory.export.finished']);
  });

  it('still answers 413 when the work budget is spent, with a finished audit line', async () => {
    let t = 0;
    const { log, lines: logged } = recordingLog();
    const handler = createHandler({
      store: fakeStore(1_000).store,
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      log,
      clock: () => {
        const now = t;
        t += EXPORT_TIME_BUDGET_MS / 2 + 1;
        return now;
      },
    });
    const r = (await handler(
      event('muster-reader', { type: 'server' }),
    )) as APIGatewayProxyStructuredResultV2;
    expect(r.statusCode).toBe(413);
    expect(audits(logged).at(-1)).toMatchObject({
      action: 'inventory.export.finished',
      status: 413,
      reason: 'too-slow',
    });
  });
});

describe('the compressed file at the hard stop', () => {
  it('destroys the compressor and settles every pending wait on it with the deadline error at once', async () => {
    const stop = new AbortController();
    const sink = compressedSink({ expired: () => stop.signal.aborted, signal: stop.signal });
    sink.write(randomBytes(200_000).toString('base64'));
    const waits = [sink.settle(), sink.finish()];
    stop.abort();
    const outcome = await Promise.race([
      Promise.allSettled(waits),
      new Promise((r) => setTimeout(() => r('still pending'), 100)),
    ]);
    expect(outcome).not.toBe('still pending');
    for (const w of outcome as PromiseSettledResult<unknown>[]) {
      expect(w.status).toBe('rejected');
      expect((w as PromiseRejectedResult).reason).toBeInstanceOf(ReadDeadline);
    }
    // A wait asked for after the stop fails at once as well.
    await expect(sink.settle()).rejects.toBeInstanceOf(ReadDeadline);
  });

  it('settles a pending wait when the file is discarded', async () => {
    const stop = new AbortController();
    const sink = compressedSink({ expired: () => false, signal: stop.signal });
    sink.write('x'.repeat(10_000));
    const flushing = sink.settle();
    sink.discard();
    await expect(flushing).rejects.toThrow();
  });
});

describe('record reads cut short by the hard stop or a failed sibling', () => {
  const schemaDocument = {
    schemaVersion: '1.0',
    assetTypes: [{ name: 'server', label: 'Server' }],
    identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
    fields: [{ name: 'hostname', label: 'Hostname', type: 'string', includeInDefaultExport: true }],
  };
  const ids = Array.from({ length: 75 }, (_, i) => id(i + 1));
  type Keys = { pk: string; sk: string }[];
  const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** A call the SDK would cancel: it settles only when its signal fires. */
  const untilAborted = (signal: AbortSignal | undefined) =>
    new Promise<never>((_, reject) => {
      const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
    });
  /**
   * The real read store over a fake table of 75 servers, read in three batches of 25: each batch's
   * reads answer as `batch(n, signal, keys)` says.
   */
  function table(
    batch: (n: number, signal: AbortSignal | undefined, keys: Keys) => Promise<unknown>,
  ) {
    const client = {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an SDK command's input
      async send(cmd: any, options?: { abortSignal?: AbortSignal }) {
        const input = cmd.input;
        if (input.Key?.sk === 'ACTIVE') return { Item: { version: 1 } };
        if (input.Key) return { Item: { version: 1, document: schemaDocument } };
        if (input.KeyConditionExpression) return { Items: ids.map((assetId) => ({ assetId })) };
        const keys = input.RequestItems.inv.Keys as Keys;
        return batch(
          Math.floor(ids.indexOf(keys[0]!.pk.slice(6)) / 25),
          options?.abortSignal,
          keys,
        );
      },
    };
    return new DynamoReadStore(client as never, {
      inventory: 'inv',
      control: 'ctl',
      observations: 'obs',
    });
  }
  const found = (keys: Keys) => ({
    Responses: {
      inv: keys.map((k) => ({ assetId: k.pk.slice(6), assetType: 'server', attributes: {} })),
    },
  });
  const unprocessed = (keys: Keys) => ({ UnprocessedKeys: { inv: { Keys: keys } } });
  /** Run the export and report whether it has settled after `ms` of test time. */
  async function settledAfter(store: DynamoReadStore, ms: number) {
    let settled = false;
    const result = exportAssets(store, { type: 'server' }, OPTS).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(ms);
    // Let the cancelled calls' rejections run through.
    await vi.advanceTimersByTimeAsync(10);
    const was = settled;
    await vi.runAllTimersAsync();
    return { settled: was, result: await result };
  }
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
  afterEach(() => vi.useRealTimers());

  it('at the hard stop, cancels a pending read and a sibling waiting to retry at once', async () => {
    let retries = 0;
    const store = table(async (n, signal, keys) => {
      if (n === 0) return untilAborted(signal);
      if (n === 1) {
        // Unprocessed keys: the store backs off and retries, and is in its fourth pause (23.7 to
        // 24.5 seconds) at the hard stop.
        if (retries++ === 0) await later(23_000);
        if (signal?.aborted) return untilAborted(signal);
        return unprocessed(keys);
      }
      return found(keys);
    });
    const { settled, result } = await settledAfter(store, EXPORT_HARD_STOP_MS);
    expect(settled).toBe(true);
    expect(result.statusCode).toBe(503);
    expect(result).toMatchObject({ audit: { reason: 'hard-stop' } });
  });

  it('on a sibling storage timeout, cancels the others at once and answers storage-timeout by when it happened', async () => {
    let retries = 0;
    const store = table(async (n, signal, keys) => {
      if (n === 0) return untilAborted(signal);
      if (n === 1) {
        // In a 1.6-second pause from 23.0 seconds, past the hard stop.
        if (retries++ === 0) await later(21_500);
        if (signal?.aborted) return untilAborted(signal);
        return unprocessed(keys);
      }
      await later(23_100);
      throw Object.assign(new Error('socket timed out'), { name: 'TimeoutError' });
    });
    const { settled, result } = await settledAfter(store, 23_100);
    expect(settled).toBe(true);
    expect(result.statusCode).toBe(503);
    expect(result).toMatchObject({ audit: { reason: 'storage-timeout' } });
  });
});
