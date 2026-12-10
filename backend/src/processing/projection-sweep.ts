/**
 * The projection sweep (ADR-0017 section 12): recomputes any asset whose record was not recomputed
 * after a decision. The stream consumer projects each asset right after its decision; this sweep
 * finishes what it left once its retries have run out, so an asset does not stay out of date
 * until its next report.
 *
 * - It walks the `Q` shards of `byProjectPending`, entries whose `projectPendingAt` (when the
 *   asset became out of date, set with `if_not_exists`) is before the cutoff: 15 minutes before
 *   the run started. Only a merge that commits for the exact generations it read removes them.
 * - Each asset's head is read strongly first: with no head, or no `projectPendingAt`, there is
 *   nothing to do (the index was behind a merge, or a restore copied a retry key into a fresh
 *   generation that never had the asset).
 * - Otherwise `project()`, exactly as the stream consumer calls it after a decision, with the
 *   run's hard stop as its deadline. Overlapping projections converge: every step is a
 *   compare-and-swap on the head.
 * - Paused with the pipeline, like the to-do sweep and the re-merge pass.
 */
import { failureFields } from '../error-log.js';
import { isUlid } from '../ids.js';
import { keyRef } from '../keys.js';
import type { Logger } from '../logging.js';
import type { ItemKey, SweepCheckpointStore } from '../store/types.js';
import type { ShardReport } from '../sweep.js';
import type { HardStop } from './hard-stop.js';
import { assetIdOfHeadKey, assetLogFields, PROJECT_PENDING_SHARDS } from './keys.js';
import { count, ProcessingMetric, type ProcessingMetricsWriter } from './metrics.js';
import type { ProcessingStore } from './ports.js';
import type { ProjectPendingIndex } from './project-pending-index.js';
import { ChangeLogCollision } from './change-log.js';
import { MissingMarkerError, project } from './project.js';
import { ageSince, runProcessingSweep, type ProcessingSweepBudget } from './sweep-run.js';
import { ValidationFailure } from './validate.js';

/** The projection sweep's checkpoints in the control table (ADR-0017 section 12). */
export const PROJECTION_SWEEP_PARTITION = 'SWEEP#process-project';

// Four projections at once, as the re-merge pass: every merge condition-checks the schema and
// registry pointers, and DynamoDB cancels concurrent transactions that include the same item.
export const DEFAULT_PROJECTION_SWEEP_BUDGET: ProcessingSweepBudget = {
  shardsInParallel: 2,
  perShardInFlight: 2,
  maxItems: 1000,
  timeBudgetMs: 7 * 60_000,
  hardStopMs: 10 * 60_000,
  minAgeMs: 15 * 60_000,
  pageSize: 50,
  retryListMax: 25,
};

export interface ProjectionSweepDeps {
  /** `byProjectPending`, read through the bookkeeping client (no hard stop). */
  index: ProjectPendingIndex;
  /** `SWEEP#process-project`, through the bookkeeping client. */
  checkpoints: SweepCheckpointStore;
  /** The work: fold and merge. Its clients refuse requests after `hardStop.at`. */
  store: ProcessingStore;
  hardStop: HardStop;
  metrics: ProcessingMetricsWriter;
  log: Logger;
  now: () => Date;
  budget: ProcessingSweepBudget;
  shards?: readonly string[];
  sleep?: (ms: number) => Promise<void>;
}

/**
 * - `done`: merged, blocked, already current or merged by a newer engine, or nothing to do.
 * - `retry`: a failure worth trying again (lost races, the deadline, AWS): on the retry list.
 * - `stopped`: needs a person (a missing pending marker, a validation failure): counted by its
 *   own metric, met again on the next pass.
 * - `malformed`: an entry whose key is not an asset head's.
 */
export type ProjectionOutcome = 'done' | 'retry' | 'stopped' | 'malformed';

