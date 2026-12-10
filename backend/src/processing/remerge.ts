/**
 * The re-merge pass (ADR-0017 section 7): merges every asset whose current record was computed
 * under rules that are no longer active, whether or not it still reports. Rules are the schema
 * revision, the source registry version and the merge engine version, together the target key.
 *
 * Each run pages the `byHead` index, shard by shard, and projects (folds, then merges) each asset
 * whose head is not merged, or blocked, under the active target. Progress is checkpointed per
 * shard, so a run that runs out of time resumes where it stopped, and the checkpoint names the
 * target it was computed for: a target change discards it and the next run starts over. An asset
 * that fails is left for the next pass, which enumerates everything again.
 *
 * Completion is best-effort, and labeled so: the index is eventually consistent. A full pass that
 * merged nothing and failed nothing is clean ("complete, as indexed"); the backlog age is the time
 * since the last clean pass, and alarms past 24 hours.
 */
import { mapLimit } from '../sweep.js';
import { failureFields } from '../error-log.js';
import type { Logger } from '../logging.js';
import { HEAD_SHARDS } from './keys.js';
import { newerEngine, targetKeyOf } from './merge.js';
import {
  count,
  ProcessingMetric,
  type ProcessingMetrics,
  type ProcessingMetricsWriter,
} from './metrics.js';
import type { ProcessingStore } from './ports.js';
import { project, ProjectionDeadline, ProjectionError } from './project.js';
import { ValidationFailure } from './validate.js';

/** One `byHead` index entry: the target its record was merged, or blocked, under. */
export interface HeadEntry {
  assetId: string;
  mergedTarget?: string;
  blockedTarget?: string;
}

/** Where a shard's paging resumes: the index's own last-evaluated key. */
export type HeadCursor = Record<'pk' | 'sk' | 'headShard' | 'assetId', string>;

export interface RemergeCheckpoint {
  /** The target key the pass in progress enumerates for. */
  target: string;
  /** Shards this pass has finished; the others resume at their cursor, or from the start. */
  done: string[];
  cursors: Record<string, HeadCursor>;
  /** Assets this pass merged (or blocked), and failed: either makes the pass not clean. */
  changed: number;
  failed: number;
  /**
   * Heads a newer merge engine published, left alone. Also not clean: after a rollback of that
   * engine they need a repair rebuild, and the backlog alarm says so.
   */
  newer: number;
  passStartedAt: string;
  /** When a full pass last found every asset current, or blocked, under its target. */
  lastCleanAt: string;
}

export interface RemergeStore {
  listHeads(
    shard: string,
    limit: number,
    cursor?: HeadCursor,
  ): Promise<{ entries: HeadEntry[]; next?: HeadCursor }>;
  /** The cursor that resumes just after `entry`. */
  resumeAfter(shard: string, entry: HeadEntry): HeadCursor;
  /** The checkpoint; 'malformed' when one is stored but does not parse. */
  getCheckpoint(): Promise<RemergeCheckpoint | 'malformed' | undefined>;
  putCheckpoint(checkpoint: RemergeCheckpoint): Promise<void>;
}

export interface RemergeBudget {
  /** Shards paged at once. */
  shardsInParallel: number;
  /** Projections in flight per shard. */
  perShardInFlight: number;
  /** No projection starts after this long. */
  timeBudgetMs: number;
  /**
   * A projection still folding at this point stops between chunks and is left for the next run,
   * so the run saves its checkpoint well inside Lambda's 15-minute limit.
   */
  hardStopMs: number;
  /** Index page size. */
  pageSize: number;
}

// Four merges at once. Every merge's transaction checks the schema and registry pointers, and
// DynamoDB cancels concurrent transactions that include the same item: at 16 at once, a dev
// catch-up of 2,600 assets met about 3,000 conflicts, and a few assets lost all their retries.
export const DEFAULT_REMERGE_BUDGET: RemergeBudget = {
  shardsInParallel: 2,
  perShardInFlight: 2,
  timeBudgetMs: 10 * 60_000,
  hardStopMs: 13 * 60_000,
  pageSize: 100,
};

