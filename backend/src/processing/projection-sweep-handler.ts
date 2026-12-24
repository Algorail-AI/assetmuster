/**
 * The projection sweep's function (ADR-0017 section 12): run every 15 minutes by its schedule, or
 * on demand by the operator. It ignores its event, so nothing in an invocation can change what it
 * does, and returns the run's report.
 */
import { loadConfig } from '../config.js';
import { installation } from '../installation.js';
import { createLogger } from '../logging.js';
import { DynamoSweepCheckpoints } from '../store/dynamo.js';
import { processingEmfWriter } from './metrics.js';
import { DynamoProjectPendingIndex } from './project-pending-index.js';
import {
  DEFAULT_PROJECTION_SWEEP_BUDGET,
  PROJECTION_SWEEP_PARTITION,
  runProjectionSweep,
  type ProjectionSweepDeps,
} from './projection-sweep.js';
import { DynamoProcessingStore } from './store.js';
import { OBJECT_READ_TIMEOUT_MS, sweepClients } from './sweep-clients.js';

export function createProjectionSweepHandler(deps: ProjectionSweepDeps) {
  return async () => runProjectionSweep(deps);
}

function fromEnvironment() {
  const config = loadConfig();
  const inventory = process.env.MUSTER_INVENTORY_TABLE;
  if (!inventory) throw new Error('missing environment variable MUSTER_INVENTORY_TABLE');
  const { hardStop, work, workS3, bookkeeping } = sweepClients();
  return createProjectionSweepHandler({
    index: new DynamoProjectPendingIndex(bookkeeping, inventory),
    checkpoints: new DynamoSweepCheckpoints(
      bookkeeping,
      config.controlTable,
      PROJECTION_SWEEP_PARTITION,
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
    log: createLogger({ service: 'projectionsweep' }),
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    budget: DEFAULT_PROJECTION_SWEEP_BUDGET,
  });
}

let cached: ReturnType<typeof createProjectionSweepHandler> | undefined;
export const handler = async () => {
  cached ??= fromEnvironment();
  return cached();
};
