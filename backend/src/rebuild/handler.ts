/**
 * The rebuild runner (ADR-0017 section 13). Invoked only by scripts/rebuild.sh, with the
 * operator's deployment credentials: `{"action": "start" | "continue" | "status", "runId": "…",
 * "shard": n, "claim": {"token": "…", "targetTableId": "…"}}` (the claim: claim.ts; `status`, which
 * changes nothing, needs none). Each invocation works as one shard until about three minutes are left,
 * checkpoints, and returns where the run stands.
 *
 * In restore mode (ADR-0018) the deployment names its stage, and the observations and control
 * tables it is given are the fresh generations; in the observations stage they must not be the
 * live ones.
 */
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { Context } from 'aws-lambda';
import { loadConfig } from '../config.js';
import { parseClaim } from './claim.js';
import { createLogger, type Logger } from '../logging.js';
import { documentClient } from '../store/dynamo.js';
import type { RebuildStore, RestoreStore } from './ports.js';
import { IN_FLIGHT, rebuildStep, type RebuildRequest, type RunSummary, type Stage } from './run.js';
import { DynamoRebuildStore } from './store.js';

export interface RebuildHandlerDeps {
  store: RebuildStore;
  targetTable: string;
  shards: number;
  now: () => Date;
  log?: Logger;
  /** Restore mode: the stage, the fresh generations, and the store's restore writes. */
  restore?: { stage: Stage; observationsTable: string; controlTable: string; store: RestoreStore };
}

function parseRequest(event: unknown): RebuildRequest {
  const e = event as Partial<RebuildRequest> | null;
  const claim = parseClaim(e?.claim);
  if (
    !e ||
    typeof e !== 'object' ||
    !['start', 'continue', 'status'].includes(String(e.action)) ||
    typeof e.runId !== 'string' ||
    (e.shard !== undefined && !Number.isInteger(e.shard)) ||
    (claim === undefined && (e.action !== 'status' || e.claim !== undefined))
  )
    throw new Error(
      'expected {"action": "start" | "continue" | "status", "runId": "<id>", "shard": <n>, "claim": {"token": "<hex>", "targetTableId": "<id>"}}',
    );
  return {
    action: e.action!,
    runId: e.runId,
    ...(e.shard !== undefined ? { shard: e.shard } : {}),
    ...(claim ? { claim } : {}),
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
        ...(deps.restore ? { restore: deps.restore } : {}),
      },
      parseRequest(event),
    );
}

/**
 * The restore stage this deployment runs, or undefined for a repair rebuild. In the observations
 * stage the tables it was given must not be the live ones (configuration refuses this too).
 */
export function restoreStage(
  env: Record<string, string | undefined>,
  tables: { observationsTable: string; controlTable: string },
): Stage | undefined {
  const mode = env.MUSTER_REBUILD_MODE ?? 'repair';
  const stage = env.MUSTER_REBUILD_STAGE;
  if (mode !== 'repair' && mode !== 'restore')
    throw new Error('MUSTER_REBUILD_MODE must be repair or restore');
  if (mode === 'repair') return undefined;
  if (stage !== 'observations' && stage !== 'inventory')
    throw new Error('MUSTER_REBUILD_STAGE must be observations or inventory in restore mode');
  if (stage === 'observations') {
    const liveObservations = env.MUSTER_RESTORE_LIVE_OBSERVATIONS_TABLE;
    const liveControl = env.MUSTER_RESTORE_LIVE_CONTROL_TABLE;
    if (!liveObservations || !liveControl)
      throw new Error('the restore observations stage needs the live table names to refuse them');
    if (tables.observationsTable === liveObservations || tables.controlTable === liveControl)
      throw new Error('the restore observations stage was given a live table');
  }
  return stage;
}

function fromEnvironment() {
  const config = loadConfig();
  const target = process.env.MUSTER_REBUILD_TARGET_TABLE;
  const live = process.env.MUSTER_REBUILD_LIVE_TABLE;
  if (!target) throw new Error('missing environment variable MUSTER_REBUILD_TARGET_TABLE');
  const shards = Number(process.env.MUSTER_REBUILD_SHARDS ?? '1');
  // Configuration already refuses this; a rebuild into the live table would corrupt it.
  if (target === live) throw new Error('the rebuild target is the live inventory table');
  const stage = restoreStage(process.env, config);
  // Room for every shard's requests in flight at once: two S3 reads per slot in the evidence pass.
  const sockets = { requestHandler: { httpsAgent: { maxSockets: 4 * IN_FLIGHT } } };
  const store = new DynamoRebuildStore(
    documentClient(new DynamoDBClient(sockets)),
    new S3Client(sockets),
    {
      observations: config.observationsTable,
      control: config.controlTable,
      evidenceBucket: config.evidenceBucket,
      target,
      // A repair rebuild reads the live table's history; a restore reads no live table.
      ...(stage === undefined && live ? { live } : {}),
    },
  );
  return createRebuildHandler({
    store,
    targetTable: target,
    shards,
    now: () => new Date(),
    ...(stage
      ? {
          restore: {
            stage,
            observationsTable: config.observationsTable,
            controlTable: config.controlTable,
            store,
          },
        }
      : {}),
  });
}

let cached: ReturnType<typeof createRebuildHandler> | undefined;
export const handler = async (event: unknown, context: Context): Promise<RunSummary> => {
  cached ??= fromEnvironment();
  return cached(event, context);
};
