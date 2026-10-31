/**
 * The to-do sweep's function (ADR-0017 section 12): run every 15 minutes by its schedule, or on
 * demand by the operator. It ignores its event, so nothing in an invocation can change what it
 * does, and returns the run's report.
 *
 * Two sets of AWS clients: the work's (decide, archive, project), which refuse every request
 * after the run's hard stop, and the bookkeeping's (the to-do index, the checkpoints), which do
 * not, so the run can always record where it got to. Every request is bounded either way.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { documentClient, DynamoPendingIndex, DynamoSweepCheckpoints } from '../store/dynamo.js';
import { addHardStop, BOUNDED_REQUESTS, type HardStop } from './hard-stop.js';
import { processingEmfWriter } from './metrics.js';
import { DynamoProcessingStore } from './store.js';
import {
  DEFAULT_TODO_SWEEP_BUDGET,
  runTodoSweep,
  TODO_SWEEP_PARTITION,
  type TodoSweepDeps,
} from './todo-sweep.js';

/** One S3 read, every attempt and the body included. */
const OBJECT_READ_TIMEOUT_MS = 15_000;

export function createTodoSweepHandler(deps: TodoSweepDeps) {
  return async () => runTodoSweep(deps);
}

function fromEnvironment() {
  const config = loadConfig();
  const inventory = process.env.MUSTER_INVENTORY_TABLE;
  if (!inventory) throw new Error('missing environment variable MUSTER_INVENTORY_TABLE');
  const hardStop: HardStop = { at: Number.POSITIVE_INFINITY };
  const workDynamo = new DynamoDBClient({ requestHandler: BOUNDED_REQUESTS });
  const workS3 = new S3Client({ requestHandler: BOUNDED_REQUESTS });
  addHardStop(workDynamo, hardStop);
  addHardStop(workS3, hardStop);
  const bookkeeping = documentClient(new DynamoDBClient({ requestHandler: BOUNDED_REQUESTS }));
  return createTodoSweepHandler({
    index: new DynamoPendingIndex(bookkeeping, config.observationsTable),
    checkpoints: new DynamoSweepCheckpoints(
      bookkeeping,
      config.controlTable,
      TODO_SWEEP_PARTITION,
      true,
    ),
    store: new DynamoProcessingStore(
      documentClient(workDynamo),
      workS3,
      {
        observations: config.observationsTable,
        inventory,
        control: config.controlTable,
        evidenceBucket: config.evidenceBucket,
      },
      { objectReadTimeoutMs: OBJECT_READ_TIMEOUT_MS },
    ),
    hardStop,
    metrics: processingEmfWriter(config.environment),
    log: createLogger({ service: 'todosweep' }),
    now: () => new Date(),
    observationHotDays: config.observationHotDays,
    budget: DEFAULT_TODO_SWEEP_BUDGET,
  });
}

let cached: ReturnType<typeof createTodoSweepHandler> | undefined;
export const handler = async () => {
  cached ??= fromEnvironment();
  return cached();
};
