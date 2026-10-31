/**
 * The archive sweep: the safety net behind the stream path (ADR-0011 decision 4).
 *
 * Each run walks the `byArchivePending` shards and confirms entries received before the pass's
 * cutoff. A pass over a shard uses one cutoff, fixed when the pass starts, so continuing arrivals
 * cannot make it endless. When a budget runs out part-way, the shard's cursor and cutoff are saved
 * and the next run resumes there. When a pass completes, the checkpoint resets, so the next pass
 * starts again from the oldest pending entry and anything that failed earlier is retried.
 */
import type { Logger } from '../logging.js';
import type { ArchiveObservationStore, ItemKey, SweepCheckpointStore } from '../store/types.js';
import { sweepShards, type ShardReport as CoreShardReport, type SweepBudget } from '../sweep.js';
import type { ConfirmOutcome } from './confirm.js';
import { ArchiveMetric, type MetricsWriter } from './metrics.js';
import { ARCHIVE_SHARDS } from './shard.js';

export { mapLimit, type SweepBudget } from '../sweep.js';

export const DEFAULT_SWEEP_BUDGET: SweepBudget = {
  shardsInParallel: 4,
  perShardInFlight: 10,
  maxItems: 5000,
  timeBudgetMs: 10 * 60_000,
  minAgeMs: 15 * 60_000,
  pageSize: 100,
};

export interface SweepDeps {
  observations: ArchiveObservationStore;
  checkpoints: SweepCheckpointStore;
  confirm: (key: ItemKey) => Promise<ConfirmOutcome>;
  metrics: MetricsWriter;
  log: Logger;
  now: () => Date;
  budget: SweepBudget;
  shards?: readonly string[];
}

export type ShardReport = Omit<CoreShardReport<ConfirmOutcome>, 'walkFailed'>;

export interface SweepReport {
  shardsCompleted: number;
  shards: ShardReport[];
  confirmations: number;
  mismatches: number;
  failures: number;
  /** A lower bound when `pendingCountComplete` is false (the count ran out of time). */
  pendingCount: number;
  pendingCountComplete: boolean;
  oldestPendingAgeSeconds: number;
}

export async function runSweep(deps: SweepDeps): Promise<SweepReport> {
  const walked = await sweepShards<ConfirmOutcome>({
    index: deps.observations,
    checkpoints: deps.checkpoints,
    work: deps.confirm,
    log: deps.log,
    now: deps.now,
    budget: deps.budget,
    shards: deps.shards ?? ARCHIVE_SHARDS,
    workFailedMessage: 'sweep confirmation failed',
  });
  // The confirmation budget's end, counted from after the rotation read, as it always was.
  const deadline = walked.deadline;
  const reports: ShardReport[] = walked.reports.map(({ walkFailed: _walkFailed, ...r }) => r);
  const shards = reports.map((r) => r.shard);

  // Backlog measured on its own, independent of any checkpoint. Keys-only reads, so cheap.
  // The count gets two minutes past the confirmation budget, then stops: the run must finish
  // inside Lambda's limit, or Lambda would retry it and overlap the next one.
  const countStop = deadline + 2 * 60_000;
  let pendingCount = 0;
  let pendingCountComplete = true;
  let oldest: string | undefined;
  for (const shard of shards) {
    const c = await deps.observations.countPending(shard, countStop);
    pendingCount += c.count;
    pendingCountComplete &&= c.complete;
    const o = await deps.observations.oldestPending(shard);
    if (o && (!oldest || o < oldest)) oldest = o;
  }
  const nowMs = deps.now().getTime();
  const oldestPendingAgeSeconds = oldest
    ? Math.max(0, Math.floor((nowMs - Date.parse(oldest)) / 1000))
    : 0;

  const sum = (k: ConfirmOutcome | 'error') =>
    reports.reduce((n, r) => n + (r.outcomes[k] ?? 0), 0);
  const report: SweepReport = {
    shardsCompleted: reports.filter((r) => r.completed).length,
    shards: reports,
    confirmations: sum('confirmed'),
    // Pre-ADR-0017 items are alarmed with mismatches: neither can expire without a human.
    mismatches: sum('mismatch') + sum('legacy'),
    failures: sum('failed') + sum('error'),
    pendingCount,
    pendingCountComplete,
    oldestPendingAgeSeconds,
  };
  for (const r of reports) deps.log.info('sweep shard', { ...r });
  deps.log.info('sweep finished', {
    shardsCompleted: report.shardsCompleted,
    shardCount: shards.length,
    confirmations: report.confirmations,
    mismatches: report.mismatches,
    failures: report.failures,
    pendingCount,
    pendingCountComplete,
    oldestPendingAgeSeconds,
  });
  // The heartbeat is emitted on every run that gets this far, even when nothing is pending.
  deps.metrics({
    [ArchiveMetric.pendingCount]: pendingCount,
    [ArchiveMetric.oldestPendingAgeSeconds]: oldestPendingAgeSeconds,
    [ArchiveMetric.confirmations]: report.confirmations,
    [ArchiveMetric.contentMismatches]: report.mismatches,
    [ArchiveMetric.failures]: report.failures,
    [ArchiveMetric.sweepHeartbeat]: report.shardsCompleted,
  });
  return report;
}
