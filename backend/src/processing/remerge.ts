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
import { mapLimit } from '../archive/sweep.js';
import type { Logger } from '../logging.js';
import { HEAD_SHARDS } from './keys.js';
import { targetKeyOf } from './merge.js';
import {
  count,
  ProcessingMetric,
  type ProcessingMetrics,
  type ProcessingMetricsWriter,
} from './metrics.js';
import type { ProcessingStore } from './ports.js';
import { project, ProjectionError } from './project.js';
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
  getCheckpoint(): Promise<RemergeCheckpoint | undefined>;
  putCheckpoint(checkpoint: RemergeCheckpoint): Promise<void>;
}

export interface RemergeBudget {
  /** Shards paged at once. */
  shardsInParallel: number;
  /** Projections in flight per shard. */
  perShardInFlight: number;
  /** Wall-clock budget for projecting, kept well inside Lambda's 15-minute limit. */
  timeBudgetMs: number;
  /** Index page size. */
  pageSize: number;
}

export const DEFAULT_REMERGE_BUDGET: RemergeBudget = {
  shardsInParallel: 4,
  perShardInFlight: 4,
  timeBudgetMs: 10 * 60_000,
  pageSize: 100,
};

export interface RemergeDeps {
  store: RemergeStore;
  processing: ProcessingStore;
  metrics: ProcessingMetricsWriter;
  log: Logger;
  now: () => Date;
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
  backlogAgeSeconds: number;
}

/** Whether an entry needs merging under `target`. Blocked under it: a person must act first. */
export function needsRemerge(entry: HeadEntry, target: string): boolean {
  if (entry.blockedTarget !== undefined) return entry.blockedTarget !== target;
  return entry.mergedTarget !== target;
}

const newPass = (target: string, at: string, lastCleanAt: string): RemergeCheckpoint => ({
  target,
  done: [],
  cursors: {},
  changed: 0,
  failed: 0,
  passStartedAt: at,
  lastCleanAt,
});

export async function runRemerge(deps: RemergeDeps): Promise<RemergeReport> {
  const started = deps.now();
  const pointers = await deps.processing.getPointers();
  if (!pointers) throw new ProjectionError('schema or registry pointer is missing');
  const target = targetKeyOf(pointers.schemaRevision, pointers.registryVersion);
  const saved = await deps.store.getCheckpoint();
  // A target change discards the pass in progress: its done shards were current under old rules.
  let cp =
    saved?.target === target
      ? saved
      : newPass(target, started.toISOString(), saved?.lastCleanAt ?? started.toISOString());
  const deadline = started.getTime() + deps.budget.timeBudgetMs;
  const tally: ProcessingMetrics = {};
  const run = { scanned: 0, merged: 0, blocked: 0, failed: 0 };
  let passes = 0;
  let clean = false;

  for (;;) {
    const todo = HEAD_SHARDS.filter((s) => !cp.done.includes(s));
    const reports = await mapLimit(todo, deps.budget.shardsInParallel, (shard) =>
      remergeShard(deps, tally, target, shard, cp.cursors[shard], deadline),
    );
    for (const r of reports) {
      run.scanned += r.scanned;
      run.merged += r.merged;
      run.blocked += r.blocked;
      run.failed += r.failed;
      cp.changed += r.merged + r.blocked;
      cp.failed += r.failed;
      delete cp.cursors[r.shard];
      if (r.completed) cp.done.push(r.shard);
      else if (r.cursor) cp.cursors[r.shard] = r.cursor;
    }
    if (cp.done.length < HEAD_SHARDS.length) break; // out of time: the next run resumes
    passes++;
    clean = cp.changed === 0 && cp.failed === 0;
    const at = deps.now().toISOString();
    const confirm = !clean && cp.failed === 0;
    cp = newPass(target, at, clean ? at : cp.lastCleanAt);
    // A pass that merged everything it found and failed nothing gets one more pass, to confirm it
    // left nothing behind; one that failed waits for the next run.
    if (!confirm || passes > 1 || deps.now().getTime() >= deadline) break;
  }

  await deps.store.putCheckpoint(cp);
  const backlogAgeSeconds = Math.max(
    0,
    Math.floor((deps.now().getTime() - Date.parse(cp.lastCleanAt)) / 1000),
  );
  const report: RemergeReport = {
    target,
    passes,
    clean,
    shardsDone: cp.done.length,
    ...run,
    backlogAgeSeconds,
  };
  deps.log.info('re-merge run finished', { ...report });
  count(tally, ProcessingMetric.remergeRuns);
  tally[ProcessingMetric.remergeBacklogAgeSeconds] = backlogAgeSeconds;
  deps.metrics(tally);
  return report;
}

interface ShardReport {
  shard: string;
  completed: boolean;
  cursor?: HeadCursor;
  scanned: number;
  merged: number;
  blocked: number;
  failed: number;
}

async function remergeShard(
  deps: RemergeDeps,
  tally: ProcessingMetrics,
  target: string,
  shard: string,
  start: HeadCursor | undefined,
  deadline: number,
): Promise<ShardReport> {
  const report: ShardReport = {
    shard,
    completed: false,
    scanned: 0,
    merged: 0,
    blocked: 0,
    failed: 0,
  };
  const log = deps.log.child({ shard });
  const pastDeadline = () => deps.now().getTime() >= deadline;
  let cursor = start;
  try {
    for (;;) {
      if (pastDeadline()) return { ...report, ...(cursor ? { cursor } : {}) };
      const page = await deps.store.listHeads(shard, deps.budget.pageSize, cursor);
      let stoppedEarly = false;
      let launched = 0; // entries are launched in page order, so the launched ones are a prefix
      await mapLimit(page.entries, deps.budget.perShardInFlight, async (entry) => {
        // Checked before every asset, not just between pages, so a slow page cannot overrun.
        if (pastDeadline()) {
          stoppedEarly = true;
          return;
        }
        launched++;
        report.scanned++;
        if (!needsRemerge(entry, target)) return;
        try {
          const outcome = await project(
            { store: deps.processing, log, metrics: tally },
            entry.assetId,
          );
          if (outcome === 'merged') report.merged++;
          else if (outcome === 'blocked') report.blocked++;
        } catch (err) {
          report.failed++;
          if (err instanceof ValidationFailure) count(tally, ProcessingMetric.validationFailures);
          log.error('re-merge of an asset failed; left for the next pass', {
            assetId: entry.assetId,
            error: (err as Error).message,
            errorName: (err as Error).name,
          });
        }
      });
      // A page cut short resumes just after the last asset this run tried; the ones it never
      // reached come first next time.
      if (stoppedEarly) {
        if (launched > 0) cursor = deps.store.resumeAfter(shard, page.entries[launched - 1]!);
        continue;
      }
      cursor = page.next;
      if (!cursor) return { ...report, completed: true };
    }
  } catch (err) {
    // The shard's paging failed: count it as a failure, keep its cursor, and try again next run.
    log.error('re-merge shard failed', { error: (err as Error).message });
    return { ...report, failed: report.failed + 1, ...(cursor ? { cursor } : {}) };
  }
}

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
  if (typeof target !== 'string' || !isCount(changed) || !isCount(failed)) return undefined;
  if (!isTime(passStartedAt) || !isTime(lastCleanAt)) return undefined;
  if (!Array.isArray(done) || !done.every((s) => HEAD_SHARDS.includes(s as string)))
    return undefined;
  if (new Set(done).size !== done.length || !isObject(cursors)) return undefined;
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
    passStartedAt,
    lastCleanAt,
  };
}
