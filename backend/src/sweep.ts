/**
 * The shard-walking core shared by Muster's sweeps (ADR-0011 decision 4; ADR-0017 section 12).
 *
 * A sweep walks the shards of a sparse index and works on each entry received before its pass's
 * cutoff. A pass over a shard uses one cutoff, fixed when the pass starts, so continuing arrivals
 * cannot make it endless. When a budget runs out part-way, the shard's cursor and cutoff are saved
 * and the next run resumes there. When a pass completes, the checkpoint resets, so the next pass
 * starts again from the oldest entry and anything that failed earlier is met again.
 *
 * Two options serve the to-do sweep only; with both off, a sweep behaves as the archiver's always
 * has:
 * - `runCutoff`: every pass the run starts uses this cutoff, taken once when the run starts,
 *   rather than one taken when each shard's turn begins.
 * - `retry`: a short per-shard list of entries whose work failed and is worth trying again. The
 *   shard tries them first, by key, on its next turn, so a failure is retried by the next run even
 *   part-way through a pass that spans several runs. No entry is worked on twice in one run.
 */
import { failureFields } from './error-log.js';
import type { Logger } from './logging.js';
import type {
  ItemKey,
  PendingEntry,
  PendingPage,
  SweepCheckpoint,
  SweepCheckpointStore,
} from './store/types.js';

export interface SweepBudget {
  /** Shards worked on at once. */
  shardsInParallel: number;
  /** Entries in flight per shard. */
  perShardInFlight: number;
  /**
   * Most entries one run will attempt, split evenly across the shards. Shard labels are a hash of
   * the entry's identity, so the backlog spreads evenly too, and an even split means no shard can
   * take another's share (no starvation).
   */
  maxItems: number;
  /** Wall-clock budget for starting work, kept well inside Lambda's 15-minute limit. */
  timeBudgetMs: number;
  /** Entries younger than this are left to the stream path. */
  minAgeMs: number;
  /** Index page size. */
  pageSize: number;
}

/** The index a sweep walks: entries of one shard received before a cutoff, oldest first. */
export interface ShardIndex {
  listPending(
    shard: string,
    cutoff: string,
    limit: number,
    startKey?: Record<string, unknown>,
  ): Promise<PendingPage>;
  /** The start key that resumes a shard's listing just after `entry`. */
  resumeAfter(shard: string, entry: PendingEntry): Record<string, unknown>;
}

export interface ShardSweepDeps<O extends string> {
  index: ShardIndex;
  checkpoints: SweepCheckpointStore;
  /** The work on one entry. A throw is counted as `error` and logged; the walk goes on. */
  work: (key: ItemKey) => Promise<O>;
  log: Logger;
  now: () => Date;
  budget: SweepBudget;
  shards: readonly string[];
  /** Log message for an entry whose work threw. */
  workFailedMessage: string;
  /** The cutoff for every pass this run starts. Absent: each shard takes its own at its turn. */
  runCutoff?: string;
  retry?: {
    /** Most keys kept per shard. */
    max: number;
    /** Whether an outcome is worth trying again on the next run. */
    again: (outcome: O) => boolean;
  };
}

export interface ShardReport<O extends string = string> {
  shard: string;
  /** False only when the run's time ran out before this shard could even query its index. */
  hadTurn: boolean;
  completed: boolean;
  /** True when the walk itself failed (an index query or a checkpoint read or write). */
  walkFailed: boolean;
  attempted: number;
  outcomes: Partial<Record<O | 'error', number>>;
}

const keyId = (k: ItemKey) => `${k.pk}\u0000${k.sk}`;

/**
 * Walk every shard once, within the budget, and move the rotation on. Returns each shard's report,
 * and the run's deadline for starting work, counted from after the rotation read.
 */
export async function sweepShards<O extends string>(
  deps: ShardSweepDeps<O>,
): Promise<{ reports: ShardReport<O>[]; deadline: number }> {
  const all = deps.shards;
  // Start where the last run said to: a shard that got no turn last time goes first, so even if
  // the work is slow enough to overrun its slices, no shard is skipped run after run.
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
    sweepShard(deps, shard, deadline, slice, perShard).catch((err: unknown): ShardReport<O> => {
      deps.log.error('sweep shard failed', { shard, ...failureFields(err) });
      // It failed, but it did get its turn; rotation must move past it, not stick on it.
      return {
        shard,
        hadTurn: true,
        completed: false,
        walkFailed: true,
        attempted: 0,
        outcomes: { error: 1 } as ShardReport<O>['outcomes'],
      };
    }),
  );

  // The next run starts at the first shard that got no turn at all (time ran out before it could
  // query). If every shard got a turn, even a failed one, it moves on by one, so the order keeps
  // rotating.
  const starved = reports.findIndex((r) => !r.hadTurn);
  const nextStart = (start + (starved === -1 ? 1 : starved)) % all.length;
  if (nextStart !== start) await deps.checkpoints.putStartShard(nextStart);
  return { reports, deadline };
}

