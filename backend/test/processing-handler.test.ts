import type { DynamoDBRecord } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createHandler, todoOccurrence } from '../src/processing/handler.js';
import { silentLog } from './fakes.js';
import { FakeProcessingStore } from './processing-fakes.js';

const rec = (eventName: string, pk: string, sk: string, seq = '1') =>
  ({
    eventName,
    dynamodb: { Keys: { pk: { S: pk }, sk: { S: sk } }, SequenceNumber: seq },
  }) as DynamoDBRecord;

describe('processing stream handler', () => {
  it('reads the occurrence from a to-do insert, decoding key components', () => {
    expect(todoOccurrence(rec('INSERT', 'TODO#src%231#obs%25x', '01J'))).toEqual({
      sourceId: 'src#1',
      observationId: 'obs%x',
      instance: '01J',
    });
    expect(todoOccurrence(rec('MODIFY', 'TODO#a#b', 'i'))).toBeUndefined();
    expect(todoOccurrence(rec('INSERT', 'SRC#a', 'OBS#b'))).toBeUndefined();
    expect(todoOccurrence(rec('INSERT', 'TODO#a', 'i'))).toBeUndefined();
    expect(todoOccurrence({ eventName: 'INSERT' } as DynamoDBRecord)).toBeUndefined();
  });

  it('reports retryable failures for retry, but not work stopped for an operator', async () => {
    const store = new FakeProcessingStore();
    const metrics: unknown[] = [];
    const handler = createHandler({
      store,
      metrics: (m) => void metrics.push(m),
      observationHotDays: 400,
      now: () => new Date('2026-10-17T12:00:00Z'),
      log: silentLog,
    });
    // No to-do and no decision exists for either: corruption, stopped, not retried.
    store.getObservationItem = async () => {
      throw new Error('throttled');
    };
    store.todos.set('a|retry|i', '2026-10-01T00:00:00.000000000Z');
    const r = await handler({
      Records: [
        rec('INSERT', 'TODO#a#stop', 'i', '10'),
        rec('INSERT', 'TODO#a#retry', 'i', '11'),
        rec('INSERT', 'SRC#x', 'OBS#y', '12'),
      ],
    });
    expect(r.batchItemFailures).toEqual([{ itemIdentifier: '11' }]);
    expect(metrics).toEqual([{ Corruption: 1, Failures: 1 }]);
  });
});

describe('processing metrics', () => {
  it.each(['muster', 'other'])(
    'writes one embedded-metric line for prefix %s, and nothing when there is nothing to report',
    async (prefix) => {
      const { count, processingEmfWriter } = await import('../src/processing/metrics.js');
      const lines: string[] = [];
      const write = processingEmfWriter(
        { prefix, environment: 'dev' },
        (l) => lines.push(l),
        () => 7,
      );
      const tally = {};
      count(tally, 'ResolvedNew');
      count(tally, 'ResolvedNew', 2);
      write(tally);
      write({});
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({
        _aws: {
          Timestamp: 7,
          CloudWatchMetrics: [
            {
              Namespace: 'Muster/Processing',
              Dimensions: [['Prefix', 'Environment']],
              Metrics: [{ Name: 'ResolvedNew', Unit: 'Count' }],
            },
          ],
        },
        Prefix: prefix,
        Environment: 'dev',
        ResolvedNew: 3,
      });
    },
  );
});