export interface RemergeDeps {
  store: RemergeStore;
  processing: ProcessingStore;
  metrics: ProcessingMetricsWriter;
  log: Logger;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  budget: RemergeBudget;
}

export interface RemergeReport {
  target: string;
  /** Full passes this run finished. */
  passes: number;
  /** A full pass this run found every asset current: complete, as indexed. */
  clean: boolean;
  /** Shards the pass in progress has finished, of 16. */
  shardsDone: number;
  scanned: number;
  merged: number;
  blocked: number;
  failed: number;
  /** Heads a newer merge engine published, left alone (see the checkpoint's `newer`). */
  newerEngine: number;
  backlogAgeSeconds: number;
}

/** Whether an entry needs merging under `target`. Blocked under it: a person must act first. */
export function needsRemerge(entry: HeadEntry, target: string): boolean {
  // Merged by a newer engine: this is old code still running during a deploy. Never downgrade.
  if (newerEngine(entry.blockedTarget ?? entry.mergedTarget)) return false;
  if (entry.blockedTarget !== undefined) return entry.blockedTarget !== target;
  return entry.mergedTarget !== target;
}

const newPass = (target: string, at: string, lastCleanAt: string): RemergeCheckpoint => ({
  target,
  done: [],
  cursors: {},
  changed: 0,
  failed: 0,
  newer: 0,
  passStartedAt: at,
  lastCleanAt,
});

export async function runRemerge(deps: RemergeDeps): Promise<RemergeReport> {
  const started = deps.now();
  const pointers = await deps.processing.getPointers();
  if (!pointers) throw new ProjectionError('schema or registry pointer is missing');
  const target = targetKeyOf(pointers.schemaRevision, pointers.registryVersion);
  const stored = await deps.store.getCheckpoint();
  const tally: ProcessingMetrics = {};
  // Only this pass writes its checkpoint, so one that does not parse, or that claims a time to
  // come, is corruption. Start over, and count the backlog from the epoch so its alarm fires
  // until a clean pass.
  const corrupt =
    stored === 'malformed' || (stored !== undefined && !inThePast(stored, started.getTime()));
  if (corrupt) {
    count(tally, ProcessingMetric.corruption);
    deps.log.error('re-merge checkpoint is malformed; starting a new pass');
  }
  const saved = corrupt ? undefined : (stored as RemergeCheckpoint | undefined);
  const lastCleanAt = corrupt
    ? new Date(0).toISOString()
    : (saved?.lastCleanAt ?? started.toISOString());
  const run: Run = {
    deps,
    target,
    // A target change discards the pass in progress: its done shards were current under old rules.
    cp: saved?.target === target ? saved : newPass(target, started.toISOString(), lastCleanAt),
    tally,
    totals: { scanned: 0, merged: 0, blocked: 0, failed: 0, newerEngine: 0 },
    softStop: started.getTime() + deps.budget.timeBudgetMs,
    hardStop: started.getTime() + deps.budget.hardStopMs,
    saving: Promise.resolve(),
  };
  let passes = 0;
  let clean = false;

  for (;;) {
    const todo = HEAD_SHARDS.filter((s) => !run.cp.done.includes(s));
    await mapLimit(todo, deps.budget.shardsInParallel, (shard) => remergeShard(run, shard));
    if (run.cp.done.length < HEAD_SHARDS.length) break; // out of time: the next run resumes
    passes++;
    clean = run.cp.changed === 0 && run.cp.failed === 0 && run.cp.newer === 0;
    const at = deps.now().toISOString();
    const confirm = run.cp.changed > 0 && run.cp.failed === 0 && run.cp.newer === 0;
    run.cp = newPass(target, at, clean ? at : run.cp.lastCleanAt);
    // A pass that merged everything it found and failed nothing gets one more pass, to confirm it
    // left nothing behind; one that failed waits for the next run.
    if (!confirm || passes > 1 || deps.now().getTime() >= run.softStop) break;
  }

  await run.saving;
  await deps.store.putCheckpoint(run.cp);
  const backlogAgeSeconds = Math.max(
    0,
    Math.floor((deps.now().getTime() - Date.parse(run.cp.lastCleanAt)) / 1000),
  );
  const report: RemergeReport = {
    target,
    passes,
    clean,
    shardsDone: run.cp.done.length,
    ...run.totals,
    backlogAgeSeconds,
  };
  deps.log.info('re-merge run finished', { ...report });
  if (report.newerEngine > 0)
    deps.log.warn(
      'records merged by a newer merge engine than this code were left alone; if that engine was rolled back, run a repair rebuild',
      { newerEngine: report.newerEngine },
    );
  count(run.tally, ProcessingMetric.remergeRuns);
  run.tally[ProcessingMetric.remergeBacklogAgeSeconds] = backlogAgeSeconds;
  deps.metrics(run.tally);
  return report;
}

