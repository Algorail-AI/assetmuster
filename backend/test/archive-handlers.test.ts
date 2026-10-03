import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { convertLegacy } from '../src/archive/convert.js';
import { createHandler } from '../src/archive/handler.js';
import { ARCHIVE_METRIC_NAMESPACE, emfWriter } from '../src/archive/metrics.js';
import { ARCHIVE_SHARDS, archiveShard } from '../src/archive/shard.js';
import { handleStream, observationInsertKey } from '../src/archive/stream.js';
import { DEFAULT_SWEEP_BUDGET } from '../src/archive/sweep.js';
import { evidenceKeys } from '../src/keys.js';
import type {
  ArchiveHousekeeping,
  ItemKey,
  LegacyConversionStore,
  LegacyEntry,
} from '../src/store/types.js';
import { FakeArchiveS3, FakeArchiveTable, FakeCheckpoints, observation } from './archive-fakes.js';
import { silentLog } from './fakes.js';

const rec = (eventName: string, pk: string, sk: string, seq = '1'): DynamoDBRecord =>
  ({
    eventName,
    dynamodb: { Keys: { pk: { S: pk }, sk: { S: sk } }, SequenceNumber: seq },
  }) as DynamoDBRecord;

describe('archiveShard', () => {
  it('is stable, covers P00 to P15, and spreads ids across shards', () => {
    expect(ARCHIVE_SHARDS).toHaveLength(16);
    expect(ARCHIVE_SHARDS[0]).toBe('P00');
    expect(ARCHIVE_SHARDS[15]).toBe('P15');
    expect(archiveShard('obs-1')).toBe(archiveShard('obs-1'));
    const seen = new Set(Array.from({ length: 400 }, (_, i) => archiveShard(`obs-${i}`)));
    expect(seen.size).toBe(16);
  });
});

describe('stream path', () => {
  it('only observation inserts carry a key', () => {
    expect(observationInsertKey(rec('INSERT', 'SRC#a', 'OBS#b'))).toEqual({
      pk: 'SRC#a',
      sk: 'OBS#b',
    });
    expect(observationInsertKey(rec('MODIFY', 'SRC#a', 'OBS#b'))).toBeUndefined();
    expect(observationInsertKey(rec('REMOVE', 'SRC#a', 'OBS#b'))).toBeUndefined();
    expect(observationInsertKey(rec('INSERT', 'OBS#a#b', 'ASSIGN#t'))).toBeUndefined();
    expect(observationInsertKey(rec('INSERT', 'BATCH#a', 't#r'))).toBeUndefined();
    expect(observationInsertKey({ eventName: 'INSERT' } as DynamoDBRecord)).toBeUndefined();
  });

  it('confirms inserts, ignores everything else, and reports failures for retry', async () => {
    const seen: ItemKey[] = [];
    const metrics: unknown[] = [];
    const warnings: string[] = [];
    const result = await handleStream(
      {
        confirm: async (k) => {
          seen.push(k);
          if (k.sk === 'OBS#fail') return 'failed';
          if (k.sk === 'OBS#boom') throw new Error('throttled');
          if (k.sk === 'OBS#diff') return 'mismatch';
          if (k.sk === 'OBS#old') return 'legacy';
          if (k.sk === 'OBS#gone') return 'missing';
          return 'confirmed';
        },
        metrics: (v) => void metrics.push(v),
        log: { ...silentLog, warn: (m: string) => void warnings.push(m) },
      },
      {
        Records: [
          rec('INSERT', 'SRC#a', 'OBS#ok', '1'),
          rec('MODIFY', 'SRC#a', 'OBS#ok', '2'),
          rec('INSERT', 'BATCH#a', 'x', '3'),
          rec('INSERT', 'SRC#a', 'OBS#fail', '4'),
          rec('INSERT', 'SRC#a', 'OBS#boom', '5'),
          rec('INSERT', 'SRC#a', 'OBS#diff', '6'),
          rec('INSERT', 'SRC#a', 'OBS#old', '7'),
          rec('INSERT', 'SRC#a', 'OBS#gone', '8'),
        ],
      },
    );
    expect(seen.map((k) => k.sk)).toEqual([
      'OBS#ok',
      'OBS#fail',
      'OBS#boom',
      'OBS#diff',
      'OBS#old',
      'OBS#gone',
    ]);
    // Legacy and missing are logged, not retried.
    expect(warnings).toEqual([
      'observation inserted without an instance; is an old ingestion running?',
      'inserted observation no longer exists',
    ]);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: '4' }, { itemIdentifier: '5' }]);
    expect(metrics).toEqual([{ Confirmations: 1, ContentMismatches: 1, Failures: 2 }]);
  });
});

