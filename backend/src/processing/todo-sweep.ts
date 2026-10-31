/**
 * The to-do sweep (ADR-0017 sections 2 and 12): the guarantee that every report is decided. The
 * stream is the fast path; a to-do whose stream record was lost, outlived the stream's 24 hours,
 * or ran out of retries is found here, in the `T` shards of `byArchivePending`, once it is older
 * than the run's cutoff, and goes through exactly the code the stream uses (`processTodo`).
 *
 * - The cutoff is 15 minutes before the run starts, taken once for every pass the run starts.
 * - A to-do that fails with no decision in hand goes on its shard's retry list and is tried first
 *   by the next run. One that fails after its decision (archive or projection) has no to-do any
 *   more; it is counted and left for the decision-archive and projection sweeps.
 * - Work stops starting at the budget's time; at the hard stop the work's AWS requests are refused
 *   (hard-stop.ts) and projection stops, so checkpoints and metrics are always written.
 * - The heartbeat, `TodoSweepRuns`, is emitted only by a run whose every shard walk and oldest-to-do
 *   read finished. Item failures do not withhold it: they have their own alarm.
 */
import { TODO_SHARDS } from '../archive/shard.js';
import type { Logger } from '../logging.js';
import type { ItemKey, SweepCheckpointStore } from '../store/types.js';
import { sweepShards, type ShardIndex, type ShardReport, type SweepBudget } from '../sweep.js';
import { processTodo, type DecideDeps, type TodoOutcome } from './decide.js';
import type { HardStop } from './hard-stop.js';
import { todoOccurrenceOfKey } from './keys.js';
import {
  count,
  ProcessingMetric,
  type ProcessingMetrics,
  type ProcessingMetricsWriter,
} from './metrics.js';
import type { ProcessingStore } from './ports.js';

/** The to-do sweep's checkpoints in the control table; its role may touch no other partition. */
export const TODO_SWEEP_PARTITION = 'SWEEP#process-todo';

export interface TodoSweepBudget extends SweepBudget {
  /** From the run's start: the work's AWS requests are refused and projection stops. */
  hardStopMs: number;
  /** Retry-list keys kept per shard. */
  retryListMax: number;
}

export const DEFAULT_TODO_SWEEP_BUDGET: TodoSweepBudget = {
  shardsInParallel: 4,
  perShardInFlight: 2,
  maxItems: 2000,
  timeBudgetMs: 7 * 60_000,
  hardStopMs: 10 * 60_000,
  minAgeMs: 15 * 60_000,
  pageSize: 50,
  retryListMax: 25,
};

export interface TodoIndex extends ShardIndex {
  /** `receivedAt` of the oldest entry in a shard, whatever its age. */
  oldestPending(shard: string): Promise<string | undefined>;
}

export interface TodoSweepDeps {
  /** `byArchivePending`, read through the bookkeeping client (no hard stop). */
  index: TodoIndex;
  /** `SWEEP#process-todo`, through the bookkeeping client. */
  checkpoints: SweepCheckpointStore;
  /** The work: decide, archive, project. Its clients refuse requests after `hardStop.at`. */
  store: ProcessingStore;
  /** Shared with the work clients; set at the start of each run. */
  hardStop: HardStop;
  metrics: ProcessingMetricsWriter;
  log: Logger;
  now: () => Date;
  observationHotDays: number;
  budget: TodoSweepBudget;
  shards?: readonly string[];
  sleep?: (ms: number) => Promise<void>;
}

/** `malformed`: an entry in a to-do shard whose key is not a to-do's. */
export type SweepOutcome = TodoOutcome | 'malformed';

export interface TodoSweepReport {
  /** True when the run emitted its heartbeat. */
  completed: boolean;
  shardsCompleted: number;
  attempted: number;
  outcomes: Partial<Record<SweepOutcome | 'error', number>>;
  /** Shard walks (or the rotation) that failed outside any item. */
  walkFailures: number;
  /** Absent when the oldest-to-do read failed. */
  oldestTodoAgeSeconds?: number;
  shards: ShardReport<SweepOutcome>[];
}

