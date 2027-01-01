/**
 * The repair rebuild (ADR-0017 section 13): regenerate every projection, into a fresh inventory
 * table, from the recorded decisions and the occurrences they were decided from.
 *
 * It runs as N **shards** (ADR-0018 section 8), invoked concurrently by scripts/rebuild.sh. A
 * phase is either sharded, each shard taking its own part of the work, or runs on shard 0 alone.
 * Each shard keeps its own checkpoint (`REBUILD#<runId>` / `SHARD#<nnn>`); the run's checkpoint
 * (`REBUILD#<runId>` / `RUN`) holds the phase every shard is working on. When the last shard
 * finishes a phase it merges every shard's results into the run and moves the run to the next
 * phase, with a write conditioned on the phase it read, so two shards finishing together cannot
 * both advance it. Each phase finishes completely before the next starts, and nothing is written
 * to the target until every decision has been verified against its archive and its evidence.
 *
 * One call runs as much as fits in the time it is given, checkpointing after every page, and
 * returns where the run stands; the script calls again until the run is done or stopped. Every
 * write is idempotent or a compare-and-swap, so a lost response or a resumed page repeats
 * harmlessly, and two shards meeting on one identifier merge rather than overwrite.
 *
 * A **stop** needs an operator and ends the run: a table decision that differs from its archive,
 * evidence that does not match its decision, conflicting identity, missing configuration. A
 * **report** is recorded and the run carries on: a review without its parked decision, a parked
 * decision without its review, a to-do that already has a decision.
 *
 * **One run owns a target table** (claim.ts). A repair's start creates the run and claims the target
 * in one transaction; a restore's start creates an unclaimed run, since its observations stage may
 * not touch the target, and its first inventory-stage invocation claims it. Every invocation then
 * reads both records back and works only if they carry its caller's own token and table id.
 *
 * An **evidence restore** (ADR-0018 section 5) runs the same machinery in restore mode, against
 * fresh generations of all three tables, in two stages. The observations stage (configuration,
 * then the evidence pass) puts every hot occurrence, still-hot decision and to-do back into the
 * fresh observations table from the S3 evidence, and the missing reviews into the fresh control
 * copy; it holds no grant on any live table. The inventory stage, deployed once the fresh
 * observations and control tables are live, runs identity, views and publish into the fresh
 * inventory table, then verifies the result. A runner deployed in one stage does nothing in the
 * other's phases.
 *
 * **Belief history** (the change log, section 8) is not derived from evidence, so it is carried,
 * not rebuilt: a repair rebuild copies every entry from the live table, and each asset's publish
 * appends one `rebuild` entry, its diff against the live record. An evidence restore cannot read
 * history from evidence, so each asset's publish appends one `restore` entry, the first of its
 * history (copying it from a backup of the inventory table is a follow-up).
 *
 * Not in this version, by design, because the pieces they rebuild do not exist yet: steward
 * decisions (Phase 3), findings, the `MERGEENGINE` marker, and the schema compatibility check of
 * section 5. Guards are not written: an absent
 * guard reads as generation 0, which the worker handles, and guard counters are housekeeping.
 */
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson, isValidDateTime } from '@muster/shared';
import type { Logger } from '../logging.js';
import { todoShard } from '../archive/shard.js';
import { indexItems } from '../field-index.js';
import { isUlid } from '../ids.js';
import { evidenceKeys, keyRef, observationKeys } from '../keys.js';
import { estimateItemBytes } from '../store/item-size.js';
import { evidenceDigestOf } from '../processing/decide.js';
import { measured } from '../processing/store.js';
import {
  decisionObjectKey,
  identifierPk,
  processingKeys,
  reviewKey,
  shardOf,
  type OccurrenceId,
} from '../processing/keys.js';
import { loadOccurrence, readArchivedOccurrence } from '../processing/load.js';
import { changeItems } from '../processing/change-log.js';
import { blockedEnvelope, mergeRecord, targetKeyOf } from '../processing/merge.js';
import {
  MERGE_ENGINE_VERSION,
  MAX_CURRENT_RECORD_BYTES,
  MAX_RAW_SPELLINGS,
  type Decision,
  type HolderRecord,
  type Occurrence,
  type SourceView,
} from '../processing/model.js';
import { byteCompare, mergeRaws } from '../processing/resolve.js';
import { parseCanonical, validateDecision, ValidationFailure } from '../processing/validate.js';
import { applyOccurrence, emptyView } from '../processing/views.js';
import type {
  Cursor,
  LedgerEntry,
  RebuildStore,
  RestoreItem,
  RestoreStore,
  ReviewItem,
  TypeListingEntry,
} from './ports.js';
import { addCalls, timed, type CallTimes } from './timing.js';
import { parseClaim, RUN_VERSION, sameClaim, type Claim, type Owner } from './claim.js';

export const PHASES = [
  'config',
  'table-decisions',
  'archive-decisions',
  'reviews',
  'identity',
  'views',
  'history',
  'publish',
  'done',
] as const;
/** An evidence restore's phases (ADR-0018 section 5): two stages, each its own deployment. */
export const RESTORE_PHASES = [
  'config',
  'evidence',
  'identity',
  'views',
  'publish',
  'verify',
  'done',
] as const;
export type Phase = (typeof PHASES)[number] | (typeof RESTORE_PHASES)[number];
type WorkPhase = Exclude<Phase, 'done'>;
export type Mode = 'repair' | 'restore';
export type Stage = 'observations' | 'inventory';

const phasesOf = (mode: Mode | undefined): readonly Phase[] =>
  mode === 'restore' ? RESTORE_PHASES : PHASES;

/** Phases every shard works on; the others run on shard 0 alone. */
const SHARDED = new Set<Phase>([
  'table-decisions',
  'archive-decisions',
  'evidence',
  'identity',
  'views',
  'history',
  'publish',
  'verify',
]);

/** A restore phase's stage: the observations stage writes observations, the other inventory. */
export const stageOf = (phase: Phase): Stage =>
  phase === 'config' || phase === 'evidence' ? 'observations' : 'inventory';

export interface Report {
  kind: 'missing-review' | 'orphaned-review' | 'todo-with-decision' | 'unchecked-reviews';
  detail: string;
}

/** The run's checkpoint, kept in the control table as `REBUILD#<runId>` / `RUN`. */
export interface RunState {
  runId: string;
  /** `RUN_VERSION`; and whose run it is, and the one table it may fill (claim.ts). */
  version: number;
  token: string;
  targetTableId: string;
  /** The target's owner item names this run. False in a restore until its inventory stage. */
  claimed: boolean;
  /** `restore` for an evidence restore; absent for a repair rebuild. */
  mode?: 'restore';
  targetTable: string;
  /** A restore's fresh observations and control generations, which it is bound to. */
  observationsTable?: string;
  controlTable?: string;
  /** How many shards work on the run, fixed when it starts. */
  shards: number;
  /** No decision can commit after this time: the pipeline was quiesced before the run began. */
  cutoff: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  phase: Phase;
  /** The pointers at the start; the publish requires them unchanged. */
  schemaRevision?: string;
  registryVersion?: string;
  /** The rules it publishes under, whole: those two and the merge engine that read them. */
  targetKey?: string;
  /** Month of schema revision 1's activation; the review check also covers the month before. */
  reviewsFrom?: string;
  /**
   * The earliest month the review check covered. Absent on a run that finished the check before
   * the check covered the month before the activation: the publish then reports that month.
   */
  reviewsCheckedFrom?: string;
  /** Asset types the identity phase listed: the views and publish phases enumerate exactly these. */
  assetTypes: string[];
  /** The latest frozen registry version any occurrence names. */
  maxRegistryVersion?: string;
  /** A restore: the latest schema revision any occurrence names. */
  maxSchemaRevision?: number;
  counts: Record<string, number>;
  /**
   * Milliseconds the shards spent working, by phase, not waiting between invocations or for each
   * other: the sum over the shards and the slowest one (ADR-0018 section 8's measured rate).
   */
  activeMs?: Record<string, { total: number; slowest: number }>;
  /** The phase runners' requests, by phase, summed over the shards (section 8's profile). */
  calls?: Record<string, CallTimes>;
  reports: Report[];
  reportCount: number;
  stopped?: { phase: Phase; reason: string; shard?: number };
}

/** One shard's checkpoint, `REBUILD#<runId>` / `SHARD#<nnn>`: its part of the current phase. */
export interface ShardState {
  shard: number;
  /** The phase this state belongs to; a shard starts afresh when the run's phase moves on. */
  phase: Phase;
  finished: boolean;
  /** Phase-specific position, opaque outside this module. */
  cursor?: Record<string, unknown>;
  counts: Record<string, number>;
  /** Milliseconds this shard has spent working on the phase, over all its invocations. */
  activeMs?: number;
  /** The requests this shard's phase runner made, kept with its working time. */
  calls?: CallTimes;
  reports: Report[];
  reportCount: number;
  /** Configuration: what shard 0 read, for the run to take when the phase ends. */
  config?: { schemaRevision: string; registryVersion: string; reviewsFrom: string };
  /** Reviews: the earliest month the check covered, set when it finishes. */
  reviewsCheckedFrom?: string;
  /** Identity: the asset types this shard listed. */
  assetTypes?: string[];
  /** Archive decisions: the latest frozen registry version its occurrences name. */
  maxRegistryVersion?: string;
  /** Evidence: the latest schema revision its occurrences name. */
  maxSchemaRevision?: number;
  /** Incremented on every write: a claim writes back exactly the checkpoint it read. */
  seq: number;
  /**
   * The invocation working on this shard, until its deadline: one invocation per shard at a
   * time, so a retried or overlapping invocation can never write over another's work.
   */
  lease?: { token: string; until: string };
}