interface Run {
  deps: RemergeDeps;
  target: string;
  /** The pass in progress; shards update it as they go. */
  cp: RemergeCheckpoint;
  tally: ProcessingMetrics;
  totals: { scanned: number; merged: number; blocked: number; failed: number; newerEngine: number };
  softStop: number;
  hardStop: number;
  /** Checkpoint writes, one at a time, in order. */
  saving: Promise<void>;
}

/**
 * Save the pass's progress so far. A run that dies (a Lambda timeout, say) then loses at most the
 * page each shard was working on. A failed save is logged; the run's last save must succeed.
 */
function save(run: Run): void {
  const snapshot = structuredClone(run.cp);
  run.saving = run.saving.then(() =>
    run.deps.store.putCheckpoint(snapshot).catch((err: unknown) => {
      run.deps.log.warn('re-merge checkpoint save failed', failureFields(err));
    }),
  );
}

type Outcome = 'done' | 'unreached';

async function remergeShard(run: Run, shard: string): Promise<void> {
  const { deps, cp } = run;
  const log = deps.log.child({ shard });
  const pastSoftStop = () => deps.now().getTime() >= run.softStop;
  let cursor = cp.cursors[shard];
  try {
    for (;;) {
      if (pastSoftStop()) return; // its cursor, if any, is already in the checkpoint
      const page = await deps.store.listHeads(shard, deps.budget.pageSize, cursor);
      const outcomes = await mapLimit(
        page.entries,
        deps.budget.perShardInFlight,
        async (entry): Promise<Outcome> => {
          // Checked before every asset, not just between pages, so a slow page cannot overrun.
          if (pastSoftStop()) return 'unreached';
          run.totals.scanned++;
          if (newerEngine(entry.blockedTarget ?? entry.mergedTarget)) {
            run.totals.newerEngine++;
            cp.newer++;
            return 'done';
          }
          if (!needsRemerge(entry, run.target)) return 'done';
          try {
            const outcome = await project(
              {
                store: deps.processing,
                log,
                metrics: run.tally,
                now: deps.now,
                deadline: { at: run.hardStop, now: () => deps.now().getTime() },
                keepNewerEngine: true,
                // Full jitter: a lost race waits a random time, up to 50 ms doubling to 2 s.
                backoff: (attempt) =>
                  deps.sleep(Math.floor(Math.random() * Math.min(2000, 50 * 2 ** attempt))),
              },
              entry.assetId,
            );
            if (outcome === 'merged') run.totals.merged++;
            else if (outcome === 'blocked') run.totals.blocked++;
            if (outcome === 'merged' || outcome === 'blocked') cp.changed++;
            // The index was behind: the live head names a newer engine. Counted as above.
            if (outcome === 'newer') {
              run.totals.newerEngine++;
              cp.newer++;
            }
          } catch (err) {
            if (err instanceof ProjectionDeadline) return 'unreached';
            run.totals.failed++;
            cp.failed++;
            if (err instanceof ValidationFailure)
              count(run.tally, ProcessingMetric.validationFailures);
            // A validation failure's text is fixed; anything else is logged by category.
            log.error('re-merge of an asset failed; left for the next pass', {
              assetId: entry.assetId,
              ...(err instanceof ValidationFailure
                ? { error: err.message, errorCategory: 'validation' }
                : failureFields(err)),
            });
          }
          return 'done';
        },
      );
      // A page cut short resumes just after the last asset before the first one this run did not
      // finish: assets it never reached, or stopped folding, come first next time. Any done after
      // that point are merged already, and are no-ops then.
      const first = outcomes.indexOf('unreached');
      if (first !== -1) {
        if (first > 0) cursor = deps.store.resumeAfter(shard, page.entries[first - 1]!);
        if (cursor) cp.cursors[shard] = cursor;
        save(run);
        return;
      }
      cursor = page.next;
      if (!cursor) {
        delete cp.cursors[shard];
        cp.done.push(shard);
        // A finished pass is never stored: the run replaces it with the next pass at once.
        if (cp.done.length < HEAD_SHARDS.length) save(run);
        return;
      }
      cp.cursors[shard] = cursor;
      save(run);
    }
  } catch (err) {
    // The shard's paging failed: count it, keep its cursor, and try again next run.
    run.totals.failed++;
    cp.failed++;
    log.error('re-merge shard failed', failureFields(err));
  }
}

