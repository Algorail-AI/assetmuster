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
 * - The run's bookkeeping is shared with the other processing sweeps (sweep-run.ts).
 */
import { TODO_SHARDS } from '../archive/shard.js';
import type { Logger } from '../logging.js';
import type { ItemKey, SweepCheckpointStore } from '../store/types.js';
import type { ShardIndex, ShardReport } from '../sweep.js';
import { processTodo, type DecideDeps, type TodoOutcome } from './decide.js';
import type { HardStop } from './hard-stop.js';
import { todoOccurrenceOfKey } from './keys.js';
import { count, ProcessingMetric, type ProcessingMetricsWriter } from './metrics.js';
import type { ProcessingStore } from './ports.js';
import { ageSince, runProcessingSweep, type ProcessingSweepBudget } from './sweep-run.js';

/** The to-do sweep's checkpoints in the control table; its role may touch no other partition. */
export const TODO_SWEEP_PARTITION = 'SWEEP#process-todo';

export type TodoSweepBudget = ProcessingSweepBudget;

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
  const shards = deps.shards ?? TODO_SHARDS;
  const { ageSeconds, ...report } = await runProcessingSweep<SweepOutcome>(
    { ...deps, shards },
    {
      label: 'to-do sweep',
      workFailedMessage: 'to-do sweep work failed',
      ageFailedMessage: 'reading the oldest to-do failed',
      makeWork: ({ tally, log, deadline }) => {
        const decide: DecideDeps = {
          store: deps.store,
          log,
          metrics: tally,
          now: deps.now,
          observationHotDays: deps.observationHotDays,
          ...(deps.sleep ? { sleep: deps.sleep } : {}),
          deadline,
        };
        return async (key: ItemKey): Promise<SweepOutcome> => {
          const occ = todoOccurrenceOfKey(key.pk, key.sk);
          if (!occ) {
            // Only ingestion and the restore write T shards, and only for to-dos.
            count(tally, ProcessingMetric.corruption);
            log.error('an entry in a to-do shard is not a to-do; skipped', {
              pk: key.pk,
              sk: key.sk,
            });
            return 'malformed';
          }
          const outcome = await processTodo(decide, occ);
          log.info('to-do handled', { ...occ, outcome });
          return outcome;
        };
      },
      // Only a failure with no decision in hand: after a decision, the to-do is gone.
      retry: (o) => o === 'retry',
      // The oldest to-do in every shard, stuck ones and ones newer than the cutoff included.
      ageSeconds: async () => {
        let oldest: string | undefined;
        for (const shard of shards) {
          const o = await deps.index.oldestPending(shard);
          if (o && (!oldest || o < oldest)) oldest = o;
        }
        return ageSince(oldest, deps.now().getTime());
      },
      heartbeat: ProcessingMetric.todoSweepRuns,
      ageMetric: ProcessingMetric.oldestTodoAgeSeconds,
      ageField: 'oldestTodoAgeSeconds',
    },
  );
  return { ...report, ...(ageSeconds !== undefined ? { oldestTodoAgeSeconds: ageSeconds } : {}) };
}