export interface RebuildDeps {
  store: RebuildStore;
  log: Logger;
  now: () => Date;
  /** Milliseconds this invocation has left. */
  remainingMs: () => number;
  /** The table this deployment's rebuild writes; a run is bound to it. */
  targetTable: string;
  /** How many shards this deployment runs (rebuild.shards); a run is bound to it. */
  shards: number;
  /** Waits between retries; real time unless a test replaces it. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Present in restore mode: the stage this deployment runs, the fresh observations and control
   * generations (which `store` reads), and their writes. A run is bound to both tables.
   */
  restore?: {
    stage: Stage;
    observationsTable: string;
    controlTable: string;
    store: RestoreStore;
  };
}

export interface RebuildRequest {
  action: 'start' | 'continue' | 'status';
  runId: string;
  /** The shard this invocation works as, 0 to shards - 1. Defaults to 0. */
  shard?: number;
  /** The caller's claim; needed by `start` and `continue`. */
  claim?: Claim;
}

export interface RunSummary {
  runId: string;
  mode: Mode;
  targetTable: string;
  shards: number;
  phase: Phase;
  done: boolean;
  /** This shard has finished its part of the current phase and waits for the others. */
  shardFinished?: boolean;
  /** Another invocation of this shard is running; this one did nothing. */
  busy?: boolean;
  /** A restore whose current phase belongs to the other stage: deploy that stage to go on. */
  awaiting?: Stage;
  stopped?: { phase: Phase; reason: string; shard?: number };
  counts: Record<string, number>;
  activeMs?: RunState['activeMs'];
  reports: Report[];
  reportCount: number;
}

/** Stop working when less than this is left, so the checkpoint always lands. */
export const RESERVE_MS = 3 * 60_000;
/** Archive keys read per page. */
export const KEYS_PER_PAGE = 100;
/** Requests one shard keeps in flight (ADR-0018 section 8). */
export const IN_FLIGHT = 32;
/** Reports kept in a checkpoint; the count goes on. */
export const MAX_REPORTS = 50;
/** Most shards a run may have (rebuild.shards). */
export const MAX_SHARDS = 256;
/** Attempts at claiming a table while other shards do, before the invocation fails. */
const CLAIM_ATTEMPTS = 6;
/** Attempts at one contended publish before the invocation fails and is retried. */
const PUBLISH_ATTEMPTS = 10;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Attempts at one identifier's compare-and-swap before the invocation fails and is retried. */
const HOLDER_ATTEMPTS = 20;
/** The unit holding the decision archive listing, whose count proves every decision was found. */
const DECISION_LISTING = 'decisions/auto/';
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A UTC arrival time, in the form the review queue reads (read/review.ts). */
const RECEIVED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/**
 * Ends the run for an operator. Its message is logged and saved on the run, so it is fixed text
 * and checked names: never a parser's message or anything else read from damaged stored text.
 * A storage key is named only by its opaque reference (`keyRef`): keys hold source and
 * observation ids, identifier values and their namespaces.
 */
export class StopRun extends Error {}

/**
 * Why stored evidence failed its check: a validator's own message, which is fixed text and
 * checked names (processing/validate.ts), and otherwise a fixed reason, never the error's text.
 */
function fixedReason(err: unknown): string {
  return err instanceof ValidationFailure ? err.message : 'it could not be checked';
}
/** Another invocation of the shard holds its lease: this one stops without writing. */
class LeaseLost extends Error {}
/** Slack on a lease beyond the invocation's own deadline, for clocks that differ. */
const LEASE_SLACK_MS = 60_000;

/** The shard that owns a unit of work: the first four bytes of its SHA-256, modulo the shards. */
export function ownerOf(unit: string, shards: number): number {
  return createHash('sha256').update(unit).digest().readUInt32BE(0) % shards;
}

export async function rebuildStep(deps: RebuildDeps, req: RebuildRequest): Promise<RunSummary> {
  if (!RUN_ID.test(req.runId)) throw new Error('runId must be 1-64 letters, digits, . _ or -');
  if (!Number.isInteger(deps.shards) || deps.shards < 1 || deps.shards > MAX_SHARDS)
    throw new Error(`shards must be an integer from 1 to ${MAX_SHARDS}`);
  const shard = req.shard ?? 0;
  if (!Number.isInteger(shard) || shard < 0 || shard >= deps.shards)
    throw new Error(`shard must be an integer from 0 to ${deps.shards - 1}`);
  const claim = parseClaim(req.claim);
  if (!claim && req.action !== 'status')
    throw new Error('a run is started and continued with a claim: its token and table id');
  let existing = await deps.store.getRun(req.runId);
  if (req.action === 'start') {
    if (shard !== 0) throw new Error('a run is started by shard 0');
    if (deps.restore && deps.restore.stage !== 'observations')
      throw new Error('a restore is started by a runner deployed in its observations stage');
    const now = deps.now().toISOString();
    const fresh: RunState = {
      runId: req.runId,
      version: RUN_VERSION,
      ...claim!,
      claimed: !deps.restore,
      ...(deps.restore
        ? {
            mode: 'restore' as const,
            observationsTable: deps.restore.observationsTable,
            controlTable: deps.restore.controlTable,
          }
        : {}),
      targetTable: deps.targetTable,
      shards: deps.shards,
      cutoff: now,
      startedAt: now,
      updatedAt: now,
      phase: 'config',
      assetTypes: [],
      counts: {},
      reports: [],
      reportCount: 0,
    };
    // Whatever the answer, or with none, what is stored decides: another caller's run is refused,
    // and this caller's own, from a start whose answer was lost, goes on.
    let failed: unknown;
    let answer: string | undefined;
    if (existing === undefined) {
      // Both before the first write. The caller read the table's id some time ago, and a claim with
      // an id that is gone would take the table that has its name now. And a restore's record in a
      // control table still to be copied into would make that copy refuse the table.
      if (!deps.restore) await sameTable(deps, fresh);
      else if (!(await controlCopied(deps, req.runId)))
        throw new Error(
          `${deps.restore.controlTable} holds no finished control copy for run ${req.runId}; copy the control table first`,
        );
      try {
        answer = await deps.store.createRun(
          fresh.runId,
          fresh as unknown as Record<string, unknown>,
          deps.restore ? undefined : ownerOfRun(fresh, now),
        );
      } catch (err) {
        failed = err;
      }
      existing = await deps.store.getRun(req.runId);
    }
    if (existing === undefined) {
      if (failed) throw failed;
      throw new Error(
        answer === 'contended'
          ? `another request was claiming ${deps.targetTable}; try again`
          : `${deps.targetTable} belongs to another run; a rebuild needs a fresh table`,
      );
    }
    const there = existing as Partial<RunState>;
    if (there.token !== claim!.token)
      throw new Error(`run ${req.runId} already exists, and another caller started it`);
  }
  if (existing === undefined) throw new Error(`run ${req.runId} does not exist`);
  let run = checkRun(existing, req.runId);
  if (claim && !sameClaim(run, claim))
    throw new Error(
      run.token === claim.token
        ? `run ${req.runId} fills table ${run.targetTableId}, but the table there now is ${claim.targetTableId}: it was deleted and made again`
        : `run ${req.runId} was started by another caller; only the one that started it can continue it`,
    );
  if (run.targetTable !== deps.targetTable)
    throw new Error(
      `run ${req.runId} fills ${run.targetTable}, but this deployment's target is ${deps.targetTable}`,
    );
  if (run.shards !== deps.shards)
    throw new Error(
      `run ${req.runId} has ${run.shards} shards, but this deployment runs ${deps.shards}`,
    );
  const mode: Mode = deps.restore ? 'restore' : 'repair';
  if ((run.mode ?? 'repair') !== mode)
    throw new Error(`run ${req.runId} is a ${run.mode ?? 'repair'}, but this runner is a ${mode}`);
  if (
    deps.restore &&
    (run.observationsTable !== deps.restore.observationsTable ||
      run.controlTable !== deps.restore.controlTable)
  )
    throw new Error(
      `run ${req.runId} restores into ${run.observationsTable} and ${run.controlTable}, but this deployment's are ${deps.restore.observationsTable} and ${deps.restore.controlTable}`,
    );
  if (req.action === 'status' || run.stopped || run.phase === 'done') {
    // What a claimed run did is in the table it claimed: never answer for another. An unclaimed
    // restore has nothing there yet, and the observations stage cannot look.
    if (run.claimed && deps.restore?.stage !== 'observations') await ownsTarget(deps, run);
    return summary(run, deps);
  }
  // A restore phase of the other stage: nothing for this deployment to do.
  if (awaiting(run, deps)) return summary(run, deps);
  // The observations stage has no access to the target; every other run holds it before it works.
  if (deps.restore?.stage !== 'observations') run = await holdTarget(deps, run);

  const log = deps.log.child({ runId: run.runId, shard });
  // One invocation per shard at a time: claim the shard until this invocation's deadline, by
  // writing back exactly the checkpoint read (its `seq`), so nothing newer is ever overwritten.
  const lease = {
    token: randomUUID(),
    until: new Date(deps.now().getTime() + deps.remainingMs() + LEASE_SLACK_MS).toISOString(),
  };
  const raw = checkShard(await deps.store.getShard(run.runId, shard), run.runId, shard);
  let saved: ShardState = raw ?? {
    shard,
    phase: run.phase,
    finished: false,
    counts: {},
    reports: [],
    reportCount: 0,
    seq: 0,
  };
  const write = async (s: ShardState, claim: boolean) => {
    const next: ShardState = { ...structuredClone(s), seq: saved.seq + 1, lease: { ...lease } };
    const r = await deps.store.putShard(
      run.runId,
      shard,
      next as unknown as Record<string, unknown>,
      {
        token: lease.token,
        now: deps.now().toISOString(),
        ...(claim ? { claimSeq: raw ? raw.seq : null } : {}),
      },
    );
    if (r === 'lost') throw new LeaseLost();
    saved = next;
  };
  // Release the shard for the next invocation with the last checkpoint saved, never with work
  // in memory that its cursor does not cover, under a lease that ended just before now.
  const release = async () => {
    lease.until = new Date(deps.now().getTime() - 1).toISOString();
    await write(saved, false).catch(() => undefined);
  };
  try {
    await write(saved, true);
  } catch (err) {
    if (!(err instanceof LeaseLost)) throw err;
    log.info('another invocation holds this shard; nothing to do');
    return { ...summary(run, deps), busy: true };
  }
  let state = saved;
  // The phase runner at work and when it began, so a failed attempt's time is kept too.
  let working: { phase: Phase; began: number } | undefined;
  try {
    // The run as it is now that the shard is held: another shard may have moved it meanwhile.
    run = checkRun(await deps.store.getRun(run.runId), run.runId);
    state = shardFor(saved, run);
    if (state !== saved) await write(state, false);
    while (
      run.phase !== 'done' &&
      !run.stopped &&
      !awaiting(run, deps) &&
      deps.remainingMs() > RESERVE_MS
    ) {
      if (!state.finished) {
        const phase = run.phase as WorkPhase;
        const mine = SHARDED.has(phase) || shard === 0;
        if (mine) working = { phase, began: deps.now().getTime() };
        const finished = mine
          ? await PHASE_RUNNERS[phase](profiled(deps, state), run, state)
          : true;
        if (working)
          state.activeMs = (state.activeMs ?? 0) + (deps.now().getTime() - working.began);
        if (finished) {
          state.finished = true;
          delete state.cursor;
          log.info('shard finished its part', { phase, counts: state.counts });
        }
        await write(state, false);
        // Only now is the time in the checkpoint; until then a failure keeps it as below.
        working = undefined;
        if (!finished) break;
      }
      // The last shard to finish merges every shard's results and moves the run on.
      const next = await advance(deps, run, log);
      if (!next) break;
      run = next;
      if (run.stopped) break;
      state = shardFor(saved, run);
      if (state !== saved) await write(state, false);
    }
  } catch (err) {
    if (err instanceof LeaseLost) {
      log.warn('this shard was taken over; stopping without writing');
      return { ...summary(run, deps), busy: true };
    }
    if (!(err instanceof StopRun)) {
      // A failed invocation releases the shard too, so the retry need not wait for the lease. Its
      // progress is lost with it, but not the time it worked.
      if (working && saved.phase === working.phase)
        saved = {
          ...saved,
          activeMs: (saved.activeMs ?? 0) + (deps.now().getTime() - working.began),
          ...(state.calls ? { calls: state.calls } : {}),
        };
      await release();
      throw err;
    }
    log.error('rebuild stopped for an operator', { phase: run.phase, reason: err.message });
    run = await stop(deps, run.runId, { phase: run.phase, reason: err.message, shard });
  }
  await release();
  return {
    ...summary(run, deps),
    ...(run.phase !== 'done' && !run.stopped && !awaiting(run, deps)
      ? { shardFinished: saved.finished }
      : {}),
  };
}

