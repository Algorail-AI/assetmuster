/**
 * The rebuild runner (ADR-0017 section 13). Invoked only by scripts/rebuild.sh, with the
 * operator's deployment credentials: `{"action": "start" | "continue" | "status", "runId": "…",
 * "shard": n}`. Each invocation works as one shard until about three minutes are left,
 * checkpoints, and returns where the run stands.
 */
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { Context } from 'aws-lambda';
import { loadConfig } from '../config.js';
import { createLogger, type Logger } from '../logging.js';
import { documentClient } from '../store/dynamo.js';
import type { RebuildStore } from './ports.js';
import { rebuildStep, type RebuildRequest, type RunSummary } from './run.js';
import { DynamoRebuildStore } from './store.js';

export interface RebuildHandlerDeps {
  store: RebuildStore;
  targetTable: string;
  shards: number;
  now: () => Date;
  log?: Logger;
}

function parseRequest(event: unknown): RebuildRequest {
  const e = event as Partial<RebuildRequest> | null;
  if (
    !e ||
    typeof e !== 'object' ||
    !['start', 'continue', 'status'].includes(String(e.action)) ||
    typeof e.runId !== 'string' ||
    (e.shard !== undefined && !Number.isInteger(e.shard))
  )
    throw new Error(
      'expected {"action": "start" | "continue" | "status", "runId": "<id>", "shard": <n>}',
    );
  return {
    action: e.action!,
    runId: e.runId,
    ...(e.shard !== undefined ? { shard: e.shard } : {}),
  };
}

export function createRebuildHandler(deps: RebuildHandlerDeps) {
  const log = deps.log ?? createLogger({ service: 'rebuild' });
  return async (event: unknown, context: Pick<Context, 'getRemainingTimeInMillis'>) =>
    rebuildStep(
      {
        store: deps.store,
        log,
        now: deps.now,
        remainingMs: () => context.getRemainingTimeInMillis(),
        targetTable: deps.targetTable,
        shards: deps.shards,
      },
      parseRequest(event),
    );
}

function fromEnvironment() {
  const config = loadConfig();
  const target = process.env.MUSTER_REBUILD_TARGET_TABLE;
  const live = process.env.MUSTER_REBUILD_LIVE_TABLE;
  if (!target) throw new Error('missing environment variable MUSTER_REBUILD_TARGET_TABLE');
  const shards = Number(process.env.MUSTER_REBUILD_SHARDS ?? '1');
  // Configuration already refuses this; a rebuild into the live table would corrupt it.
  if (target === live) throw new Error('the rebuild target is the live inventory table');
  return createRebuildHandler({
    store: new DynamoRebuildStore(documentClient(new DynamoDBClient({})), new S3Client({}), {
      observations: config.observationsTable,
      control: config.controlTable,
      evidenceBucket: config.evidenceBucket,
      target,
    }),
    targetTable: target,
    shards,
    now: () => new Date(),
  });
}

let cached: ReturnType<typeof createRebuildHandler> | undefined;
export const handler = async (event: unknown, context: Context): Promise<RunSummary> => {
  cached ??= fromEnvironment();
  return cached(event, context);
};