describe('archiver handler', () => {
  function setup() {
    const table = new FakeArchiveTable();
    const s3 = new FakeArchiveS3();
    const o = observation(1, '2026-09-01T00:00:00.000Z');
    const key = table.put(o, { instance: '01J0000000000000000000000A', archivePending: 'P00' });
    s3.objects.set(
      evidenceKeys.observation(o.sourceId, o.receivedAt, o.observationId),
      JSON.stringify(o),
    );
    const metrics: unknown[] = [];
    const handler = createHandler({
      observations: table,
      evidence: s3,
      checkpoints: new FakeCheckpoints(),
      metrics: (v) => void metrics.push(v),
      observationHotDays: 400,
      budget: DEFAULT_SWEEP_BUDGET,
      now: () => new Date('2026-09-10T00:00:00.000Z'),
      log: silentLog,
    });
    return { table, key, handler, metrics };
  }

  it('routes a stream batch to the stream path', async () => {
    const { table, key, handler } = setup();
    const event: DynamoDBStreamEvent = { Records: [rec('INSERT', key.pk, key.sk)] };
    expect(await handler(event)).toEqual({ batchItemFailures: [] });
    expect(table.get(key)!.archivedAt).toBeDefined();
  });

  it('routes the scheduled event to the sweep', async () => {
    const { table, key, handler, metrics } = setup();
    const r = await handler({ kind: 'sweep' });
    expect(r).toMatchObject({ shardsCompleted: 16, confirmations: 1 });
    expect(table.get(key)!.archivedAt).toBeDefined();
    expect(metrics).toHaveLength(1);
  });

  it('refuses anything else', async () => {
    const { handler } = setup();
    await expect(handler({ kind: 'other' } as never)).rejects.toThrow('unrecognized');
  });
});

describe('emfWriter', () => {
  it('writes one embedded-metric-format line with an environment dimension', () => {
    const lines: string[] = [];
    emfWriter(
      'dev',
      (l) => lines.push(l),
      () => 42,
    )({ Confirmations: 3, Failures: 0 });
    emfWriter('dev', (l) => lines.push(l))({});
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      _aws: {
        Timestamp: 42,
        CloudWatchMetrics: [
          {
            Namespace: ARCHIVE_METRIC_NAMESPACE,
            Dimensions: [['Environment']],
            Metrics: [
              { Name: 'Confirmations', Unit: 'Count' },
              { Name: 'Failures', Unit: 'Count' },
            ],
          },
        ],
      },
      Environment: 'dev',
      Confirmations: 3,
      Failures: 0,
    });
  });
});

