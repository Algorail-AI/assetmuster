/**
 * The to-do sweep's function (ADR-0017 section 12): run every 15 minutes by its schedule, or on
 * demand by the operator. It ignores its event, so nothing in an invocation can change what it
 * does, and returns the run's report.
 *
 * Two sets of AWS clients (sweep-clients.ts): the work's, which refuse every request after the
 * run's hard stop, and the bookkeeping's, which do not. Every request is bounded either way.
 */
import { loadConfig } from '../config.js';
import { installation } from '../installation.js';
import { createLogger } from '../logging.js';
import { DynamoPendingIndex, DynamoSweepCheckpoints } from '../store/dynamo.js';
import { processingEmfWriter } from './metrics.js';
import { DynamoProcessingStore } from './store.js';
import { OBJECT_READ_TIMEOUT_MS, sweepClients } from './sweep-clients.js';
import {
  DEFAULT_TODO_SWEEP_BUDGET,
  runTodoSweep,
  TODO_SWEEP_PARTITION,
  type TodoSweepDeps,
} from './todo-sweep.js';

export function createTodoSweepHandler(deps: TodoSweepDeps) {
  return async () => runTodoSweep(deps);
}

function fromEnvironment() {
  const config = loadConfig();
  const inventory = process.env.MUSTER_INVENTORY_TABLE;
  if (!inventory) throw new Error('missing environment variable MUSTER_INVENTORY_TABLE');
  const { hardStop, work, workS3, bookkeeping } = sweepClients();
  return createTodoSweepHandler({
    index: new DynamoPendingIndex(bookkeeping, config.observationsTable),
    checkpoints: new DynamoSweepCheckpoints(
      bookkeeping,
      config.controlTable,
      TODO_SWEEP_PARTITION,
      true,
    ),
    store: new DynamoProcessingStore(
      work,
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
    metrics: processingEmfWriter(installation()),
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