const ownerOfRun = (run: RunState, claimedAt: string): Owner => ({
  runId: run.runId,
  token: run.token,
  targetTableId: run.targetTableId,
  claimedAt,
});

/**
 * Make sure this run owns the target table, claiming it first for a restore that has not. The
 * records decide, not the answer to a write: many shards claim at the same moment, and an answer
 * can be lost.
 */
async function holdTarget(deps: RebuildDeps, read: RunState): Promise<RunState> {
  let run = read;
  for (let attempt = 1; !run.claimed; attempt++) {
    // Right before each attempt, not once for all: the table can be made again in between. A
    // transaction names its table and cannot ask for its id, so this is as near as it gets, and
    // the check after the claim refuses what happened in the moment between.
    await sameTable(deps, run);
    const now = deps.now().toISOString();
    const claimed: RunState = { ...run, claimed: true, updatedAt: now };
    let failed: unknown;
    let answer: string | undefined;
    try {
      answer = await deps.store.claimRun(
        run.runId,
        claimed as unknown as Record<string, unknown>,
        ownerOfRun(run, now),
        { phase: run.phase, updatedAt: run.updatedAt },
      );
    } catch (err) {
      failed = err;
    }
    run = checkRun(await deps.store.getRun(run.runId), run.runId);
    if (run.claimed) break;
    if (failed) throw failed;
    if (answer !== 'contended')
      throw new Error(
        `run ${run.runId} cannot claim ${run.targetTable}: it belongs to another run, or the run changed`,
      );
    if (attempt >= CLAIM_ATTEMPTS)
      throw new Error(`run ${run.runId} kept meeting other claims; retry the invocation`);
    await (deps.sleep ?? sleep)(Math.min(1000, 20 * 2 ** attempt) + Math.random() * 20);
  }
  await ownsTarget(deps, run);
  return run;
}

/** The table that has the target's name now is the very one the run is for (claim.ts). */
async function sameTable(deps: RebuildDeps, run: RunState): Promise<void> {
  if ((await deps.store.targetTableId()) !== run.targetTableId)
    throw new Error(
      `${run.targetTable} is not the table run ${run.runId} is for: it was deleted and made again`,
    );
}

/** The target is the table the run claimed, and names the run as its owner. Reads only. */
async function ownsTarget(deps: RebuildDeps, run: RunState): Promise<void> {
  await sameTable(deps, run);
  const raw = await deps.store.getOwner();
  const owner = parseClaim(raw);
  if (!owner || (raw as Partial<Owner>).runId !== run.runId || !sameClaim(owner, run))
    throw new Error(
      `${run.targetTable} does not name run ${run.runId} as its owner: the table was made again, or another run holds it`,
    );
}

/** The control copy (control-copy.ts) wrote its last item: it finished, and was checked. */
const controlCopied = async (deps: RebuildDeps, runId: string) =>
  !!(await deps.restore!.store.getControlItem({ pk: `REBUILD#${runId}`, sk: 'CONTROLCOPY' }));

/** The stage a restore waits for, when its current phase is not this deployment's stage. */
function awaiting(run: RunState, deps: RebuildDeps): Stage | undefined {
  if (!deps.restore || run.phase === 'done') return undefined;
  const stage = stageOf(run.phase);
  return stage === deps.restore.stage ? undefined : stage;
}

function summary(r: RunState, deps?: RebuildDeps): RunSummary {
  const waiting = deps && !r.stopped ? awaiting(r, deps) : undefined;
  return {
    runId: r.runId,
    mode: r.mode ?? 'repair',
    ...(waiting ? { awaiting: waiting } : {}),
    targetTable: r.targetTable,
    shards: r.shards,
    phase: r.phase,
    done: r.phase === 'done',
    ...(r.stopped ? { stopped: r.stopped } : {}),
    counts: r.counts,
    ...(r.activeMs ? { activeMs: r.activeMs } : {}),
    reports: r.reports,
    reportCount: r.reportCount,
  };
}

/**
 * `deps` with the stores' requests timed into the shard's `calls`. The state started as a copy of
 * the saved checkpoint, so its calls are the phase's so far, and a failed attempt's are kept with
 * its time: they count requests made, not requests the phase needed.
 */
function profiled(deps: RebuildDeps, s: ShardState): RebuildDeps {
  const now = () => deps.now().getTime();
  const record = (method: string, ms: number) =>
    addCalls((s.calls ??= {}), { [method]: { n: 1, ms } });
  return {
    ...deps,
    store: timed(deps.store, now, record),
    ...(deps.restore
      ? { restore: { ...deps.restore, store: timed(deps.restore.store, now, record) } }
      : {}),
  };
}

/** The checkpoints are this module's own items, but they are still read back with care. */
function checkRun(raw: unknown, runId: string): RunState {
  const s = raw as Partial<RunState>;
  if (typeof raw === 'object' && raw !== null && s.version !== RUN_VERSION)
    throw new Error(
      `run ${runId} was started by another version of the rebuild, and cannot go on with this one`,
    );
  if (
    typeof raw !== 'object' ||
    raw === null ||
    s.runId !== runId ||
    !parseClaim(s) ||
    typeof s.claimed !== 'boolean' ||
    typeof s.targetTable !== 'string' ||
    typeof s.cutoff !== 'string' ||
    !Number.isInteger(s.shards) ||
    (s.mode !== undefined && s.mode !== 'restore') ||
    !phasesOf(s.mode).includes(s.phase as Phase) ||
    !Array.isArray(s.assetTypes) ||
    typeof s.counts !== 'object' ||
    !Array.isArray(s.reports)
  )
    throw new Error(`the checkpoint of run ${runId} is malformed`);
  return s as RunState;
}

/** A shard checkpoint read back, checked, or undefined when there is none yet. */
function checkShard(raw: unknown, runId: string, shard: number): ShardState | undefined {
  if (raw === undefined) return undefined;
  const s = raw as Partial<ShardState>;
  if (
    typeof raw !== 'object' ||
    raw === null ||
    s.shard !== shard ||
    ![...PHASES, ...RESTORE_PHASES].includes(s.phase as Phase) ||
    typeof s.finished !== 'boolean' ||
    typeof s.counts !== 'object' ||
    !Array.isArray(s.reports) ||
    !Number.isInteger(s.seq)
  )
    throw new Error(`the checkpoint of shard ${shard} of run ${runId} is malformed`);
  return s as ShardState;
}

/** The shard's state for the run's phase: its own, or a fresh one when the run moved on. */
function shardFor(saved: ShardState, run: RunState): ShardState {
  if (saved.phase === run.phase) return structuredClone(saved);
  return {
    shard: saved.shard,
    phase: run.phase,
    finished: false,
    counts: {},
    reports: [],
    reportCount: 0,
    seq: saved.seq,
  };
}

