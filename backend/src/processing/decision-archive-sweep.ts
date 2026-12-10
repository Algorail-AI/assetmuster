/**
 * The decision-archive sweep (ADR-0017 sections 10 and 12): copies to S3 any decision that was
 * committed but never copied, and marks it archived, so its evidence is in S3 and it can expire.
 * The stream consumer archives each decision inline, right after its commit; this sweep finishes
 * what it left, once its retries have run out.
 *
 * - It walks the `D` shards of `byArchivePending`. That index's sort key is `receivedAt`, the
 *   occurrence's arrival, which a decision carries, so the cutoff (5 minutes before the run
 *   started) is measured against arrival. During a stream backlog it may therefore reach a
 *   decision the stream consumer is archiving that moment; that race is safe, because the S3 copy
 *   is write-once (the loser compares canonical bytes) and the housekeeping update requires
 *   `archivedAt` to be absent (the loser rereads and finds it done).
 * - Each decision is archived by `archiveDecision`, the stream's own code, so the bytes in S3 are
 *   exactly what the stream would have written. It is validated structurally first. Its evidence
 *   digest is not checked: that needs reads of the observation, which this role deliberately
 *   lacks (section 11). It copies the committed item as committed (section 10); a decision whose
 *   evidence no longer matches is reported by rebuild.
 * - The backlog's age is measured from each decision's commit, not its arrival (see `ageSeconds`).
 * - It keeps running while processing is paused, so rebuild and restore can wait for it to drain
 *   the `D` shards (section 13), except during an evidence restore, when the deployment stops it.
 */
import { failureFields } from '../error-log.js';
import { keyRef } from '../keys.js';
import type { Logger } from '../logging.js';
import type { ItemKey, PendingPage, SweepCheckpointStore } from '../store/types.js';
import type { ShardIndex, ShardReport } from '../sweep.js';
import { archiveDecision } from './decide.js';
import type { HardStop } from './hard-stop.js';
import {
  DECISION_ARCHIVE_SHARDS,
  decisionOccurrenceOfKey,
  occurrenceIdentity,
  occurrenceLogFields,
  shardOf,
  type OccurrenceId,
} from './keys.js';
import { count, ProcessingMetric, type ProcessingMetricsWriter } from './metrics.js';
import type { DecisionArchiveItem, ProcessingStore } from './ports.js';
import { runProcessingSweep, type ProcessingSweepBudget } from './sweep-run.js';
import { validateDecision, ValidationFailure } from './validate.js';

/** The decision-archive sweep's checkpoints in the control table (ADR-0017 section 12). */
export const DECISION_ARCHIVE_PARTITION = 'SWEEP#process-archive';

export interface DecisionArchiveBudget extends ProcessingSweepBudget {
  /** From the run's start: the age read stops here, and counts as failed. */
  ageStopMs: number;
  /** Most entries the age read examines per shard; more makes it incomplete. */
  ageReadMax: number;
}

/** A run normally takes a second or two: an entry is about three small requests. */
export const DEFAULT_DECISION_ARCHIVE_BUDGET: DecisionArchiveBudget = {
  shardsInParallel: 4,
  perShardInFlight: 4,
  maxItems: 2000,
  timeBudgetMs: 2 * 60_000,
  hardStopMs: 3 * 60_000,
  ageStopMs: 4 * 60_000,
  minAgeMs: 5 * 60_000,
  pageSize: 100,
  retryListMax: 25,
  ageReadMax: 100,
};

/** Only these store calls: the role allows the decision item, the S3 copy and the housekeeping. */
export type DecisionArchiveStore = Pick<
  ProcessingStore,
  | 'getDecisionForArchive'
  | 'putDecisionObject'
  | 'readDecisionObject'
  | 'markDecisionArchived'
  | 'decisionArchived'
>;

