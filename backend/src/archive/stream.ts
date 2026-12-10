/**
 * The archiver's stream path (ADR-0011 decision 4): confirm each newly inserted observation.
 *
 * The event source filter already passes only `INSERT` records whose `pk` begins with `SRC#`, but
 * correctness never depends on it: this code ignores anything that is not an observation insert.
 * A failed confirmation is reported as a batch item failure, so Lambda retries from that record
 * and, after its retries, sends it to the dead-letter queue. The sweep catches whatever is left.
 */
import type { DynamoDBBatchResponse, DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import { failureFields } from '../error-log.js';
import type { Logger } from '../logging.js';
import type { ItemKey } from '../store/types.js';
import type { ConfirmOutcome } from './confirm.js';
import { ArchiveMetric, type MetricsWriter } from './metrics.js';
import { mapLimit } from './sweep.js';

export interface StreamDeps {
  confirm: (key: ItemKey) => Promise<ConfirmOutcome>;
  metrics: MetricsWriter;
  log: Logger;
  inFlight?: number;
}

/** The observation key of a stream record, or undefined when the record is not an observation insert. */
export function observationInsertKey(record: DynamoDBRecord): ItemKey | undefined {
  if (record.eventName !== 'INSERT') return undefined;
  const pk = record.dynamodb?.Keys?.pk?.S;
  const sk = record.dynamodb?.Keys?.sk?.S;
  if (!pk?.startsWith('SRC#') || !sk?.startsWith('OBS#')) return undefined;
  return { pk, sk };
}

export async function handleStream(
  deps: StreamDeps,
  event: DynamoDBStreamEvent,
): Promise<DynamoDBBatchResponse> {
  const failures: string[] = [];
  let confirmations = 0;
  let mismatches = 0;
  await mapLimit(event.Records, deps.inFlight ?? 10, async (record) => {
    const key = observationInsertKey(record);
    if (!key) return;
    let outcome: ConfirmOutcome | 'error';
    try {
      outcome = await deps.confirm(key);
    } catch (err) {
      outcome = 'error';
      deps.log.error('stream confirmation failed', {
        pk: key.pk,
        sk: key.sk,
        ...failureFields(err),
      });
    }
    if (outcome === 'confirmed') confirmations++;
    // A fresh insert without `instance` means an old, ttl-stamping ingestion is still writing (a
    // forbidden rollback, ADR-0011 decision 5); a missing one is unusual. Neither is retryable.
    if (outcome === 'legacy') {
      mismatches++; // alarmed with mismatches: it can never expire without a human
      deps.log.warn(
        'observation inserted without instance or hotUntil; is an old ingestion running?',
        {
          pk: key.pk,
          sk: key.sk,
        },
      );
    }
    if (outcome === 'missing')
      deps.log.warn('inserted observation no longer exists', { pk: key.pk, sk: key.sk });
    // A mismatch is final until a human resolves it: retrying cannot help, so it is not a failure
    // here. It is alarmed, and the item stays pending, so the sweep keeps reporting it.
    if (outcome === 'mismatch') mismatches++;
    if ((outcome === 'failed' || outcome === 'error') && record.dynamodb?.SequenceNumber)
      failures.push(record.dynamodb.SequenceNumber);
  });
  deps.metrics({
    [ArchiveMetric.confirmations]: confirmations,
    [ArchiveMetric.contentMismatches]: mismatches,
    [ArchiveMetric.failures]: failures.length,
  });
  return { batchItemFailures: failures.map((itemIdentifier) => ({ itemIdentifier })) };
}
