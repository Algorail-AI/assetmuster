/**
 * The re-merge pass's function (ADR-0017 section 7): run hourly by its schedule, or on demand by
 * scripts/remerge-now.sh. It ignores its event and returns the run's report.
 */
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { loadConfig } from '../config.js';
import { installation } from '../installation.js';
import { createLogger } from '../logging.js';
import { documentClient } from '../store/dynamo.js';
import { processingEmfWriter } from './metrics.js';
import { DEFAULT_REMERGE_BUDGET, runRemerge, type RemergeDeps } from './remerge.js';
import { DynamoRemergeStore } from './remerge-store.js';
import { DynamoProcessingStore } from './store.js';

export function createRemergeHandler(deps: RemergeDeps) {
  return async () => runRemerge(deps);
}

function fromEnvironment() {
  const config = loadConfig();
  const inventory = process.env.MUSTER_INVENTORY_TABLE;
  if (!inventory) throw new Error('missing environment variable MUSTER_INVENTORY_TABLE');
  const doc = documentClient(new DynamoDBClient({}));
  return createRemergeHandler({
    store: new DynamoRemergeStore(doc, { inventory, control: config.controlTable }),
    processing: new DynamoProcessingStore(doc, new S3Client({}), {
      observations: config.observationsTable,
      inventory,
      control: config.controlTable,
      evidenceBucket: config.evidenceBucket,
    }),
    metrics: processingEmfWriter(installation()),
    log: createLogger({ service: 'remerge' }),
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    budget: DEFAULT_REMERGE_BUDGET,
  });
}

let cached: ReturnType<typeof createRemergeHandler> | undefined;
export const handler = async () => {
  cached ??= fromEnvironment();
  return cached();
};
