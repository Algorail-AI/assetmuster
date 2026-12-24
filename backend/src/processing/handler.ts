/**
 * The processing stream consumer (ADR-0017 section 12): one invocation per batch of to-do inserts
 * from the observations table's stream. Each to-do is decided, archived and projected. A record
 * that may succeed later is reported as a batch item failure, so Lambda retries it; one stopped
 * for an operator is not, because retrying cannot help. A to-do whose record exhausts its retries,
 * or is lost, is decided by the to-do sweep (todo-sweep.ts).
 */
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { DynamoDBBatchResponse, DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import { loadConfig } from '../config.js';
import { installation } from '../installation.js';
import { createLogger, type Logger } from '../logging.js';
import { documentClient } from '../store/dynamo.js';
import { mapLimit } from '../sweep.js';
import { processTodo, type DecideDeps } from './decide.js';
import { todoOccurrenceOfKey, type OccurrenceId } from './keys.js';
import {
  processingEmfWriter,
  type ProcessingMetrics,
  type ProcessingMetricsWriter,
} from './metrics.js';
import type { ProcessingStore } from './ports.js';
import { DynamoProcessingStore } from './store.js';

/** The occurrence a to-do insert names, or undefined when the record is not a to-do insert. */
export function todoOccurrence(record: DynamoDBRecord): OccurrenceId | undefined {
  if (record.eventName !== 'INSERT') return undefined;
  return todoOccurrenceOfKey(record.dynamodb?.Keys?.pk?.S, record.dynamodb?.Keys?.sk?.S);
}

export interface ProcessingDeps {
  store: ProcessingStore;
  metrics: ProcessingMetricsWriter;
  observationHotDays: number;
  now: () => Date;
  log?: Logger;
  /** To-dos decided at once within a batch. */
  inFlight?: number;
}

export function createHandler(deps: ProcessingDeps) {
  const log = deps.log ?? createLogger({ service: 'processing' });
  return async (event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> => {
    const tally: ProcessingMetrics = {};
    const decide: DecideDeps = {
      store: deps.store,
      log,
      metrics: tally,
      now: deps.now,
      observationHotDays: deps.observationHotDays,
    };
    const failures: string[] = [];
    await mapLimit(event.Records ?? [], deps.inFlight ?? 4, async (record) => {
      const occ = todoOccurrence(record);
      if (!occ) return;
      const outcome = await processTodo(decide, occ);
      log.info('to-do handled', { trigger: 'stream', ...occ, outcome });
      // Unfinished work (decided, but archiving or projection failed) is retried by the stream
      // as well: a redelivery continues from the decision it finds.
      if ((outcome === 'retry' || outcome === 'unfinished') && record.dynamodb?.SequenceNumber)
        failures.push(record.dynamodb.SequenceNumber);
    });
    deps.metrics(tally);
    return { batchItemFailures: failures.map((itemIdentifier) => ({ itemIdentifier })) };
  };
}

function fromEnvironment() {
  const config = loadConfig();
  const inventory = process.env.MUSTER_INVENTORY_TABLE;
  if (!inventory) throw new Error('missing environment variable MUSTER_INVENTORY_TABLE');
  return createHandler({
    store: new DynamoProcessingStore(documentClient(new DynamoDBClient({})), new S3Client({}), {
      observations: config.observationsTable,
      inventory,
      control: config.controlTable,
      evidenceBucket: config.evidenceBucket,
    }),
    metrics: processingEmfWriter(installation()),
    observationHotDays: config.observationHotDays,
    now: () => new Date(),
  });
}

let cached: ReturnType<typeof createHandler> | undefined;
export const handler = async (event: DynamoDBStreamEvent) => {
  cached ??= fromEnvironment();
  return cached(event);
};