async function sweepShard<O extends string>(
  deps: ShardSweepDeps<O>,
  shard: string,
  runDeadline: number,
  slice: number,
  itemBudget: number,
): Promise<ShardReport<O>> {
  const shardStart = deps.now().getTime();
  // Without a retry list, the walk has the shard's slice, as it always has.
  let deadline = Math.min(runDeadline, shardStart + slice);
  const saved = await deps.checkpoints.getCheckpoint(shard);
  // Resume a pass part-way through with its own cutoff; otherwise start a new pass.
  const resuming = saved?.cursor !== undefined && saved.cutoff !== undefined;
  const cutoff = resuming
    ? saved.cutoff!
    : (deps.runCutoff ?? new Date(deps.now().getTime() - deps.budget.minAgeMs).toISOString());
  let cursor = resuming ? saved.cursor : undefined;
  const report: ShardReport<O> = {
    shard,
    hadTurn: false,
    completed: false,
    walkFailed: false,
    attempted: 0,
    outcomes: {},
  };
  const count = (o: O | 'error') => {
    report.outcomes[o] = (report.outcomes[o] ?? 0) + 1;
  };

  // The retry list: the saved keys, tried first; failures worth another try join it, up to its
  // limit; keys this run never reached stay on it.
  const retry = deps.retry;
  const tried = new Set<string>();
  const nextRetry: ItemKey[] = [];
  const keep = (key: ItemKey) => {
    if (retry && nextRetry.length < retry.max && !nextRetry.some((k) => keyId(k) === keyId(key)))
      nextRetry.push(key);
  };
  const save = (c: SweepCheckpoint) =>
    deps.checkpoints.putCheckpoint(shard, {
      ...c,
      ...(retry && nextRetry.length > 0 ? { retry: nextRetry } : {}),
    });

  let itemsLeft = itemBudget;
  const pastDeadline = () => deps.now().getTime() >= deadline;
  // Work on one entry. Callers check the deadline first.
  const attempt = async (key: ItemKey): Promise<void> => {
    tried.add(keyId(key));
    report.attempted++;
    try {
      const outcome = await deps.work(key);
      count(outcome);
      if (retry?.again(outcome)) keep(key);
    } catch (err) {
      count('error');
      deps.log.error(deps.workFailedMessage, {
        shard,
        pk: key.pk,
        sk: key.sk,
        ...failureFields(err),
      });
    }
  };

  if (retry && saved?.retry?.length) {
    // Retries are bounded on their own, to half the shard's items and half its slice, and the walk
    // still gets at least half a slice after them: a slow, ever-failing retry cannot stop the
    // shard's index from being walked, run after run.
    const retryDeadline = Math.min(runDeadline, shardStart + Math.floor(slice / 2));
    const due = saved.retry.slice(0, Math.max(0, Math.ceil(itemsLeft / 2)));
    for (const key of saved.retry.slice(due.length)) keep(key); // over the retries' item share
    itemsLeft -= due.length;
    await mapLimit(due, deps.budget.perShardInFlight, async (key) => {
      // The retries' time came first: it waits for the next run.
      if (deps.now().getTime() >= retryDeadline) return keep(key);
      report.hadTurn = true;
      await attempt(key);
    });
    const walkStart = deps.now().getTime();
    deadline = Math.min(
      runDeadline,
      Math.max(shardStart + slice, walkStart + Math.floor(slice / 2)),
    );
  }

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
    const page = await deps.index.listPending(
      shard,
      cutoff,
      Math.min(deps.budget.pageSize, itemsLeft),
      cursor,
    );
    itemsLeft -= page.entries.length;
    let stoppedEarly = false;
    let launched = 0; // entries are launched in page order, so the launched ones are a prefix
    await mapLimit(page.entries, deps.budget.perShardInFlight, async (entry) => {
      // The deadline is checked before every entry, not just between pages, so a slow page
      // cannot run the function past its time limit.
      if (pastDeadline()) {
        stoppedEarly = true;
        return;
      }
      launched++;
      // Already tried this run, from the retry list: met again, not worked on twice.
      if (tried.has(keyId(entry.key))) return;
      await attempt(entry.key);
    });
    // A page cut short resumes just after the last entry this run actually tried. Entries it
    // never reached come first next time, and the ones it tried and could not finish wait for
    // the retry list or the next pass, so a page of slow, stuck entries cannot stall the shard.
    if (stoppedEarly) {
      if (launched > 0) cursor = deps.index.resumeAfter(shard, page.entries[launched - 1]!);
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