export interface DecisionArchiveDeps {
  /** `byArchivePending`, read through the bookkeeping client (no hard stop). */
  index: ShardIndex;
  /** `SWEEP#process-archive`, through the bookkeeping client. */
  checkpoints: SweepCheckpointStore;
  /** The work. Its clients refuse requests after `hardStop.at`. */
  store: DecisionArchiveStore;
  /** The age read's decision items, through the bookkeeping client. */
  ageStore: Pick<ProcessingStore, 'getDecisionForArchive'>;
  hardStop: HardStop;
  metrics: ProcessingMetricsWriter;
  log: Logger;
  now: () => Date;
  budget: DecisionArchiveBudget;
  shards?: readonly string[];
  sleep?: (ms: number) => Promise<void>;
}

/**
 * - `done`: copied and marked now, or found already archived or gone (the index was behind).
 * - `retry`: a failure worth trying again (S3 or DynamoDB): on the retry list.
 * - `stopped`: needs a person (a copy that differs, an invalid decision, or one filed under the
 *   wrong shard): counted by its own metric, met again on the next pass.
 * - `malformed`: an entry in a decision shard whose key is not a decision's.
 */
export type DecisionArchiveOutcome = 'done' | 'retry' | 'stopped' | 'malformed';

export interface DecisionArchiveReport {
  completed: boolean;
  shardsCompleted: number;
  attempted: number;
  outcomes: Partial<Record<DecisionArchiveOutcome | 'error', number>>;
  walkFailures: number;
  /** Absent when the age read failed or was incomplete. */
  oldestUnarchivedDecisionAgeSeconds?: number;
  shards: ShardReport<DecisionArchiveOutcome>[];
}

/** Below every ISO time to come: lists a shard's entries whatever their arrival. */
const NO_CUTOFF = '￿';

export async function runDecisionArchiveSweep(
  deps: DecisionArchiveDeps,
): Promise<DecisionArchiveReport> {
  const shards = deps.shards ?? DECISION_ARCHIVE_SHARDS;
  const started = deps.now().getTime();
  const { ageSeconds, ...report } = await runProcessingSweep<DecisionArchiveOutcome>(
    { ...deps, shards },
    {
      label: 'decision-archive sweep',
      workFailedMessage: 'decision-archive sweep work failed',
      ageFailedMessage: 'reading the oldest unarchived decision failed',
      makeWork: ({ tally, log }) => {
        const archive = {
          store: deps.store,
          metrics: tally,
          now: deps.now,
          ...(deps.sleep ? { sleep: deps.sleep } : {}),
        };
        return async (key: ItemKey): Promise<DecisionArchiveOutcome> => {
          const occ = decisionOccurrenceOfKey(key.pk, key.sk);
          if (!occ) {
            count(tally, ProcessingMetric.corruption);
            // Named by reference only: a key holds source and observation ids.
            log.error('an entry in a decision shard is not a decision; skipped', {
              key: keyRef(key),
            });
            return 'malformed';
          }
          const fields = occurrenceLogFields(occ, key);
          const outcome = await archiveOne(deps, archive, log.child(fields), occ);
          log.info('decision handled', { ...fields, outcome });
          return outcome;
        };
      },
      retry: (o) => o === 'retry',
      ageSeconds: () => oldestUnarchivedAge(deps, shards, started),
      heartbeat: ProcessingMetric.decisionArchiveSweepRuns,
      ageMetric: ProcessingMetric.oldestUnarchivedDecisionAgeSeconds,
      ageField: 'oldestUnarchivedDecisionAgeSeconds',
    },
  );
  return {
    ...report,
    ...(ageSeconds !== undefined ? { oldestUnarchivedDecisionAgeSeconds: ageSeconds } : {}),
  };
}