/**
 * When every shard has finished the run's phase, merge their results into the run and move it to
 * the next phase (or stop it, when a phase's closing checks fail). Returns the run as written, or
 * undefined while shards are still working or when another shard moved it first.
 */
async function advance(
  deps: RebuildDeps,
  read: RunState,
  log: Logger,
): Promise<RunState | undefined> {
  const shards: ShardState[] = [];
  for (let i = 0; i < read.shards; i++) {
    const raw = checkShard(await deps.store.getShard(read.runId, i), read.runId, i);
    if (!raw || raw.phase !== read.phase || !raw.finished) return undefined;
    shards.push(raw);
  }
  const run: RunState = structuredClone(read);
  const before = run.phase as WorkPhase;
  const active = shards.map((s) => s.activeMs ?? 0);
  run.activeMs = {
    ...run.activeMs,
    [before]: { total: active.reduce((a, b) => a + b, 0), slowest: Math.max(...active) },
  };
  const calls: CallTimes = {};
  for (const s of shards) addCalls(calls, s.calls);
  run.calls = { ...run.calls, [before]: calls };
  for (const s of shards) {
    for (const [k, v] of Object.entries(s.counts)) run.counts[k] = (run.counts[k] ?? 0) + v;
    run.reportCount += s.reportCount;
    for (const r of s.reports) if (run.reports.length < MAX_REPORTS) run.reports.push(r);
  }
  try {
    await PHASE_ENDS[before]?.(run, shards);
    const phases = phasesOf(run.mode);
    run.phase = phases[phases.indexOf(before) + 1]!;
    if (run.phase === 'done') run.finishedAt = deps.now().toISOString();
  } catch (err) {
    if (!(err instanceof StopRun)) throw err;
    log.error('rebuild stopped for an operator', { phase: before, reason: err.message });
    run.stopped = { phase: before, reason: err.message };
  }
  run.updatedAt = deps.now().toISOString();
  const moved = await deps.store.putRun(
    run.runId,
    run as unknown as Record<string, unknown>,
    before,
  );
  if (moved === 'conflict') return undefined;
  if (!run.stopped) log.info('phase finished', { phase: before, counts: run.counts });
  return run;
}

/** Record a stop on the run, whatever phase another shard has moved it to meanwhile. */
async function stop(
  deps: RebuildDeps,
  runId: string,
  stopped: NonNullable<RunState['stopped']>,
): Promise<RunState> {
  for (;;) {
    const run = checkRun(await deps.store.getRun(runId), runId);
    if (run.stopped) return run;
    run.stopped = stopped;
    run.updatedAt = deps.now().toISOString();
    const r = await deps.store.putRun(runId, run as unknown as Record<string, unknown>, run.phase);
    if (r === 'ok') return run;
  }
}

const bump = (s: ShardState, name: string, by = 1) => {
  s.counts[name] = (s.counts[name] ?? 0) + by;
};

function report(s: ShardState, kind: Report['kind'], detail: string) {
  s.reportCount++;
  if (s.reports.length < MAX_REPORTS) s.reports.push({ kind, detail });
}

const budgetLeft = (deps: RebuildDeps) => deps.remainingMs() > RESERVE_MS;

