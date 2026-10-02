/**
 * Lambda entry point for the archiver (ADR-0011). One function, one narrow role, two triggers:
 * DynamoDB stream batches from the observations table, and the scheduled sweep, whose
 * EventBridge rule sends `{ "kind": "sweep" }`.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import type { DynamoDBBatchResponse, DynamoDBStreamEvent } from 'aws-lambda';
import { loadConfig } from '../config.js';
import { createLogger, type Logger } from '../logging.js';
import { documentClient, DynamoArchiveStore, DynamoSweepCheckpoints } from '../store/dynamo.js';
import { S3ArchiveEvidence } from '../store/evidence.js';
import type {
  ArchiveEvidence,
  ArchiveObservationStore,
  ItemKey,
  SweepCheckpointStore,
} from '../store/types.js';
import { confirmArchive } from './confirm.js';
import { emfWriter, type MetricsWriter } from './metrics.js';
import { handleStream } from './stream.js';
import { runSweep, type SweepBudget, type SweepReport } from './sweep.js';

export interface ArchiverDeps {
  observations: ArchiveObservationStore;
  evidence: ArchiveEvidence;
  checkpoints: SweepCheckpointStore;
  metrics: MetricsWriter;
  observationHotDays: number;
  budget: SweepBudget;
  now: () => Date;
  log?: Logger;
}

export type ArchiverEvent = DynamoDBStreamEvent | { kind: 'sweep' };

function isStreamEvent(event: unknown): event is DynamoDBStreamEvent {
  return Array.isArray((event as { Records?: unknown }).Records);
}

export function createHandler(deps: ArchiverDeps) {
  const log = deps.log ?? createLogger({ service: 'archiver' });
  const confirm = (key: ItemKey) =>
    confirmArchive(
      {
        observations: deps.observations,
        evidence: deps.evidence,
        observationHotDays: deps.observationHotDays,
        now: deps.now,
        log,
      },
      key,
    );
  return async (event: ArchiverEvent): Promise<DynamoDBBatchResponse | SweepReport> => {
    if (isStreamEvent(event)) return handleStream({ confirm, metrics: deps.metrics, log }, event);
    if ((event as { kind?: unknown }).kind === 'sweep') {
      return runSweep({
        observations: deps.observations,
        checkpoints: deps.checkpoints,
        confirm,
        metrics: deps.metrics,
        log: log.child({ trigger: 'sweep' }),
        now: deps.now,
        budget: deps.budget,
      });
    }
    log.warn('ignored an event that is neither a stream batch nor a sweep');
    throw new Error('unrecognized archiver event');
  };
}

/** Wire real AWS clients. Created once per container. */
function fromEnvironment() {
  const config = loadConfig();
  const doc = documentClient(new DynamoDBClient({}));
  return createHandler({
    observations: new DynamoArchiveStore(doc, config.observationsTable),
    evidence: new S3ArchiveEvidence(new S3Client({}), config.evidenceBucket),
    checkpoints: new DynamoSweepCheckpoints(doc, config.controlTable),
    metrics: emfWriter(config.environment),
    observationHotDays: config.observationHotDays,
    budget: config.sweep,
    now: () => new Date(),
  });
}

let cached: ReturnType<typeof createHandler> | undefined;
export const handler = async (event: ArchiverEvent) => {
  cached ??= fromEnvironment();
  return cached(event);
};
