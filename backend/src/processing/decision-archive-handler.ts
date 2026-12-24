/**
 * The decision-archive sweep's function (ADR-0017 sections 10 and 12): run every 5 minutes by its
 * schedule, or on demand by the operator. It ignores its event, so nothing in an invocation can
 * change what it does, and returns the run's report.
 *
 * Its role reaches only the observations table's decision items and `D` shards, the decision
 * copies in S3, and its own checkpoint, so it has no inventory table: the store is given none,
 * and any call that needed one would fail closed.
 */
import { loadConfig } from '../config.js';
import { installation } from '../installation.js';
import { createLogger } from '../logging.js';
import { DynamoPendingIndex, DynamoSweepCheckpoints } from '../store/dynamo.js';
import {
  DECISION_ARCHIVE_PARTITION,
  DEFAULT_DECISION_ARCHIVE_BUDGET,
  runDecisionArchiveSweep,
  type DecisionArchiveDeps,
} from './decision-archive-sweep.js';
import { processingEmfWriter } from './metrics.js';
import { DynamoProcessingStore } from './store.js';
import { OBJECT_READ_TIMEOUT_MS, sweepClients } from './sweep-clients.js';

export function createDecisionArchiveHandler(deps: DecisionArchiveDeps) {
  return async () => runDecisionArchiveSweep(deps);
}

function fromEnvironment() {
  const config = loadConfig();
  const { hardStop, work, workS3, bookkeeping } = sweepClients();
  const tables = {
    observations: config.observationsTable,
    inventory: '', // none: see above
    control: config.controlTable,
    evidenceBucket: config.evidenceBucket,
  };
  return createDecisionArchiveHandler({
    index: new DynamoPendingIndex(bookkeeping, config.observationsTable),
    checkpoints: new DynamoSweepCheckpoints(
      bookkeeping,
      config.controlTable,
      DECISION_ARCHIVE_PARTITION,
      true,
    ),
    store: new DynamoProcessingStore(work, workS3, tables, {
      objectReadTimeoutMs: OBJECT_READ_TIMEOUT_MS,
    }),
    // The age read runs after the work, so it uses the bookkeeping client. It reads no S3.
    ageStore: new DynamoProcessingStore(bookkeeping, workS3, tables),
    hardStop,
    metrics: processingEmfWriter(installation()),
    log: createLogger({ service: 'decisionarchive' }),
    now: () => new Date(),
    budget: DEFAULT_DECISION_ARCHIVE_BUDGET,
  });
}

let cached: ReturnType<typeof createDecisionArchiveHandler> | undefined;
export const handler = async () => {
  cached ??= fromEnvironment();
  return cached();
};