/** Run `fn` over `items` with at most `limit` in flight; the first failure is thrown. */
async function inParallel<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  let failed: { error: unknown } | undefined;
  const worker = async () => {
    while (!failed && next < items.length) {
      const item = items[next++]!;
      try {
        await fn(item);
      } catch (error) {
        failed ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw failed.error;
}

type Runner = (deps: RebuildDeps, run: RunState, s: ShardState) => Promise<boolean>;
type PhaseEnd = (run: RunState, shards: ShardState[]) => Promise<void> | void;

// ----- Phase 1: configuration (shard 0)

const config: Runner = async (deps, run, s) => {
  // A restore reads its configuration from the fresh control copy, made before the run.
  if (deps.restore && !(await controlCopied(deps, run.runId)))
    throw new StopRun(
      `${deps.restore.controlTable} holds no control copy for run ${run.runId}; copy the control table first`,
    );
  const pointers = await deps.store.getPointers();
  if (!pointers) throw new StopRun('the active schema or source registry pointer is missing');
  if (!(await activeSchema(deps, pointers.schemaRevision)))
    throw new StopRun(`the active schema revision ${pointers.schemaRevision} is missing`);
  const first = await deps.store.schemaActivatedAt(1);
  if (!first) throw new StopRun('schema revision 1 is missing, so reviews cannot be bounded');
  if (!MONTH.test(first.slice(0, 7)))
    throw new StopRun(
      `schema revision 1's activatedAt is not a timestamp, so reviews cannot be bounded`,
    );
  s.config = { ...pointers, reviewsFrom: first.slice(0, 7) };
  return true;
};

/** The active schema revision, compiled; one that cannot be used stops the run. */
async function activeSchema(deps: RebuildDeps, revision: string) {
  try {
    return await deps.store.getSchemaRevision(revision);
  } catch (err) {
    if (err instanceof ValidationFailure)
      throw new StopRun(`the active schema revision ${revision} is unusable: ${err.message}`);
    throw err;
  }
}

const configEnd: PhaseEnd = (run, shards) => {
  const c = shards[0]!.config!;
  run.schemaRevision = c.schemaRevision;
  run.registryVersion = c.registryVersion;
  run.targetKey = targetKeyOf(c.schemaRevision, c.registryVersion);
  run.reviewsFrom = c.reviewsFrom;
};

// ----- Phase 2a: every table decision has an identical archive (scan segment per shard)

/**
 * Scan this shard's segment of the observations table. Each automated decision must equal its S3
 * copy, canonical byte for canonical byte; a difference, or a decision with no copy, stops the
 * run. No winner is ever chosen. Each to-do is checked for a decision that should have deleted it.
 *
 * This is also what the ADR's drain step protects: after it, every decision is in S3. Observations
 * still waiting for archive confirmation keep their hot items (expiry is set only on confirmation),
 * so the rebuild reads those from the table.
 */
const tableDecisions: Runner = async (deps, run, s) => {
  let cursor = s.cursor?.scan as Cursor | undefined;
  do {
    const page = await deps.store.scanObservations(cursor, { segment: s.shard, of: run.shards });
    await inParallel(page.items, IN_FLIGHT, async (item) => {
      if (item.pk.startsWith('DECAUTO#')) {
        await verifyTableDecision(deps, item.pk, item.sk, item.decision);
        bump(s, 'tableDecisions');
      } else if (item.pk.startsWith('TODO#')) {
        bump(s, 'todos');
        const key = { pk: `DECAUTO#${item.pk.slice('TODO#'.length)}`, sk: item.sk };
        if (await deps.store.decisionItemExists(key))
          report(s, 'todo-with-decision', `a to-do (${keyRef(item)}) already has a decision`);
      }
    });
    cursor = page.cursor;
    s.cursor = cursor ? { scan: cursor } : {};
    if (cursor && !budgetLeft(deps)) return false;
  } while (cursor);
  return true;
};

function occurrenceOf(payload: unknown): OccurrenceId {
  const p = payload as Record<string, unknown> | null;
  if (
    !p ||
    typeof p.sourceId !== 'string' ||
    typeof p.observationId !== 'string' ||
    typeof p.instance !== 'string'
  )
    throw new ValidationFailure('decision does not name its occurrence');
  return { sourceId: p.sourceId, observationId: p.observationId, instance: p.instance };
}

async function verifyTableDecision(deps: RebuildDeps, pk: string, sk: string, payload: unknown) {
  const named = `a table decision (${keyRef({ pk, sk })})`;
  let occ: OccurrenceId;
  try {
    occ = occurrenceOf(payload);
    validateDecision(payload, occ);
  } catch (err) {
    throw new StopRun(`${named} is invalid: ${fixedReason(err)}`);
  }
  const key = processingKeys.decision(occ);
  if (key.pk !== pk || key.sk !== sk) throw new StopRun(`${named} names a different occurrence`);
  const archived = await deps.store.readObject(decisionObjectKey(occ));
  if (archived.kind === 'missing')
    throw new StopRun(`${named} has no archive copy; its archive never finished`);
  if (archived.kind !== 'found' || archived.body !== canonicalJson(payload))
    throw new StopRun(`${named} differs from its archive copy`);
}

/** A decision archive, named by reference only. */
const decisionArchive = (key: string) => `a decision archive (${keyRef(key)})`;

// ----- Phase 2b and 6: every archived decision is valid and matches its evidence

/** Read one archived decision and its occurrence, verifying both, or stop the run. */
async function verifiedDecision(
  deps: RebuildDeps,
  key: string,
): Promise<{ decision: Decision; occurrence: Occurrence }> {
  const r = await deps.store.readObject(key);
  if (r.kind !== 'found') throw new StopRun(`${decisionArchive(key)} is ${r.kind}`);
  return verify(deps, key, r.body);
}

/** An archived decision, parsed and validated, at the key its occurrence derives; or stop. */
function parseDecision(
  key: string,
  body: string,
): { decision: Decision; occ: OccurrenceId; parsed: unknown } {
  let decision: Decision;
  let occ: OccurrenceId;
  let parsed: unknown;
  try {
    parsed = parseCanonical(body, 'it');
    occ = occurrenceOf(parsed);
    decision = validateDecision(parsed, occ);
  } catch (err) {
    throw new StopRun(`${decisionArchive(key)} is invalid: ${fixedReason(err)}`);
  }
  if (decisionObjectKey(occ) !== key)
    throw new StopRun(`${decisionArchive(key)} holds the decision of another occurrence`);
  return { decision, occ, parsed };
}

async function verify(
  deps: RebuildDeps,
  key: string,
  body: string,
): Promise<{ decision: Decision; occurrence: Occurrence }> {
  const { decision, occ } = parseDecision(key, body);
  let occurrence: Occurrence;
  try {
    occurrence = await loadOccurrence(deps.store, occ, decision.receivedAt);
  } catch (err) {
    if (err instanceof ValidationFailure)
      throw new StopRun(`the evidence of ${decisionArchive(key)} is unusable: ${err.message}`);
    throw err;
  }
  if (evidenceDigestOf(occurrence) !== decision.evidenceDigest)
    throw new StopRun(
      `the evidence of ${decisionArchive(key)} does not match its decision's digest`,
    );
  return { decision, occurrence };
}

/**
 * The decision archive key of the occurrence archive at `objectKey`: the same three encoded
 * components, so no decoding is needed. Undefined for a key that is not an occurrence archive.
 */
export function decisionKeyOfOccurrenceObject(objectKey: string): string | undefined {
  const m = /^observations\/\d{4}-\d{2}-\d{2}\/([^/]+)\/([^/]+)\/([^/]+)\.json$/.exec(objectKey);
  return m ? `decisions/auto/${m[1]}/${m[2]}/${m[3]}.json` : undefined;
}

/** A unit's day: `observations/<yyyy-mm-dd>/<source>/`. */
const dayOf = (unit: string) => unit.slice('observations/'.length, 'observations/'.length + 10);

/**
 * Run `each` over the occurrence archives of this shard's units, a page at a time, from the
 * checkpoint, with the key of each one's decision archive. A unit is one day's occurrence
 * archives of one source (`observations/<date>/<source>/`), owned by one shard (ADR-0018 section
 * 8). With `allDays` false, units dated after the cutoff are skipped, since nothing in them was
 * decided before it. With `listing`, the decision archive listing is one more unit, counted by the
 * shard owning it.
 */
async function overOccurrences(
  deps: RebuildDeps,
  run: RunState,
  s: ShardState,
  each: (objectKey: string, decisionKey: string) => Promise<void>,
  opts: { listing: boolean; allDays: boolean },
): Promise<boolean> {
  if (opts.listing && ownerOf(DECISION_LISTING, run.shards) === s.shard && !s.cursor?.listed) {
    let after = s.cursor?.listAfter as string | undefined;
    for (;;) {
      const page = await deps.store.listDecisionKeys(after, 1000);
      bump(s, 'decisionsListed', page.keys.length);
      if (page.keys.length) after = page.keys.at(-1);
      s.cursor = { ...s.cursor, ...(after ? { listAfter: after } : {}), listed: !page.more };
      if (!page.more) break;
      if (!budgetLeft(deps)) return false;
    }
  }
  const cutoffDay = run.cutoff.slice(0, 10);
  // Resume inside the unit the checkpoint names, or after the last unit it finished.
  let unit = s.cursor?.unit as string | undefined;
  let after = s.cursor?.after as string | undefined;
  let units = unit !== undefined && after !== undefined ? [unit] : undefined;
  for (;;) {
    units ??= await deps.store.nextUnits(unit, 100);
    if (units.length === 0) return true;
    for (const u of units) {
      if ((opts.allDays || dayOf(u) <= cutoffDay) && ownerOf(u, run.shards) === s.shard) {
        for (;;) {
          const page = await deps.store.listUnitKeys(u, after, KEYS_PER_PAGE);
          await inParallel(page.keys, IN_FLIGHT, async (objectKey) => {
            const key = decisionKeyOfOccurrenceObject(objectKey);
            if (!key)
              throw new StopRun(
                `an object listed with the occurrence archives (${keyRef(objectKey)}) is not at an occurrence archive key`,
              );
            await each(objectKey, key);
          });
          if (page.keys.length) after = page.keys.at(-1);
          if (!page.more) break;
          s.cursor = { ...s.cursor, unit: u, ...(after ? { after } : {}) };
          if (!budgetLeft(deps)) return false;
        }
      }
      // The unit is done: the checkpoint names it, without a position inside it.
      unit = u;
      after = undefined;
      s.cursor = { ...s.cursor, unit: u };
      delete s.cursor.after;
      if (!budgetLeft(deps)) return false;
    }
    units = undefined;
  }
}

/** The occurrence enumerated must be the one the decision names, on the day it names. */
function checkNamed(key: string, decision: Decision, objectKey: string) {
  const named = evidenceKeys.occurrence(
    decision.sourceId,
    decision.receivedAt,
    decision.observationId,
    decision.instance,
  );
  if (named !== objectKey)
    throw new StopRun(
      `${decisionArchive(key)} names the occurrence archive ${keyRef(named)}, not ${keyRef(objectKey)} where it was found`,
    );
}

/** An occurrence archive, named by reference only. */
const occurrenceArchive = (key: string) => `an occurrence archive (${keyRef(key)})`;

/**
 * Run `each` over the decided occurrences of this shard's units, each decision verified against
 * its evidence; an occurrence without a decision is undecided, and skipped. With `counting`,
 * undecided occurrences are counted and the decision archive listing is counted too.
 */
async function overDecidedOccurrences(
  deps: RebuildDeps,
  run: RunState,
  s: ShardState,
  each: (key: string, decision: Decision, occurrence: Occurrence) => Promise<void>,
  counting = false,
): Promise<boolean> {
  return overOccurrences(
    deps,
    run,
    s,
    async (objectKey, key) => {
      const r = await deps.store.readObject(key);
      if (r.kind === 'missing') {
        if (counting) bump(s, 'undecided');
        return;
      }
      if (r.kind !== 'found') throw new StopRun(`${decisionArchive(key)} is ${r.kind}`);
      const { decision, occurrence } = await verify(deps, key, r.body);
      checkNamed(key, decision, objectKey);
      await each(key, decision, occurrence);
    },
    { listing: counting, allDays: false },
  );
}

const archiveDecisions: Runner = async (deps, run, s) =>
  overDecidedOccurrences(
    deps,
    run,
    s,
    async (key, decision, occurrence) => {
      bump(s, 'decisions');
      bump(s, decision.kind === 'assigned' ? 'assigned' : 'parked');
      const version = String(occurrence.observation.sourceRegistryVersion);
      if (!s.maxRegistryVersion || byteCompare(version, s.maxRegistryVersion) > 0)
        s.maxRegistryVersion = version;
      if (decision.kind === 'parked') {
        // The review id is a hash of the occurrence, so it carries nothing of it.
        const { pk, sk, reviewId } = reviewKey(decision);
        if (!(await deps.store.reviewExists({ pk, sk })))
          report(
            s,
            'missing-review',
            `${decisionArchive(key)} is parked, but review ${reviewId} is absent`,
          );
      }
    },
    true,
  );

/**
 * Every decision found through its occurrence, and every decision archive listed: the counts
 * must agree, or a decision archive has no occurrence archive (its identity cannot be applied
 * without its evidence). The registry pointer must be at or after every frozen registry version
 * the evidence names.
 */
const archiveDecisionsEnd: PhaseEnd = (run, shards) => {
  const listed = run.counts.decisionsListed ?? 0;
  const found = run.counts.decisions ?? 0;
  if (listed !== found)
    throw new StopRun(
      `${listed} decision archives are listed but ${found} were found through their occurrence archives; a decision's evidence is missing or misplaced`,
    );
  for (const s of shards)
    if (
      s.maxRegistryVersion &&
      (!run.maxRegistryVersion || byteCompare(s.maxRegistryVersion, run.maxRegistryVersion) > 0)
    )
      run.maxRegistryVersion = s.maxRegistryVersion;
  if (run.maxRegistryVersion && byteCompare(run.maxRegistryVersion, run.registryVersion!) > 0)
    throw new StopRun(
      `the source registry is at ${run.registryVersion}, before version ${run.maxRegistryVersion} that the evidence names` +
        (run.mode === 'restore'
          ? '; the control copy is behind the evidence, so choose a later recovery point'
          : ''),
    );
};

// ----- Restore phase 2: the evidence pass (ADR-0018 section 5)

/** Epoch seconds of a run's cutoff: an item whose `hotUntil` is later is still hot. */
const cutoffSeconds = (run: RunState) => Math.floor(Date.parse(run.cutoff) / 1000);

/**
 * Put one item into a fresh generation where its key is absent. A key already present is read
 * back: identical content is an earlier attempt's write; anything else stops the restore.
 */
async function restorePut(
  s: ShardState,
  item: RestoreItem,
  put: () => Promise<'written' | 'exists'>,
  read: () => Promise<RestoreItem | undefined>,
) {
  if ((await put()) === 'written') return;
  const there = await read();
  if (!there || canonicalJson(there) !== canonicalJson(item))
    throw new StopRun(`an item (${keyRef(item)}) already holds different content`);
  bump(s, 'alreadyWritten');
}

/**
 * One pass over every occurrence archive. Each is validated at its frozen rules, with ingestion's
 * identifier checks, and its decision read at the deterministic key; then the occurrence's items
 * go back into the fresh observations table: its hot item while it is still hot, its to-do when
 * it is undecided, and its decision item while the decision is still hot; and a parked decision's
 * review into the fresh control copy when the copy lacks it. Ingestion is paused, so an
 * occurrence received after the run began means the freeze did not hold, and stops the restore.
 */
const evidence: Runner = async (deps, run, s) => {
  const restore = deps.restore!;
  const cutoff = cutoffSeconds(run);
  const observationsPut = (item: RestoreItem, occ: OccurrenceId) =>
    restorePut(
      s,
      item,
      () => restore.store.putObservationsItem(measured(item), occ),
      () => restore.store.getObservationsItem({ pk: item.pk, sk: item.sk }),
    );
  return overOccurrences(
    deps,
    run,
    s,
    async (objectKey, decisionKey) => {
      // Both archives are read at once; the decision is only looked at once the occurrence passed.
      // Every way out waits for the decision read first, so its request is in the checkpoint too.
      const decisionRead = deps.store.readObject(decisionKey).then(
        (object) => ({ object }),
        (error: unknown) => ({ error }),
      );
      let read: Awaited<ReturnType<typeof readArchivedOccurrence>>;
      try {
        read = await readArchivedOccurrence(deps.store, objectKey);
      } catch (err) {
        await decisionRead;
        if (err instanceof ValidationFailure)
          throw new StopRun(
            `${occurrenceArchive(objectKey)} is unusable: ${err.message}. If it names a schema revision or registry version the control copy lacks, choose a later recovery point`,
          );
        throw err;
      }
      const { occ, occurrence } = read;
      const decided = await decisionRead;
      if (byteCompare(occurrence.receivedAt.slice(0, 23), run.cutoff.slice(0, 23)) > 0)
        throw new StopRun(
          `${occurrenceArchive(objectKey)} was received after the restore began; ingestion was not paused`,
        );
      if ('error' in decided) throw decided.error;
      const r = decided.object;
      if (r.kind !== 'found' && r.kind !== 'missing')
        throw new StopRun(`${decisionArchive(decisionKey)} is ${r.kind}`);
      let decision: Decision | undefined;
      let archived: unknown;
      if (r.kind === 'found') {
        ({ decision, parsed: archived } = parseDecision(decisionKey, r.body));
        checkNamed(decisionKey, decision, objectKey);
        if (evidenceDigestOf(occurrence) !== decision.evidenceDigest)
          throw new StopRun(
            `the evidence of ${decisionArchive(decisionKey)} does not match its decision's digest`,
          );
      }
      bump(s, 'occurrences');
      const version = String(occurrence.observation.sourceRegistryVersion);
      if (!s.maxRegistryVersion || byteCompare(version, s.maxRegistryVersion) > 0)
        s.maxRegistryVersion = version;
      const revision = Number(occurrence.observation.schemaRevision);
      if (s.maxSchemaRevision === undefined || revision > s.maxSchemaRevision)
        s.maxSchemaRevision = revision;
      const obs = occurrence.observation;
      if (occurrence.hotUntil > cutoff) {
        // The item exactly as ingestion wrote it, marked archived: its object exists.
        await observationsPut(
          {
            ...observationKeys.observation(occ.sourceId, occ.observationId),
            sourceId: occ.sourceId,
            observationId: occ.observationId,
            observedAt: obs.observedAt,
            receivedAt: occurrence.receivedAt,
            assetType: obs.assetType,
            instance: occ.instance,
            hotUntil: occurrence.hotUntil,
            observation: obs,
            archivedAt: run.cutoff,
            ttl: occurrence.hotUntil,
          },
          occ,
        );
        bump(s, 'hotItems');
      }
      if (!decision) {
        await observationsPut(
          {
            ...observationKeys.todo(occ.sourceId, occ.observationId, occ.instance),
            receivedAt: occurrence.receivedAt,
            archivePending: todoShard(occ.sourceId, occ.observationId, occ.instance),
          },
          occ,
        );
        bump(s, 'undecided');
        return;
      }
      bump(s, 'decisions');
      bump(s, decision.kind === 'assigned' ? 'assigned' : 'parked');
      if (decision.hotUntil > cutoff) {
        await observationsPut(
          {
            ...processingKeys.decision(occ),
            receivedAt: decision.receivedAt,
            // The decision exactly as archived, which is exactly as it committed.
            decision: archived,
            archivedAt: run.cutoff,
            ttl: decision.hotUntil,
          },
          occ,
        );
        bump(s, 'decisionItems');
      }
      if (decision.kind === 'parked') {
        const { pk, sk, reviewId } = reviewKey(decision);
        // A review in the control copy, whatever its state, is the review: it is kept.
        if (await restore.store.getControlItem({ pk, sk })) return;
        const review: RestoreItem = {
          pk,
          sk,
          kind: 'review',
          reviewId,
          status: 'open',
          createdAt: decision.decidedAt,
          updatedAt: decision.decidedAt,
          occurrence: {
            sourceId: occ.sourceId,
            observationId: occ.observationId,
            instance: occ.instance,
            receivedAt: decision.receivedAt,
          },
          parked: decision.parked,
        };
        await restorePut(
          s,
          review,
          () => restore.store.putReview(measured(review)),
          () => restore.store.getControlItem({ pk, sk }),
        );
        bump(s, 'reviewsWritten');
      }
    },
    { listing: true, allDays: true },
  );
};

/**
 * The evidence pass's closing checks: the repair's (every decision found, the registry at or after
 * every version the evidence names), and the active schema at or after every revision the
 * evidence names, since a control copy behind the evidence would publish under older rules.
 */
const evidenceEnd: PhaseEnd = async (run, shards) => {
  await archiveDecisionsEnd(run, shards);
  for (const s of shards)
    if (
      s.maxSchemaRevision !== undefined &&
      (run.maxSchemaRevision === undefined || s.maxSchemaRevision > run.maxSchemaRevision)
    )
      run.maxSchemaRevision = s.maxSchemaRevision;
  if (run.maxSchemaRevision !== undefined && run.maxSchemaRevision > Number(run.schemaRevision))
    throw new StopRun(
      `the active schema is revision ${run.schemaRevision}, before revision ${run.maxSchemaRevision} that the evidence names; the control copy is behind the evidence, so choose a later recovery point`,
    );
};

// ----- Restore phase 5: verify

/**
 * Scan this shard's segment of the fresh observations table, now live: no to-do may have a
 * decision item. To-dos received up to the cutoff are the restore's own (ingestion was paused
 * until after it), and are counted apart from those ingested since. Shard 0 also confirms the
 * pointers are still the ones the run started with.
 */
const verifyRestore: Runner = async (deps, run, s) => {
  if (s.shard === 0 && !s.cursor) {
    const now = await deps.store.getPointers();
    if (now?.schemaRevision !== run.schemaRevision || now?.registryVersion !== run.registryVersion)
      throw new StopRun('the active schema or source registry changed during the restore');
  }
  let cursor = s.cursor?.scan as Cursor | undefined;
  do {
    const page = await deps.store.scanObservations(cursor, { segment: s.shard, of: run.shards });
    await inParallel(page.items, IN_FLIGHT, async (item) => {
      if (item.pk.startsWith('DECAUTO#')) bump(s, 'verifiedDecisionItems');
      else if (item.pk.startsWith('TODO#')) {
        const restored =
          typeof item.receivedAt === 'string' &&
          byteCompare(item.receivedAt.slice(0, 23), run.cutoff.slice(0, 23)) <= 0;
        bump(s, restored ? 'verifiedTodos' : 'newTodos');
        if (restored) await checkRestoredTodo(deps, item.pk, item.sk, item.receivedAt as string);
        const key = { pk: `DECAUTO#${item.pk.slice('TODO#'.length)}`, sk: item.sk };
        if (await deps.store.decisionItemExists(key))
          throw new StopRun(`a to-do (${keyRef(item)}) has an occurrence with a decision`);
      }
    });
    cursor = page.cursor;
    s.cursor = cursor ? { scan: cursor } : { scanned: true };
    if (cursor && !budgetLeft(deps)) return false;
  } while (cursor);
  return true;
};

/** A key component back from its encoding, which escapes only `%` and `#`. */
const decodeComponent = (v: string) => v.replace(/%2[35]/g, (m) => (m === '%23' ? '#' : '%'));

/**
 * A to-do received before the cutoff must be one the restore wrote: its occurrence's archive is
 * in the evidence and its decision's is not. With the count equal to the undecided occurrences,
 * whose to-do keys are distinct, this makes the to-dos exactly the undecided occurrences.
 */
async function checkRestoredTodo(deps: RebuildDeps, pk: string, sk: string, receivedAt: string) {
  const todo = `a to-do (${keyRef({ pk, sk })})`;
  const parts = pk.slice('TODO#'.length).split('#');
  if (parts.length !== 2) throw new StopRun(`${todo} is not at a to-do key`);
  const occ = {
    sourceId: decodeComponent(parts[0]!),
    observationId: decodeComponent(parts[1]!),
    instance: sk,
  };
  const decision = await deps.store.readObject(decisionObjectKey(occ));
  if (decision.kind !== 'missing')
    throw new StopRun(`${todo} has a decision archive that is ${decision.kind}`);
  const key = evidenceKeys.occurrence(occ.sourceId, receivedAt, occ.observationId, occ.instance);
  const evidence = await deps.store.readObject(key);
  if (evidence.kind !== 'found')
    throw new StopRun(
      `${todo} has an occurrence archive (${keyRef(key)}) that is ${evidence.kind}`,
    );
  // The archive's own receivedAt, not only its day, is the to-do's: a to-do moved back past the
  // cutoff cannot stand in for a restored one.
  let archived: unknown;
  try {
    archived = (JSON.parse(evidence.body) as { receivedAt?: unknown }).receivedAt;
  } catch {
    archived = undefined;
  }
  if (archived !== receivedAt)
    throw new StopRun(
      `${todo} was not restored: its receivedAt differs from its occurrence archive`,
    );
}

/**
 * Every occurrence ends with exactly one of a decision or a to-do: exactly the to-dos the restore
 * wrote are there (each was checked against the evidence as one undecided occurrence's, and the
 * count matches), and no decision item is there that the restore did not write. A
 * decision item may have expired since, which is its ordinary end: its decision is in S3. Every
 * assigned decision has its ledger entry, and every asset listed was published.
 */
const verifyEnd: PhaseEnd = (run) => {
  const c = (name: string) => run.counts[name] ?? 0;
  const problems: string[] = [];
  if (c('verifiedTodos') !== c('undecided'))
    problems.push(
      `${c('undecided')} to-dos were written but ${c('verifiedTodos')} received before the restore are there`,
    );
  if (c('verifiedDecisionItems') > c('decisionItems'))
    problems.push(
      `${c('decisionItems')} decision items were written but ${c('verifiedDecisionItems')} are there`,
    );
  if (c('ledgerEntries') !== c('assigned'))
    problems.push(`${c('assigned')} assigned decisions have ${c('ledgerEntries')} ledger entries`);
  const published = c('published') + c('blocked') + c('alreadyPublished');
  if (published !== c('assets'))
    problems.push(`${c('assets')} assets were folded but ${published} were published`);
  if (problems.length) throw new StopRun(`the restore does not verify: ${problems.join('; ')}`);
};

// ----- Phase 5: open reviews have parked decisions (shard 0)

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

function nextMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
}

function previousMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
}