export async function runTodoSweep(deps: TodoSweepDeps): Promise<TodoSweepReport> {
  const { budget } = deps;
  const log = deps.log.child({ trigger: 'sweep' });
  const started = deps.now().getTime();
  deps.hardStop.at = started + budget.hardStopMs;
  const tally: ProcessingMetrics = {};
  const decide: DecideDeps = {
    store: deps.store,
    log,
    metrics: tally,
    now: deps.now,
    observationHotDays: deps.observationHotDays,
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    deadline: { at: deps.hardStop.at, now: () => deps.now().getTime() },
  };

  const work = async (key: ItemKey): Promise<SweepOutcome> => {
    const occ = todoOccurrenceOfKey(key.pk, key.sk);
    if (!occ) {
      // Only ingestion and the restore write T shards, and only for to-dos.
      count(tally, ProcessingMetric.corruption);
      log.error('an entry in a to-do shard is not a to-do; skipped', { pk: key.pk, sk: key.sk });
      return 'malformed';
    }
    const outcome = await processTodo(decide, occ);
    log.info('to-do handled', { ...occ, outcome });
    return outcome;
  };

  const shards = deps.shards ?? TODO_SHARDS;
  let reports: ShardReport<SweepOutcome>[] = [];
  let rotationFailed = false;
  try {
    ({ reports } = await sweepShards<SweepOutcome>({
      index: deps.index,
      checkpoints: deps.checkpoints,
      work,
      log,
      now: deps.now,
      budget,
      shards,
      workFailedMessage: 'to-do sweep work failed',
      runCutoff: new Date(started - budget.minAgeMs).toISOString(),
      // Only a failure with no decision in hand: after a decision, the to-do is gone.
      retry: { max: budget.retryListMax, again: (o) => o === 'retry' },
    }));
  } catch (err) {
    // The rotation's read or write failed.
    rotationFailed = true;
    log.error('to-do sweep rotation failed', { error: (err as Error).message });
  }

  // The oldest to-do in every shard, stuck ones and ones newer than the cutoff included.
  let oldestTodoAgeSeconds: number | undefined;
  try {
    let oldest: string | undefined;
    for (const shard of shards) {
      const o = await deps.index.oldestPending(shard);
      if (o && (!oldest || o < oldest)) oldest = o;
    }
    oldestTodoAgeSeconds = oldest
      ? Math.max(0, Math.floor((deps.now().getTime() - Date.parse(oldest)) / 1000))
      : 0;
  } catch (err) {
    log.error('reading the oldest to-do failed', { error: (err as Error).message });
  }

  const outcomes: TodoSweepReport['outcomes'] = {};
  for (const r of reports)
    for (const [k, n] of Object.entries(r.outcomes) as [SweepOutcome | 'error', number][])
      outcomes[k] = (outcomes[k] ?? 0) + n;
  const walkFailures = reports.filter((r) => r.walkFailed).length + (rotationFailed ? 1 : 0);
  // Item failures are counted by processTodo itself. What it cannot count: a failed shard walk
  // (reported as one `error`), a work call that threw, the rotation, and the oldest-to-do read.
  const extraFailures =
    (outcomes.error ?? 0) + (rotationFailed ? 1 : 0) + (oldestTodoAgeSeconds === undefined ? 1 : 0);
  if (extraFailures > 0) count(tally, ProcessingMetric.failures, extraFailures);
  if (oldestTodoAgeSeconds !== undefined)
    tally[ProcessingMetric.oldestTodoAgeSeconds] = oldestTodoAgeSeconds;
  const completed = walkFailures === 0 && oldestTodoAgeSeconds !== undefined;
  if (completed) tally[ProcessingMetric.todoSweepRuns] = 1;

  const report: TodoSweepReport = {
    completed,
    shardsCompleted: reports.filter((r) => r.completed).length,
    attempted: reports.reduce((n, r) => n + r.attempted, 0),
    outcomes,
    walkFailures,
    ...(oldestTodoAgeSeconds !== undefined ? { oldestTodoAgeSeconds } : {}),
    shards: reports,
  };
  for (const r of reports) if (r.attempted > 0 || !r.completed) log.info('sweep shard', { ...r });
  log.info('to-do sweep finished', {
    completed,
    shardsCompleted: report.shardsCompleted,
    shardCount: shards.length,
    attempted: report.attempted,
    outcomes,
    walkFailures,
    oldestTodoAgeSeconds,
  });
  // Once, at the end, so the heartbeat's timestamp is the run's completion.
  deps.metrics(tally);
  return report;
}