export interface ProjectionSweepReport {
  completed: boolean;
  shardsCompleted: number;
  attempted: number;
  outcomes: Partial<Record<ProjectionOutcome | 'error', number>>;
  walkFailures: number;
  /** Absent when the oldest-asset read failed. */
  oldestProjectPendingAgeSeconds?: number;
  shards: ShardReport<ProjectionOutcome>[];
}

export async function runProjectionSweep(
  deps: ProjectionSweepDeps,
): Promise<ProjectionSweepReport> {
  const shards = deps.shards ?? PROJECT_PENDING_SHARDS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { ageSeconds, ...report } = await runProcessingSweep<ProjectionOutcome>(
    { ...deps, shards },
    {
      label: 'projection sweep',
      workFailedMessage: 'projection sweep work failed',
      ageFailedMessage: 'reading the oldest out-of-date asset failed',
      makeWork:
        ({ tally, log, deadline }) =>
        async (key: ItemKey): Promise<ProjectionOutcome> => {
          const assetId = assetIdOfHeadKey(key.pk, key.sk);
          if (!assetId) {
            count(tally, ProcessingMetric.corruption);
            // Damaged: its text could be anything, so it is named only by reference.
            log.error('an entry in a projection shard is not an asset head; skipped', {
              key: keyRef(key),
            });
            return 'malformed';
          }
          const alog = log.child(assetLogFields(assetId, key));
          try {
            const pending = await deps.store.projectionPending(assetId);
            if (pending !== 'pending') {
              alog.info('asset projected', { outcome: 'done', result: pending });
              return 'done';
            }
            const result = await project(
              {
                store: deps.store,
                log: alog,
                metrics: tally,
                now: deps.now,
                deadline,
                // Full jitter: a lost race waits a random time, up to 50 ms doubling to 2 s.
                backoff: (attempt) =>
                  sleep(Math.floor(Math.random() * Math.min(2000, 50 * 2 ** attempt))),
              },
              assetId,
            );
            alog.info('asset projected', { outcome: 'done', result });
            return 'done';
          } catch (err) {
            if (
              err instanceof ValidationFailure ||
              err instanceof MissingMarkerError ||
              err instanceof ChangeLogCollision
            ) {
              // fold counted the missing marker and merge the collision; a validation failure is
              // counted here.
              if (err instanceof ValidationFailure)
                count(tally, ProcessingMetric.validationFailures);
              // These three carry fixed text and asset ids only, so their text is logged when the
              // asset id is well formed; for a damaged one, only which of the three it was.
              alog.error('projection stopped for an operator', {
                outcome: 'stopped',
                ...(isUlid(assetId)
                  ? { error: err.message }
                  : {
                      reason:
                        err instanceof ValidationFailure
                          ? 'validation-failure'
                          : err instanceof MissingMarkerError
                            ? 'missing-marker'
                            : 'change-log-collision',
                    }),
              });
              return 'stopped';
            }
            count(tally, ProcessingMetric.failures);
            alog.error('projection failed; will retry', {
              outcome: 'retry',
              ...failureFields(err),
            });
            return 'retry';
          }
        },
      retry: (o) => o === 'retry',
      // The oldest out-of-date asset in every shard, stuck ones and ones newer than the cutoff
      // included. `projectPendingAt` is when it became out of date, so no item read is needed.
      ageSeconds: async () => {
        let oldest: string | undefined;
        for (const shard of shards) {
          const o = await deps.index.oldestPending(shard);
          if (o && (!oldest || o < oldest)) oldest = o;
        }
        return ageSince(oldest, deps.now().getTime());
      },
      heartbeat: ProcessingMetric.projectionSweepRuns,
      ageMetric: ProcessingMetric.oldestProjectPendingAgeSeconds,
      ageField: 'oldestProjectPendingAgeSeconds',
    },
  );
  return {
    ...report,
    ...(ageSeconds !== undefined ? { oldestProjectPendingAgeSeconds: ageSeconds } : {}),
  };
}