/**
 * Page every `REVIEW#<yyyy-mm>` partition from the month schema revision 1 was activated through
 * the cutoff month, then the month before the activation: ingestion stamps `receivedAt` before it
 * reads the schema, so a request in flight across the first activation can carry that month, and
 * no review can be older. It comes last so a run resumed partway through the check after an
 * upgrade still reaches it. An open review whose occurrence's decision is absent or not parked is
 * an orphan that would otherwise stay available for steward action.
 */
const reviews: Runner = async (deps, run, s) => {
  const last = run.cutoff.slice(0, 7);
  const months: string[] = [];
  for (let m = run.reviewsFrom!; byteCompare(m, last) <= 0; m = nextMonth(m)) months.push(m);
  months.push(previousMonth(run.reviewsFrom!));
  let i = s.cursor ? months.indexOf(s.cursor.month as string) : 0;
  if (i < 0)
    throw new Error(
      `the review check's position ${String(s.cursor?.month)} is not a month it walks`,
    );
  let cursor = s.cursor?.page as Cursor | undefined;
  while (i < months.length) {
    const page = await deps.store.listReviews(months[i]!, cursor);
    for (const item of page.items) {
      if (item.status !== 'open') continue;
      bump(s, 'openReviews');
      let occ: OccurrenceId;
      const review = `an open review in REVIEW#${months[i]} (${reviewRef(item)})`;
      try {
        occ = occurrenceOf(item.occurrence);
      } catch {
        report(s, 'orphaned-review', `${review} names no occurrence`);
        continue;
      }
      const r = await deps.store.readObject(decisionObjectKey(occ));
      let parked = false;
      if (r.kind === 'found') {
        try {
          parked = validateDecision(JSON.parse(r.body), occ).kind === 'parked';
        } catch {
          parked = false;
        }
      }
      if (!parked)
        report(
          s,
          'orphaned-review',
          `${review}: its occurrence's decision is ${r.kind === 'found' ? 'not parked' : 'absent'}`,
        );
    }
    cursor = page.cursor;
    if (!cursor) i++;
    if (i === months.length) break;
    s.cursor = { month: months[i], ...(cursor ? { page: cursor } : {}) };
    if (!budgetLeft(deps)) return false;
  }
  s.reviewsCheckedFrom = months[months.length - 1];
  return true;
};

