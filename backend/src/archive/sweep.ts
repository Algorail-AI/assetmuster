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
import type {
  ArchiveObservationStore,
  ItemKey,
  SweepCheckpoint,
  SweepCheckpointStore,
} from '../store/types.js';
import type { ConfirmOutcome } from './confirm.js';
import { ArchiveMetric, type MetricsWriter } from './metrics.js';
import { ARCHIVE_SHARDS } from './shard.js';

export interface SweepBudget {
  /** Shards worked on at once. */
  shardsInParallel: number;
  /** Confirmations in flight per shard. */
  perShardInFlight: number;
  /**
   * Most entries one run will attempt, split evenly across the shards. Shard labels are a hash of
   * the observation id, so the backlog spreads evenly too, and an even split means no shard can
   * take another's share (no starvation).
   */
  maxItems: number;
  /** Wall-clock budget for confirming, kept well inside Lambda's 15-minute limit. */
  timeBudgetMs: number;
  /** Entries younger than this are left to the stream path. */
  minAgeMs: number;
  /** Index page size. */
  pageSize: number;
}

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

export interface ShardReport {
  shard: string;
  /** False only when the run's time ran out before this shard could even query its index. */
  hadTurn: boolean;
  completed: boolean;
  attempted: number;
  outcomes: Partial<Record<ConfirmOutcome | 'error', number>>;
}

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
  const all = deps.shards ?? ARCHIVE_SHARDS;
  // Start where the last run said to: a shard that got no turn last time goes first, so even if
  // confirmations are slow enough to overrun their slices, no shard is skipped run after run.
  const start = (await deps.checkpoints.getStartShard()) % all.length;
  const shards = [...all.slice(start), ...all.slice(0, start)];
  const deadline = deps.now().getTime() + deps.budget.timeBudgetMs;
  const perShard = Math.max(1, Math.ceil(deps.budget.maxItems / shards.length));
  // Each shard also gets its own slice of the time budget, counted from when it starts, so slow
  // early shards cannot use up the time of the ones after them. Shards run in waves of
  // `shardsInParallel`, so the slices of all the waves add up to the whole budget.
  const slice = Math.max(
    1,
    Math.floor(
      (deps.budget.timeBudgetMs * Math.min(deps.budget.shardsInParallel, shards.length)) /
        shards.length,
    ),
  );

  const reports = await mapLimit(shards, deps.budget.shardsInParallel, (shard) =>
    sweepShard(deps, shard, Math.min(deadline, deps.now().getTime() + slice), perShard).catch(
      (err: unknown): ShardReport => {
        deps.log.error('sweep shard failed', { shard, error: (err as Error).message });
        // It failed, but it did get its turn; rotation must move past it, not stick on it.
        return { shard, hadTurn: true, completed: false, attempted: 0, outcomes: { error: 1 } };
      },
    ),
  );

  // The next run starts at the first shard that got no turn at all (time ran out before it could
  // query). If every shard got a turn, even a failed one, it moves on by one, so the order keeps
  // rotating.
  const starved = reports.findIndex((r) => !r.hadTurn);
  const nextStart = (start + (starved === -1 ? 1 : starved)) % all.length;
  if (nextStart !== start) await deps.checkpoints.putStartShard(nextStart);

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

async function sweepShard(
  deps: SweepDeps,
  shard: string,
  deadline: number,
  itemBudget: number,
): Promise<ShardReport> {
  const saved = await deps.checkpoints.getCheckpoint(shard);
  // Resume a pass part-way through with its own cutoff; otherwise start a new pass.
  const resuming = saved?.cursor !== undefined && saved.cutoff !== undefined;
  const cutoff = resuming
    ? saved.cutoff!
    : new Date(deps.now().getTime() - deps.budget.minAgeMs).toISOString();
  let cursor = resuming ? saved.cursor : undefined;
  const report: ShardReport = {
    shard,
    hadTurn: false,
    completed: false,
    attempted: 0,
    outcomes: {},
  };
  const count = (o: ConfirmOutcome | 'error') => {
    report.outcomes[o] = (report.outcomes[o] ?? 0) + 1;
  };
  const save = (c: SweepCheckpoint) => deps.checkpoints.putCheckpoint(shard, c);

  let itemsLeft = itemBudget;
  const pastDeadline = () => deps.now().getTime() >= deadline;
  for (;;) {
    if (pastDeadline() || itemsLeft <= 0) {
      await save({
        cutoff,
        ...(cursor ? { cursor } : {}),
        ...(saved?.lastPassCompletedAt ? { lastPassCompletedAt: saved.lastPassCompletedAt } : {}),
        lastRunAt: deps.now().toISOString(),
      });
      return report;
    }
    report.hadTurn = true;
    const page = await deps.observations.listPending(
      shard,
      cutoff,
      Math.min(deps.budget.pageSize, itemsLeft),
      cursor,
    );
    itemsLeft -= page.entries.length;
    let stoppedEarly = false;
    let launched = 0; // entries are launched in page order, so the launched ones are a prefix
    await mapLimit(page.entries, deps.budget.perShardInFlight, async (entry) => {
      // The deadline is checked before every confirmation, not just between pages, so a slow page
      // cannot run the function past its time limit.
      if (pastDeadline()) {
        stoppedEarly = true;
        return;
      }
      launched++;
      report.attempted++;
      try {
        count(await deps.confirm(entry.key));
      } catch (err) {
        count('error');
        deps.log.error('sweep confirmation failed', {
          shard,
          pk: entry.key.pk,
          sk: entry.key.sk,
          error: (err as Error).message,
        });
      }
    });
    // A page cut short resumes just after the last entry this run actually tried. Entries it
    // never reached come first next time, and the ones it tried and could not confirm wait for
    // the next pass, so a page of slow, stuck entries cannot stall the shard forever.
    if (stoppedEarly) {
      if (launched > 0) cursor = deps.observations.resumeAfter(shard, page.entries[launched - 1]!);
      continue;
    }
    cursor = page.next;
    if (!cursor) {
      const at = deps.now().toISOString();
      await save({ lastPassCompletedAt: at, lastRunAt: at }); // reset: next pass starts over
      report.completed = true;
      return report;
    }
  }
}

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}