/** Its times are not in the future (a minute's allowance for clocks). */
const inThePast = (c: RemergeCheckpoint, now: number) =>
  Date.parse(c.passStartedAt) <= now + 60_000 && Date.parse(c.lastCleanAt) <= now + 60_000;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** A cursor for `shard`, as the index would hand it back, or undefined. */
export function parseCursor(shard: string, v: unknown): HeadCursor | undefined {
  if (!isObject(v)) return undefined;
  const keys = Object.keys(v).sort();
  if (keys.join() !== 'assetId,headShard,pk,sk') return undefined;
  if (!Object.values(v).every((x) => typeof x === 'string')) return undefined;
  const c = v as HeadCursor;
  if (c.headShard !== shard || c.sk !== 'HEAD' || c.pk !== `ASSET#${c.assetId}`) return undefined;
  return c;
}

/** The stored checkpoint, checked; anything malformed reads as no checkpoint. */
export function parseCheckpoint(v: unknown): RemergeCheckpoint | undefined {
  if (!isObject(v)) return undefined;
  const { target, done, cursors, changed, failed, passStartedAt, lastCleanAt } = v;
  const newer = v.newer ?? 0; // absent in checkpoints from before it was counted
  if (typeof target !== 'string' || !isCount(changed) || !isCount(failed) || !isCount(newer))
    return undefined;
  if (!isTime(passStartedAt) || !isTime(lastCleanAt)) return undefined;
  if (!Array.isArray(done) || !done.every((s) => HEAD_SHARDS.includes(s as string)))
    return undefined;
  if (new Set(done).size !== done.length || !isObject(cursors)) return undefined;
  // A finished pass is never stored: the next pass replaces it at once.
  if (done.length === HEAD_SHARDS.length) return undefined;
  const parsed: Record<string, HeadCursor> = {};
  for (const [shard, c] of Object.entries(cursors)) {
    const cursor = HEAD_SHARDS.includes(shard) ? parseCursor(shard, c) : undefined;
    if (!cursor) return undefined;
    parsed[shard] = cursor;
  }
  return {
    target,
    done: done as string[],
    cursors: parsed,
    changed,
    failed,
    newer,
    passStartedAt,
    lastCleanAt,
  };
}
