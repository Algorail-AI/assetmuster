import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createHandler } from '../src/archive/handler.js';
import { ARCHIVE_METRIC_NAMESPACE, emfWriter } from '../src/archive/metrics.js';
import { ARCHIVE_SHARDS, archiveShard, TODO_SHARDS, todoShard } from '../src/archive/shard.js';
import { handleStream, observationInsertKey } from '../src/archive/stream.js';
import { DEFAULT_SWEEP_BUDGET } from '../src/archive/sweep.js';
import type { ItemKey } from '../src/store/types.js';
import {
  archiveObject,
  FakeArchiveS3,
  FakeArchiveTable,
  FakeCheckpoints,
  hotUntilFor,
  observation,
} from './archive-fakes.js';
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

describe('todoShard', () => {
  it('is stable, covers T00 to T15, depends on the whole occurrence, and spreads', () => {
    expect(TODO_SHARDS).toEqual(
      Array.from({ length: 16 }, (_, i) => `T${String(i).padStart(2, '0')}`),
    );
    expect(todoShard('s', 'o', 'i')).toBe(todoShard('s', 'o', 'i'));
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) seen.add(todoShard('s', 'o', `01J${i}`));
    expect(seen.size).toBe(16);
    // Never collides with the archiver's P shards.
    for (const s of seen) expect(ARCHIVE_SHARDS).not.toContain(s);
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
    expect(observationInsertKey(rec('INSERT', 'TODO#a#b', '01J0'))).toBeUndefined();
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
      'observation inserted without instance or hotUntil; is an old ingestion running?',
      'inserted observation no longer exists',
    ]);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: '4' }, { itemIdentifier: '5' }]);
    // The legacy item counts toward the mismatch alarm: neither can expire without a human.
    expect(metrics).toEqual([{ Confirmations: 1, ContentMismatches: 2, Failures: 2 }]);
  });
});

describe('archiver handler', () => {
  function setup() {
    const table = new FakeArchiveTable();
    const s3 = new FakeArchiveS3();
    const o = observation(1, '2026-09-01T00:00:00.000Z');
    const instance = '01J0000000000000000000000A';
    const key = table.put(o, { instance, archivePending: 'P00', hotUntil: hotUntilFor(o) });
    const archive = archiveObject(o, instance, hotUntilFor(o));
    s3.objects.set(archive.key, archive.body);
    const metrics: unknown[] = [];
    const handler = createHandler({
      observations: table,
      evidence: s3,
      checkpoints: new FakeCheckpoints(),
      metrics: (v) => void metrics.push(v),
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
  it.each(['muster', 'other'])(
    'writes one embedded-metric-format line with the prefix and environment dimensions (%s)',
    (prefix) => {
      const lines: string[] = [];
      emfWriter(
        { prefix, environment: 'dev' },
        (l) => lines.push(l),
        () => 42,
      )({ Confirmations: 3, Failures: 0 });
      emfWriter({ prefix, environment: 'dev' }, (l) => lines.push(l))({});
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toEqual({
        _aws: {
          Timestamp: 42,
          CloudWatchMetrics: [
            {
              Namespace: ARCHIVE_METRIC_NAMESPACE,
              Dimensions: [['Prefix', 'Environment']],
              Metrics: [
                { Name: 'Confirmations', Unit: 'Count' },
                { Name: 'Failures', Unit: 'Count' },
              ],
            },
          ],
        },
        Prefix: prefix,
        Environment: 'dev',
        Confirmations: 3,
        Failures: 0,
      });
    },
  );
});
