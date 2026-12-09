/**
 * One run of a processing sweep (ADR-0017 section 12): the bookkeeping the to-do, decision-archive
 * and projection sweeps share, so the three cannot drift apart. What differs is the work on one
 * entry, which outcomes are worth retrying, and how the backlog's age is read.
 *
 * - The run's hard stop is set first: after it, the work's AWS clients refuse every request
 *   (hard-stop.ts), and the work's own deadline (projection's) is the same moment.
 * - The shard walk is `sweepShards`, with one cutoff for every pass the run starts and a retry
 *   list for outcomes worth another try.
 * - After the walk, the backlog's age is read, whatever the cutoff, so stuck entries count.
 * - `Failures` gains one for each shard walk, work call, rotation or age read that failed outside
 *   any item; failures inside an item are the work's to count.
 * - The heartbeat is emitted only when every shard walk, the rotation and the age read finished.
 *   Item failures do not withhold it: they have their own alarm.
 * - Metrics are written once, at the end, so the heartbeat's timestamp is the run's completion.
 */
import { failureFields } from '../error-log.js';
import type { Logger } from '../logging.js';
import type { ItemKey, SweepCheckpointStore } from '../store/types.js';
import { sweepShards, type ShardIndex, type ShardReport, type SweepBudget } from '../sweep.js';
import type { HardStop } from './hard-stop.js';
import {
  count,
  ProcessingMetric,
  type ProcessingMetricName,
  type ProcessingMetrics,
  type ProcessingMetricsWriter,
} from './metrics.js';

export interface ProcessingSweepBudget extends SweepBudget {
  /** From the run's start: the work's AWS requests are refused and projection stops. */
  hardStopMs: number;
  /** Retry-list keys kept per shard. */
  retryListMax: number;
}

/** What every processing sweep's run is given. */
export interface ProcessingSweepRunDeps {
  /** The index the sweep walks, read through the bookkeeping client (no hard stop). */
  index: ShardIndex;
  /** The sweep's own checkpoints, through the bookkeeping client. */
  checkpoints: SweepCheckpointStore;
  /** Shared with the work clients; set at the start of each run. */
  hardStop: HardStop;
  metrics: ProcessingMetricsWriter;
  log: Logger;
  now: () => Date;
  budget: ProcessingSweepBudget;
  shards: readonly string[];
}

/** What the work on one entry is given. */
export interface SweepWorkContext {
  /** The run's tally; the work counts its own item failures here. */
  tally: ProcessingMetrics;
  /** The run's logger, `trigger: "sweep"`. */
  log: Logger;
  /** The hard stop, for work with a deadline of its own (projection). */
  deadline: { at: number; now: () => number };
}

export interface ProcessingSweepSpec<O extends string> {
  /** As in log messages: "to-do sweep". */
  label: string;
  /** Log message for an entry whose work threw. */
  workFailedMessage: string;
  /** Log message when the age read fails. */
  ageFailedMessage: string;
  makeWork: (ctx: SweepWorkContext) => (key: ItemKey) => Promise<O>;
  /** Whether an outcome goes on the retry list. */
  retry: (outcome: O) => boolean;
  /** The backlog's age in seconds, 0 when there is none; throws when it cannot be read whole. */
  ageSeconds: () => Promise<number>;
  heartbeat: ProcessingMetricName;
  ageMetric: ProcessingMetricName;
  /** The field the finished log line names the age by. */
  ageField: string;
}

export interface ProcessingSweepReport<O extends string> {
  /** True when the run emitted its heartbeat. */
  completed: boolean;
  shardsCompleted: number;
  attempted: number;
  outcomes: Partial<Record<O | 'error', number>>;
  /** Shard walks (or the rotation) that failed outside any item. */
  walkFailures: number;
  /** Absent when the age read failed. */
  ageSeconds?: number;
  shards: ShardReport<O>[];
}

export async function runProcessingSweep<O extends string>(
  deps: ProcessingSweepRunDeps,
  spec: ProcessingSweepSpec<O>,
): Promise<ProcessingSweepReport<O>> {
  const { budget } = deps;
  const log = deps.log.child({ trigger: 'sweep' });
  const started = deps.now().getTime();
  deps.hardStop.at = started + budget.hardStopMs;
  const tally: ProcessingMetrics = {};
  const work = spec.makeWork({
    tally,
    log,
    deadline: { at: deps.hardStop.at, now: () => deps.now().getTime() },
  });

  let reports: ShardReport<O>[] = [];
  let rotationFailed = false;
  try {
    ({ reports } = await sweepShards<O>({
      index: deps.index,
      checkpoints: deps.checkpoints,
      work,
      log,
      now: deps.now,
      budget,
      shards: deps.shards,
      workFailedMessage: spec.workFailedMessage,
      runCutoff: new Date(started - budget.minAgeMs).toISOString(),
      retry: { max: budget.retryListMax, again: spec.retry },
    }));
  } catch (err) {
    // The rotation's read or write failed.
    rotationFailed = true;
    log.error(`${spec.label} rotation failed`, failureFields(err));
  }

  let ageSeconds: number | undefined;
  try {
    ageSeconds = await spec.ageSeconds();
  } catch (err) {
    log.error(spec.ageFailedMessage, failureFields(err));
  }

  const outcomes: ProcessingSweepReport<O>['outcomes'] = {};
  for (const r of reports)
    for (const [k, n] of Object.entries(r.outcomes) as [O | 'error', number][])
      outcomes[k] = (outcomes[k] ?? 0) + n;
  const walkFailures = reports.filter((r) => r.walkFailed).length + (rotationFailed ? 1 : 0);
  // Item failures are counted by the work itself. What it cannot count: a failed shard walk
  // (reported as one `error`), a work call that threw, the rotation, and the age read.
  const extraFailures =
    (outcomes.error ?? 0) + (rotationFailed ? 1 : 0) + (ageSeconds === undefined ? 1 : 0);
  if (extraFailures > 0) count(tally, ProcessingMetric.failures, extraFailures);
  if (ageSeconds !== undefined) tally[spec.ageMetric] = ageSeconds;
  const completed = walkFailures === 0 && ageSeconds !== undefined;
  if (completed) tally[spec.heartbeat] = 1;

  const report: ProcessingSweepReport<O> = {
    completed,
    shardsCompleted: reports.filter((r) => r.completed).length,
    attempted: reports.reduce((n, r) => n + r.attempted, 0),
    outcomes,
    walkFailures,
    ...(ageSeconds !== undefined ? { ageSeconds } : {}),
    shards: reports,
  };
  for (const r of reports) if (r.attempted > 0 || !r.completed) log.info('sweep shard', { ...r });
  log.info(`${spec.label} finished`, {
    completed,
    shardsCompleted: report.shardsCompleted,
    shardCount: deps.shards.length,
    attempted: report.attempted,
    outcomes,
    walkFailures,
    [spec.ageField]: ageSeconds,
  });
  // Once, at the end, so the heartbeat's timestamp is the run's completion.
  deps.metrics(tally);
  return report;
}

/** Seconds from an ISO time to now, never negative; 0 when there is no time. */
export function ageSince(iso: string | undefined, nowMs: number): number {
  return iso ? Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000)) : 0;
}