class FakeLegacyStore implements LegacyConversionStore {
  rows: (LegacyEntry & { instance?: string; archivePending?: string })[] = [];
  /** Keys deleted (by expiry) between the scan and the conversion. */
  vanish = new Set<string>();
  /** Keys converted by someone else between the scan and the conversion. */
  raced = new Set<string>();
  async scanLegacy(limit: number, startKey?: Record<string, unknown>) {
    const from = startKey ? Number(startKey.i) : 0;
    const page = this.rows.slice(from, from + limit).filter((r) => !r.instance);
    const nextI = from + limit;
    return {
      entries: page.map(({ key, observationId, ttl }) => ({
        key,
        observationId,
        ...(ttl !== undefined ? { ttl } : {}),
      })),
      ...(nextI < this.rows.length ? { next: { i: nextI } } : {}),
    };
  }
  async convert(key: ItemKey, h: ArchiveHousekeeping) {
    const row = this.rows.find((r) => r.key.sk === key.sk)!;
    if (this.vanish.has(key.sk) || this.raced.has(key.sk) || row.instance)
      return 'conditionFailed' as const;
    Object.assign(row, h);
    delete row.ttl;
    return 'converted' as const;
  }
  /** Like the real probe: ours if it carries our instance, converted if any instance, else missing. */
  async probe(key: ItemKey, ours: string) {
    const row = this.rows.find((r) => r.key.sk === key.sk);
    if (this.vanish.has(key.sk) || !row) return 'missing' as const;
    if (row.instance === ours) return 'ours' as const;
    return row.instance || this.raced.has(key.sk) ? ('converted' as const) : ('missing' as const);
  }
}