async function archiveOne(
  deps: DecisionArchiveDeps,
  archive: Parameters<typeof archiveDecision>[0],
  log: Logger,
  occ: OccurrenceId,
): Promise<DecisionArchiveOutcome> {
  const tally = archive.metrics;
  try {
    const item = await deps.store.getDecisionForArchive(occ);
    // The index can lag behind an archive, and behind a TTL expiry (a decision archived after its
    // hotUntil may expire at once); a retry key copied by a restore can name a decision the fresh
    // table never had. Nothing to do in any of these.
    if (!item || item.archivedAt !== undefined) {
      log.info(item ? 'decision already archived; the index was behind' : 'decision is gone');
      return 'done';
    }
    const decision = validateDecision(item.decision, occ);
    const shard = shardOf('D', occurrenceIdentity(occ));
    if (item.archivePending !== shard) {
      count(tally, ProcessingMetric.corruption);
      log.error('decision is filed under the wrong archive shard; stopped for an operator', {
        archivePending: item.archivePending,
        expected: shard,
      });
      return 'stopped';
    }
    // archiveDecision counts a copy that differs (ArchiveMismatches, alarmed) and leaves the
    // decision unarchived, so it never expires.
    return (await archiveDecision(archive, decision, log)) === 'archived' ? 'done' : 'stopped';
  } catch (err) {
    if (err instanceof ValidationFailure) {
      count(tally, ProcessingMetric.validationFailures);
      log.error('decision failed validation; stopped for an operator', { error: err.message });
      return 'stopped';
    }
    count(tally, ProcessingMetric.failures);
    log.error('archiving the decision failed; will retry', failureFields(err));
    return 'retry';
  }
}

/**
 * The time since the commit of the oldest decision not yet copied, in seconds; 0 when none.
 *
 * The index holds only arrival times, and during a stream backlog a decision that arrived long
 * ago is normally copied within a second of its commit: measured from arrival, the alarm would
 * fire during any backlog. So each shard is read oldest-arrival first, and each entry's decision
 * strongly: an archived or absent one is skipped (the index was behind), an unarchived one counts
 * from its `decidedAt`. A decision is never decided before it arrives, so once an entry's arrival
 * age is no larger than the largest commit age found, no later entry in the shard can raise it.
 *
 * Throws (a failed read: no heartbeat, one `Failures`) when a shard needs more than
 * `ageReadMax` reads to finish, or the read passes `ageStopMs`: a truncated search is never
 * reported as a smaller age.
 */
async function oldestUnarchivedAge(
  deps: DecisionArchiveDeps,
  shards: readonly string[],
  started: number,
): Promise<number> {
  const stopAt = started + deps.budget.ageStopMs;
  const nowMs = () => deps.now().getTime();
  // Checked before and after every read: a read that ends past the stop is a failed read too.
  const inTime = () => {
    if (nowMs() >= stopAt) throw new Error('the oldest-decision read ran out of time');
  };
  let max = 0;
  for (const shard of shards) {
    let read = 0;
    let cursor: Record<string, unknown> | undefined;
    shard: for (;;) {
      inTime();
      const page: PendingPage = await deps.index.listPending(
        shard,
        NO_CUTOFF,
        deps.budget.ageReadMax,
        cursor,
      );
      inTime();
      for (const entry of page.entries) {
        const arrivalAge = Math.floor((nowMs() - Date.parse(entry.receivedAt)) / 1000);
        if (arrivalAge <= max) break shard; // nothing later in this shard can be older
        if (read >= deps.budget.ageReadMax)
          throw new Error(`the oldest-decision read of ${shard} passed ${read} entries`);
        inTime();
        read++;
        const occ = decisionOccurrenceOfKey(entry.key.pk, entry.key.sk);
        if (!occ) continue; // counted as corruption by the walk
        const item = await deps.ageStore.getDecisionForArchive(occ);
        inTime();
        const age = commitAge(item, nowMs(), arrivalAge);
        if (age !== undefined && age > max) max = age;
      }
      if (!page.next) break;
      cursor = page.next;
    }
  }
  return max;
}

/**
 * Seconds since an unarchived decision's commit; undefined when archived or absent. A decision
 * whose commit time cannot be read (the walk counts it as invalid) counts from its arrival, the
 * most it can be, so it is not hidden.
 */
function commitAge(
  item: DecisionArchiveItem | undefined,
  nowMs: number,
  arrivalAge: number,
): number | undefined {
  if (!item || item.archivedAt !== undefined) return undefined;
  const decidedAt = (item.decision as { decidedAt?: unknown } | undefined)?.decidedAt;
  const at = typeof decidedAt === 'string' ? Date.parse(decidedAt) : NaN;
  if (Number.isNaN(at)) return arrivalAge;
  return Math.max(0, Math.min(arrivalAge, Math.floor((nowMs - at) / 1000)));
}