/**
 * A review listed from the table: its id (`R` and 32 hex digits of a hash, which carries nothing
 * of the occurrence) only when its whole key is the one its own occurrence and arrival time give
 * it, so a damaged row that merely ends in another review's id is never reported as that review;
 * otherwise a reference to its key.
 */
function reviewRef(item: ReviewItem): string {
  const receivedAt = (item.occurrence as { receivedAt?: unknown } | null | undefined)?.receivedAt;
  try {
    // A real arrival time only, a real calendar date included: a copied row can carry the same
    // made-up text in both places.
    if (
      typeof receivedAt === 'string' &&
      RECEIVED_AT.test(receivedAt) &&
      isValidDateTime(receivedAt)
    ) {
      const expected = reviewKey({ ...occurrenceOf(item.occurrence), receivedAt });
      if (expected.pk === item.pk && expected.sk === item.sk) return `review ${expected.reviewId}`;
    }
  } catch {
    // It names no occurrence: a reference.
  }
  return keyRef(item);
}

const reviewsEnd: PhaseEnd = (run, shards) => {
  run.reviewsCheckedFrom = shards[0]!.reviewsCheckedFrom;
};

/** A repair run that finished its review check before an upgrade says what it did not check. */
const publishEnd: PhaseEnd = (run) => {
  if (run.mode === 'restore' || run.reviewsCheckedFrom) return;
  run.reportCount++;
  if (run.reports.length < MAX_REPORTS)
    run.reports.push({
      kind: 'unchecked-reviews',
      detail: `REVIEW#${previousMonth(run.reviewsFrom!)} was not checked: this run finished its review check before an upgrade added that month; start a new run to check it`,
    });
};

// ----- Phase 6: identity

/**
 * Merge one identifier's raw spelling into its holder, by compare-and-swap on what was read, so
 * two shards meeting on one claim or lookup both land. The original decisions were mutually
 * consistent, so a claim held by another asset can only be corruption, and stops.
 */
async function mergeHolder(
  deps: RebuildDeps,
  key: { pk: string; sk: string },
  assetId: string,
  raw: string,
  claim: boolean,
) {
  for (let attempt = 0; attempt < HOLDER_ATTEMPTS; attempt++) {
    const held = await deps.store.getHolder(key);
    if (claim && held && held.assetId !== assetId)
      throw new StopRun(
        `an identifier claim (${keyRef(key)}) is held by ${isUlid(held.assetId) ? held.assetId : 'another asset'} and claimed by ${assetId}`,
      );
    const merged = mergeRaws(held, raw, MAX_RAW_SPELLINGS);
    if (held && !merged.changed) return;
    const next: HolderRecord = {
      assetId,
      raws: merged.raws,
      ...(merged.rawOverflow ? { rawOverflow: true as const } : {}),
      ...(claim ? { version: 1 } : {}),
    };
    if ((await deps.store.putHolder(key, next, held)) === 'ok') return;
  }
  throw new Error(`an identifier holder (${keyRef(key)}) kept changing; retry the invocation`);
}

/**
 * For each assigned decision, its identity effects: the head's type, the ledger entry, the claims
 * and lookups as set merges of raw spellings, and the type listing.
 */
const identity: Runner = async (deps, run, s) => {
  const { store } = deps;
  const types = new Set(s.assetTypes ?? []);
  const finished = await overDecidedOccurrences(deps, run, s, async (_key, d, occurrence) => {
    if (d.kind !== 'assigned') return;
    const assetType = occurrence.observation.assetType;
    if ((await store.ensureHead(d.assetId, assetType)) === 'type-conflict')
      throw new StopRun(`asset ${d.assetId} is assigned observations of two asset types`);
    const occ = { sourceId: d.sourceId, observationId: d.observationId, instance: d.instance };
    await store.putLedger(d.assetId, {
      sk: processingKeys.ledger(d.assetId, {
        ...occ,
        observedAt: d.observedAt,
        receivedAt: d.receivedAt,
      }).sk,
      occurrence: { ...occ, receivedAt: d.receivedAt, observedAt: d.observedAt },
    });
    for (const identifier of occurrence.observation.identifiers) {
      const idPk = identifierPk(identifier);
      const strong = identifier.strength === 'strong';
      const key = strong ? processingKeys.claim(idPk) : processingKeys.lookup(idPk, d.assetId);
      await mergeHolder(deps, key, d.assetId, identifier.value, strong);
    }
    await store.putTypeListing(assetType, d.assetId);
    types.add(assetType);
    bump(s, 'ledgerEntries');
  });
  s.assetTypes = [...types].sort(byteCompare);
  return finished;
};

const identityEnd: PhaseEnd = (run, shards) => {
  const types = new Set(run.assetTypes);
  for (const s of shards) for (const t of s.assetTypes ?? []) types.add(t);
  run.assetTypes = [...types].sort(byteCompare);
};

// ----- Enumeration of the target's assets, for the views and publish phases

interface AssetPosition {
  typeIndex: number;
  page?: Cursor;
  /** Assets of the current page already done. */
  doneInPage: number;
}

/**
 * The asset id a type listing entry holds, checked before anything uses or saves it: a ULID,
 * filed under the key that names it. A damaged entry stops the run, named only by reference.
 */
function listedAssetId(entry: TypeListingEntry): string {
  const { assetId } = entry;
  if (typeof assetId !== 'string' || !isUlid(assetId) || entry.sk !== `ASSET#${assetId}`)
    throw new StopRun(`a type listing entry (${keyRef(entry)}) does not name a valid asset id`);
  return assetId;
}

/**
 * Run `each` over this shard's assets of the target (by the hash of the asset id), type by type,
 * from the checkpoint. `each` returns false to stop for the budget, with its own progress saved in
 * `s.cursor.asset`; the asset is then resumed first next time.
 */
async function overAssets(
  deps: RebuildDeps,
  run: RunState,
  s: ShardState,
  each: (assetId: string, assetType: string) => Promise<boolean>,
): Promise<boolean> {
  const pos: AssetPosition = (s.cursor?.pos as AssetPosition | undefined) ?? {
    typeIndex: 0,
    doneInPage: 0,
  };
  while (pos.typeIndex < run.assetTypes.length) {
    const assetType = run.assetTypes[pos.typeIndex]!;
    const page = await deps.store.listTypeAssets(assetType, pos.page);
    const entries = page.entries;
    for (let i = pos.doneInPage; i < entries.length; i++) {
      const assetId = listedAssetId(entries[i]!);
      if (ownerOf(assetId, run.shards) !== s.shard) continue;
      s.cursor = { ...s.cursor, pos: { ...pos, doneInPage: i } };
      if (!budgetLeft(deps)) return false;
      if (!(await each(assetId, assetType))) return false;
      delete s.cursor!.asset;
    }
    if (page.cursor) {
      pos.page = page.cursor;
    } else {
      pos.typeIndex++;
      delete pos.page;
    }
    pos.doneInPage = 0;
    s.cursor = { pos: { ...pos } };
  }
  return true;
}