describe('convertLegacy', () => {
  const now = Date.parse('2027-01-01T00:00:00.000Z');
  function store(count: number) {
    const s = new FakeLegacyStore();
    for (let i = 0; i < count; i++)
      s.rows.push({
        key: { pk: 'SRC#example-cmdb', sk: `OBS#obs-${i}` },
        observationId: `obs-${i}`,
        // The first item's old expiry has already passed; AWS just has not deleted it yet.
        ttl: i === 0 ? now / 1000 - 60 : now / 1000 + 86_400,
      });
    return s;
  }
  const deps = (s: LegacyConversionStore, timeBudgetMs = 60_000) => ({
    store: s,
    log: silentLog,
    now: () => new Date(now),
    timeBudgetMs,
    pageSize: 2,
  });

  it('converts every old observation into an ordinary pending item and reports what it saw', async () => {
    const s = store(5);
    s.vanish.add('OBS#obs-3');
    s.raced.add('OBS#obs-4');
    const r = await convertLegacy(deps(s), { baseline: 7 });
    expect(r.done).toBe(true);
    expect(r.totals).toEqual({
      scanned: 5,
      converted: 3,
      convertedPastTtl: 1,
      disappeared: 1,
      alreadyConverted: 1,
    });
    expect(r.deletedBeforeScan).toBe(2);
    const row = s.rows[0]!;
    expect(row.ttl).toBeUndefined();
    expect(row.archivePending).toBe(archiveShard('obs-0'));
    expect(row.instance).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  });

  it('labels deletions before the scan unknown without a baseline', async () => {
    const r = await convertLegacy(deps(store(1)), {});
    expect(r.deletedBeforeScan).toBe('unknown');
  });

  it('hands back a cursor at its time budget and carries totals across invocations', async () => {
    const s = store(5);
    const first = await convertLegacy(deps(s, 0), {});
    expect(first.done).toBe(false);
    expect(first.cursor).toEqual({ i: 2 });
    expect(first.deletedBeforeScan).toBe('unknown');
    const second = await convertLegacy(deps(s), {
      cursor: first.cursor!,
      totals: first.totals,
      baseline: 5,
    });
    expect(second.done).toBe(true);
    expect(second.totals.converted).toBe(5);
    expect(second.deletedBeforeScan).toBe(0);
    // A rerun finds nothing left to convert.
    expect((await convertLegacy(deps(s), {})).totals.scanned).toBe(0);
  });

  it('stops on an error with exact totals, and a resumed run counts nothing twice', async () => {
    const s = store(5);
    let scans = 0;
    const flaky: LegacyConversionStore = {
      scanLegacy: (l, k) => {
        if (++scans === 3) throw new Error('throttled'); // the third page fails to load
        return s.scanLegacy(l, k);
      },
      convert: (key, h) => s.convert(key, h),
      probe: (k, o) => s.probe(k, o),
    };
    const first = await convertLegacy(deps(flaky), { baseline: 5 });
    expect(first).toMatchObject({ done: false, error: 'throttled', deletedBeforeScan: 'unknown' });
    expect(first.interrupted).toBeUndefined(); // a failed read leaves nothing uncertain
    expect(first.totals.converted).toBe(4);
    expect(first.cursor).toEqual({ i: 4 }); // the start of the page that failed
    const second = await convertLegacy(deps(s), {
      cursor: first.cursor!,
      totals: first.totals,
      baseline: 5,
    });
    expect(second.done).toBe(true);
    expect(second.totals.converted).toBe(5);
    expect(second.deletedBeforeScan).toBe(0);
  });

  it('counts a write whose call failed but which committed, and marks an unknowable one', async () => {
    const s = store(3);
    // The second conversion commits but its call fails (a timeout after the write landed).
    let calls = 0;
    const ambiguous: LegacyConversionStore = {
      scanLegacy: (l, k) => s.scanLegacy(l, k),
      convert: async (key, h) => {
        const r = await s.convert(key, h);
        if (++calls === 2) throw new Error('timed out');
        return r;
      },
      probe: (k, o) => s.probe(k, o),
    };
    const r = await convertLegacy(deps(ambiguous), { baseline: 3 });
    expect(r.done).toBe(true);
    expect(r.totals.converted).toBe(3);
    expect(r.deletedBeforeScan).toBe(0);

    // A write that failed without committing is retried and converted, not counted as deleted.
    const v = store(2);
    let once = true;
    const dropped: LegacyConversionStore = {
      scanLegacy: (l, k) => v.scanLegacy(l, k),
      convert: async (key, h) => {
        if (once) {
          once = false;
          throw new Error('timed out before the write');
        }
        return v.convert(key, h);
      },
      probe: (k, o) => v.probe(k, o),
    };
    const w = await convertLegacy(deps(dropped), { baseline: 2 });
    expect(w.totals).toMatchObject({ converted: 2, disappeared: 0 });
    expect(v.rows.every((row) => row.instance)).toBe(true);

    // The SDK retried a write that had already landed, so the call reports a failed condition:
    // the item carries this run's own instance, so it is counted as converted, not "already".
    const x = store(1);
    const sdkRetried: LegacyConversionStore = {
      scanLegacy: (l, k) => x.scanLegacy(l, k),
      convert: async (key, h) => {
        await x.convert(key, h); // the first attempt commits...
        return 'conditionFailed'; // ...and the SDK's automatic retry fails its condition
      },
      probe: (k, o) => x.probe(k, o),
    };
    const y = await convertLegacy(deps(sdkRetried), { baseline: 1 });
    expect(y.totals).toMatchObject({ converted: 1, alreadyConverted: 0, convertedPastTtl: 1 });
    expect(y.deletedBeforeScan).toBe(0);

    // If even the retry fails, that entry's outcome is unknowable: the run says so.
    const t = store(2);
    const blind: LegacyConversionStore = {
      scanLegacy: (l, k) => t.scanLegacy(l, k),
      convert: async () => {
        throw new Error('timed out');
      },
      probe: async () => {
        throw new Error('still down');
      },
    };
    const u = await convertLegacy(deps(blind), { baseline: 2 });
    expect(u).toMatchObject({ done: false, interrupted: true, error: 'timed out' });
    expect(u.deletedBeforeScan).toBe('unknown');
  });

  it('reports deletions as unknown after an invocation died without reporting', async () => {
    const r = await convertLegacy(deps(store(2)), { baseline: 9, interrupted: true });
    expect(r.done).toBe(true);
    expect(r.interrupted).toBe(true);
    expect(r.deletedBeforeScan).toBe('unknown');
  });
});