// ----- Phase 7: views (with the heads' generations, from counts)

interface FoldProgress {
  assetId: string;
  ledger?: Cursor;
  gens: number;
}

/**
 * Fold an asset's whole ledger directly into its source views, without pending markers. Folding
 * is order-independent, so the result equals the worker's. Generations are housekeeping, numbered
 * in ledger order. The evidence of one page (`LEDGER_PAGE` entries) is loaded, folded and dropped
 * before the next. A long ledger is resumed from its checkpoint, with the views in the table: those
 * written so far, or by an attempt that got further and was lost. Folding an entry again changes
 * nothing, but a view must be whole to be read back, so each is written whole or not at all.
 */
const views: Runner = async (deps, run, s) =>
  overAssets(deps, run, s, async (assetId, assetType) => {
    const { store } = deps;
    const saved = s.cursor?.asset as FoldProgress | undefined;
    const resume = saved?.assetId === assetId ? saved : undefined;
    const byView = new Map<string, SourceView>();
    if (resume) for (const v of await store.getAllViews(assetId)) byView.set(v.sourceId, v);
    let gens = resume?.gens ?? 0;
    let cursor = resume?.ledger;
    do {
      const page = await store.queryLedger(assetId, cursor);
      // Evidence is read in parallel; folding stays in ledger order.
      const loaded = new Map<string, { decision: Decision; occurrence: Occurrence }>();
      await inParallel(page.entries, IN_FLIGHT, async (entry) => {
        const o = entry.occurrence;
        const occ = { sourceId: o.sourceId, observationId: o.observationId, instance: o.instance };
        loaded.set(entry.sk, await verifiedDecision(deps, decisionObjectKey(occ)));
      });
      for (const entry of page.entries) {
        gens++;
        if (entry.gen !== gens) await store.setLedgerGen(assetId, entry.sk, gens);
        foldEntry(assetId, byView, entry, loaded.get(entry.sk)!);
      }
      cursor = page.cursor;
      if (cursor && !budgetLeft(deps)) {
        for (const v of byView.values()) await store.putView(assetId, v);
        s.cursor = { ...s.cursor, asset: { assetId, ledger: cursor, gens } };
        return false;
      }
    } while (cursor);
    for (const v of byView.values()) await store.putView(assetId, v);
    await store.putHead({
      assetId,
      assetType,
      headShard: shardOf('H', assetId),
      sources: [...byView.keys()].sort(byteCompare),
      assignGen: gens,
    });
    bump(s, 'assets');
    return true;
  });

/**
 * Fold one ledger entry. Its evidence was loaded again, possibly from the archive if the hot item
 * expired since it was verified, so it went through the same check: its decision's archive,
 * assigning this asset, and that decision's evidence digest.
 */
function foldEntry(
  assetId: string,
  byView: Map<string, SourceView>,
  entry: LedgerEntry,
  { decision, occurrence }: { decision: Decision; occurrence: Occurrence },
) {
  if (decision.kind !== 'assigned' || decision.assetId !== assetId)
    throw new StopRun(
      `a ledger entry (${keyRef({ pk: `ASSET#${assetId}`, sk: entry.sk })}) of ${assetId} has no decision assigning it there`,
    );
  const o = entry.occurrence;
  let view = byView.get(o.sourceId);
  if (!view) {
    view = emptyView(o.sourceId);
    byView.set(o.sourceId, view);
  }
  applyOccurrence(view, occurrence);
}

// ----- Phase 8: belief history (repair only)

interface HistoryProgress {
  assetId: string;
  cursor?: Cursor;
  top: number;
}

/**
 * Copy every change-log entry of each asset from the live table into the target, unchanged, and
 * set the head's merge generation to the highest copied, so the publish and every later merge
 * append after it. Copies are idempotent, so a resumed asset repeats them harmlessly; a long
 * history is resumed from its checkpoint.
 */
const history: Runner = async (deps, run, s) =>
  overAssets(deps, run, s, async (assetId) => {
    const { store } = deps;
    const saved = s.cursor?.asset as HistoryProgress | undefined;
    const resume = saved?.assetId === assetId ? saved : undefined;
    let top = resume?.top ?? 0;
    let cursor = resume?.cursor;
    do {
      const page = await store.queryLiveChanges(assetId, cursor);
      for (const item of page.items) {
        const gen = item.mergeGen;
        if (item.pk !== `CHANGE#${assetId}` || !Number.isSafeInteger(gen) || (gen as number) < 1)
          throw new StopRun(`a change-log item (${keyRef(item)}) of ${assetId} is malformed`);
        // History is never overwritten: a taken key must already hold exactly this item (a
        // resumed page copying it again), or the run stops.
        if ((await store.putChange(item)) === 'exists') {
          const there = await store.getChange(item);
          if (!there || canonicalJson(there) !== canonicalJson(item))
            throw new StopRun(
              `a change-log item (${keyRef(item)}) already holds something else in the target`,
            );
        }
        top = Math.max(top, gen as number);
      }
      bump(s, 'historyItems', page.items.length);
      cursor = page.cursor;
      if (cursor && !budgetLeft(deps)) {
        s.cursor = { ...s.cursor, asset: { assetId, cursor, top } };
        return false;
      }
    } while (cursor);
    if (top > 0) {
      await store.setMergeGen(assetId, top);
      bump(s, 'historyAssets');
    }
    return true;
  });

// ----- Phase 9: publish

/**
 * Merge every asset under the active rules and publish its current record (or blocked
 * envelope), once: the head records `rebuiltBy = runId`, and a reread that finds it means the
 * publish already happened.
 */
const publish: Runner = async (deps, run, s) => {
  const { store } = deps;
  const schema = await activeSchema(deps, run.schemaRevision!);
  if (!schema) throw new StopRun("the run's schema revision is missing");
  const pointers = { schemaRevision: run.schemaRevision!, registryVersion: run.registryVersion! };
  // Neither message repeats the record's own text: damaged, it could hold any value.
  const targetKey = targetKeyOf(pointers.schemaRevision, pointers.registryVersion);
  if (run.targetKey !== targetKey)
    throw new StopRun(
      `the run did not begin under the rules this deployment merges under (${MERGE_ENGINE_VERSION})`,
    );
  return overAssets(deps, run, s, async (assetId, assetType) => {
    const head = await store.getHead(assetId);
    if (!head) throw new StopRun(`asset ${assetId} is listed but has no head`);
    if (head.rebuiltBy === run.runId) {
      // Published by an earlier invocation whose response was lost.
      bump(s, 'alreadyPublished');
      return true;
    }
    const assetViews = await store.getAllViews(assetId);
    const registrations = new Map();
    for (const v of assetViews) {
      const r = await store.getRegistration(v.sourceId, pointers.registryVersion);
      if (!r)
        throw new StopRun(
          `source ${v.sourceId} has no registration at registry version ${pointers.registryVersion}`,
        );
      registrations.set(v.sourceId, r);
    }
    const record = mergeRecord({
      assetId,
      assetType,
      views: assetViews,
      schema,
      registryVersion: pointers.registryVersion,
      registrations,
    });
    const bytes = estimateItemBytes({ pk: `ASSET#${assetId}`, sk: 'CURRENT', ...record });
    const blocked = bytes > MAX_CURRENT_RECORD_BYTES;
    const current = blocked ? blockedEnvelope(record, bytes) : record;
    // The run's own history entry, one above the copied history: a repair's diff against the
    // live record (what the rebuild changed), a restore's the first entry of the asset's history.
    const restore = run.mode === 'restore';
    const mergeGen = head.mergeGen + 1;
    const changes = changeItems(
      {
        assetId,
        mergeGen,
        kind: restore ? 'restore' : 'rebuild',
        at: deps.now().toISOString(),
        runId: run.runId,
      },
      restore ? undefined : await store.getLiveCurrent(assetId),
      current,
    );
    const plan = {
      assetId,
      runId: run.runId,
      mergeGen,
      changes,
      state: { viewsVersion: head.viewsVersion, foldedGen: head.assignGen, targetKey },
      blocked,
      current,
      pointers,
      // The same entries the worker's merge writes for this record (field-index.ts).
      index: indexItems(current, schema.compiled),
    };
    // Every shard's publish checks the same two pointers, so publishes at the same moment can
    // cancel each other; that is contention, retried, never a refusal.
    let result = await store.publish(plan);
    for (let attempt = 1; result === 'contended'; attempt++) {
      if (attempt > PUBLISH_ATTEMPTS)
        throw new Error(`asset ${assetId} kept meeting other publishes; retry the invocation`);
      await (deps.sleep ?? sleep)(Math.min(1000, 20 * 2 ** attempt) + Math.random() * 20);
      result = await store.publish(plan);
    }
    if (result === 'conflict') {
      const again = await store.getHead(assetId);
      if (again?.rebuiltBy !== run.runId) {
        const now = await store.getPointers();
        if (
          now?.schemaRevision !== pointers.schemaRevision ||
          now?.registryVersion !== pointers.registryVersion
        )
          throw new StopRun('the active schema or source registry changed during the rebuild');
        throw new StopRun(`asset ${assetId} refused its publish`);
      }
    }
    bump(s, blocked ? 'blocked' : 'published');
    return true;
  });
};

const PHASE_RUNNERS: Record<WorkPhase, Runner> = {
  config,
  'table-decisions': tableDecisions,
  'archive-decisions': archiveDecisions,
  reviews,
  evidence,
  identity,
  views,
  history,
  publish,
  verify: verifyRestore,
};

const PHASE_ENDS: Partial<Record<WorkPhase, PhaseEnd>> = {
  config: configEnd,
  'archive-decisions': archiveDecisionsEnd,
  reviews: reviewsEnd,
  evidence: evidenceEnd,
  identity: identityEnd,
  publish: publishEnd,
  verify: verifyEnd,
};
