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
 * Not in this version, by design, because the pieces they rebuild do not exist yet: steward
 * decisions (Phase 3), belief history (the change log, section 8), findings, the `MERGEENGINE`
 * marker, and the schema compatibility check of section 5. Guards are not written: an absent
 * guard reads as generation 0, which the worker handles, and guard counters are housekeeping.
 */
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '@muster/shared';
import type { Logger } from '../logging.js';
import { evidenceKeys } from '../keys.js';
import { estimateItemBytes } from '../store/item-size.js';
import { evidenceDigestOf } from '../processing/decide.js';
import {
  decisionObjectKey,
  identifierPk,
  processingKeys,
  reviewKey,
  shardOf,
  type OccurrenceId,
} from '../processing/keys.js';
import { loadOccurrence } from '../processing/load.js';
import { blockedEnvelope, mergeRecord, targetKeyOf } from '../processing/merge.js';
import {
  MAX_CURRENT_RECORD_BYTES,
  MAX_RAW_SPELLINGS,
  type Decision,
  type HolderRecord,
  type Occurrence,
  type SourceView,
} from '../processing/model.js';
import { byteCompare, mergeRaws } from '../processing/resolve.js';
import { validateDecision, ValidationFailure } from '../processing/validate.js';
import { applyOccurrence, emptyView } from '../processing/views.js';
import type { Cursor, LedgerEntry, RebuildStore } from './ports.js';

export const PHASES = [
  'config',
  'table-decisions',
  'archive-decisions',
  'reviews',
  'identity',
  'views',
  'publish',
  'done',
] as const;
export type Phase = (typeof PHASES)[number];
type WorkPhase = Exclude<Phase, 'done'>;

/** Phases every shard works on; the others run on shard 0 alone. */
const SHARDED = new Set<Phase>([
  'table-decisions',
  'archive-decisions',
  'identity',
  'views',
  'publish',
]);

export interface Report {
  kind: 'missing-review' | 'orphaned-review' | 'todo-with-decision';
  detail: string;
}

/** The run's checkpoint, kept in the control table as `REBUILD#<runId>` / `RUN`. */
export interface RunState {
  runId: string;
  targetTable: string;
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
  /** Month of schema revision 1's activation: no review can be older. */
  reviewsFrom?: string;
  /** Asset types the identity phase listed: the views and publish phases enumerate exactly these. */
  assetTypes: string[];
  /** The latest frozen registry version any occurrence names. */
  maxRegistryVersion?: string;
  counts: Record<string, number>;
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
  reports: Report[];
  reportCount: number;
  /** Configuration: what shard 0 read, for the run to take when the phase ends. */
  config?: { schemaRevision: string; registryVersion: string; reviewsFrom: string };
  /** Identity: the asset types this shard listed. */
  assetTypes?: string[];
  /** Archive decisions: the latest frozen registry version its occurrences name. */
  maxRegistryVersion?: string;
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
}

export interface RebuildRequest {
  action: 'start' | 'continue' | 'status';
  runId: string;
  /** The shard this invocation works as, 0 to shards - 1. Defaults to 0. */
  shard?: number;
}

export interface RunSummary {
  runId: string;
  targetTable: string;
  shards: number;
  phase: Phase;
  done: boolean;
  /** This shard has finished its part of the current phase and waits for the others. */
  shardFinished?: boolean;
  /** Another invocation of this shard is running; this one did nothing. */
  busy?: boolean;
  stopped?: { phase: Phase; reason: string; shard?: number };
  counts: Record<string, number>;
  reports: Report[];
  reportCount: number;
}

/** Stop working when less than this is left, so the checkpoint always lands. */
export const RESERVE_MS = 3 * 60_000;
/** Archive keys read per page. */
export const KEYS_PER_PAGE = 100;
/** Requests one shard keeps in flight (ADR-0018 section 8). */
export const IN_FLIGHT = 16;
/** Reports kept in a checkpoint; the count goes on. */
export const MAX_REPORTS = 50;
/** Most shards a run may have (rebuild.shards). */
export const MAX_SHARDS = 256;
/** Attempts at one contended publish before the invocation fails and is retried. */
const PUBLISH_ATTEMPTS = 10;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Attempts at one identifier's compare-and-swap before the invocation fails and is retried. */
const HOLDER_ATTEMPTS = 20;
/** The unit holding the decision archive listing, whose count proves every decision was found. */
const DECISION_LISTING = 'decisions/auto/';
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Ends the run for an operator. */
export class StopRun extends Error {}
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
  const existing = await deps.store.getRun(req.runId);
  let run: RunState;
  if (req.action === 'start') {
    if (existing !== undefined) throw new Error(`run ${req.runId} already exists; continue it`);
    if (shard !== 0) throw new Error('a run is started by shard 0');
    const now = deps.now().toISOString();
    run = {
      runId: req.runId,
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
    await deps.store.putRun(run.runId, run as unknown as Record<string, unknown>);
  } else {
    if (existing === undefined) throw new Error(`run ${req.runId} does not exist`);
    run = checkRun(existing, req.runId);
    if (run.targetTable !== deps.targetTable)
      throw new Error(
        `run ${req.runId} fills ${run.targetTable}, but this deployment's target is ${deps.targetTable}`,
      );
    if (run.shards !== deps.shards)
      throw new Error(
        `run ${req.runId} has ${run.shards} shards, but this deployment runs ${deps.shards}`,
      );
  }
  if (req.action === 'status' || run.stopped || run.phase === 'done') return summary(run);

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
    return { ...summary(run), busy: true };
  }
  let state = saved;
  try {
    // The run as it is now that the shard is held: another shard may have moved it meanwhile.
    run = checkRun(await deps.store.getRun(run.runId), run.runId);
    state = shardFor(saved, run);
    if (state !== saved) await write(state, false);
    while (run.phase !== 'done' && !run.stopped && deps.remainingMs() > RESERVE_MS) {
      if (!state.finished) {
        const phase = run.phase as WorkPhase;
        const mine = SHARDED.has(phase) || shard === 0;
        const finished = mine ? await PHASE_RUNNERS[phase](deps, run, state) : true;
        if (finished) {
          state.finished = true;
          delete state.cursor;
          log.info('shard finished its part', { phase, counts: state.counts });
        }
        await write(state, false);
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
      return { ...summary(run), busy: true };
    }
    if (!(err instanceof StopRun)) {
      // A failed invocation releases the shard too, so the retry need not wait for the lease.
      await release();
      throw err;
    }
    log.error('rebuild stopped for an operator', { phase: run.phase, reason: err.message });
    run = await stop(deps, run.runId, { phase: run.phase, reason: err.message, shard });
  }
  await release();
  return {
    ...summary(run),
    ...(run.phase !== 'done' && !run.stopped ? { shardFinished: saved.finished } : {}),
  };
}

function summary(r: RunState): RunSummary {
  return {
    runId: r.runId,
    targetTable: r.targetTable,
    shards: r.shards,
    phase: r.phase,
    done: r.phase === 'done',
    ...(r.stopped ? { stopped: r.stopped } : {}),
    counts: r.counts,
    reports: r.reports,
    reportCount: r.reportCount,
  };
}

/** The checkpoints are this module's own items, but they are still read back with care. */
function checkRun(raw: unknown, runId: string): RunState {
  const s = raw as Partial<RunState>;
  if (
    typeof raw !== 'object' ||
    raw === null ||
    s.runId !== runId ||
    typeof s.targetTable !== 'string' ||
    typeof s.cutoff !== 'string' ||
    !Number.isInteger(s.shards) ||
    !PHASES.includes(s.phase as Phase) ||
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
    !PHASES.includes(s.phase as Phase) ||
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
  for (const s of shards) {
    for (const [k, v] of Object.entries(s.counts)) run.counts[k] = (run.counts[k] ?? 0) + v;
    run.reportCount += s.reportCount;
    for (const r of s.reports) if (run.reports.length < MAX_REPORTS) run.reports.push(r);
  }
  try {
    await PHASE_ENDS[before]?.(run, shards);
    run.phase = PHASES[PHASES.indexOf(before) + 1]!;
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

const config: Runner = async (deps, _run, s) => {
  const pointers = await deps.store.getPointers();
  if (!pointers) throw new StopRun('the active schema or source registry pointer is missing');
  if (!(await deps.store.getSchemaRevision(pointers.schemaRevision)))
    throw new StopRun(`the active schema revision ${pointers.schemaRevision} is missing`);
  const first = await deps.store.schemaActivatedAt(1);
  if (!first) throw new StopRun('schema revision 1 is missing, so reviews cannot be bounded');
  s.config = { ...pointers, reviewsFrom: first.slice(0, 7) };
  return true;
};

const configEnd: PhaseEnd = (run, shards) => {
  const c = shards[0]!.config!;
  run.schemaRevision = c.schemaRevision;
  run.registryVersion = c.registryVersion;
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
          report(s, 'todo-with-decision', `${item.pk} / ${item.sk}`);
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
  let occ: OccurrenceId;
  try {
    occ = occurrenceOf(payload);
    validateDecision(payload, occ);
  } catch (err) {
    throw new StopRun(`table decision ${pk} / ${sk} is invalid: ${(err as Error).message}`);
  }
  const key = processingKeys.decision(occ);
  if (key.pk !== pk || key.sk !== sk)
    throw new StopRun(`table decision ${pk} / ${sk} names a different occurrence`);
  const archived = await deps.store.readObject(decisionObjectKey(occ));
  if (archived.kind === 'missing')
    throw new StopRun(
      `table decision ${pk} / ${sk} has no archive copy; its archive never finished`,
    );
  if (archived.kind !== 'found' || archived.body !== canonicalJson(payload))
    throw new StopRun(`table decision ${pk} / ${sk} differs from its archive copy`);
}

// ----- Phase 2b and 6: every archived decision is valid and matches its evidence

/** Read one archived decision and its occurrence, verifying both, or stop the run. */
async function verifiedDecision(
  deps: RebuildDeps,
  key: string,
): Promise<{ decision: Decision; occurrence: Occurrence }> {
  const r = await deps.store.readObject(key);
  if (r.kind !== 'found') throw new StopRun(`decision archive ${key} is ${r.kind}`);
  return verify(deps, key, r.body);
}

async function verify(
  deps: RebuildDeps,
  key: string,
  body: string,
): Promise<{ decision: Decision; occurrence: Occurrence }> {
  let decision: Decision;
  let occ: OccurrenceId;
  try {
    const parsed: unknown = JSON.parse(body);
    if (canonicalJson(parsed) !== body) throw new ValidationFailure('it is not canonical JSON');
    occ = occurrenceOf(parsed);
    decision = validateDecision(parsed, occ);
  } catch (err) {
    throw new StopRun(`decision archive ${key} is invalid: ${(err as Error).message}`);
  }
  if (decisionObjectKey(occ) !== key)
    throw new StopRun(`decision archive ${key} holds the decision of another occurrence`);
  let occurrence: Occurrence;
  try {
    occurrence = await loadOccurrence(deps.store, occ, decision.receivedAt);
  } catch (err) {
    if (err instanceof ValidationFailure)
      throw new StopRun(`the evidence of ${key} is unusable: ${err.message}`);
    throw err;
  }
  if (evidenceDigestOf(occurrence) !== decision.evidenceDigest)
    throw new StopRun(`the evidence of ${key} does not match its decision's digest`);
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
 * Run `each` over the decided occurrences of this shard's units, a page at a time, from the
 * checkpoint. A unit is one day's occurrence archives of one source
 * (`observations/<date>/<source>/`), owned by one shard; units dated after the cutoff are
 * skipped, since nothing in them was decided before it (ADR-0018 section 8). Each occurrence's
 * decision is read at its deterministic key; an occurrence without one is undecided, and skipped.
 * With `counting`, undecided occurrences are counted and the decision archive listing is one more
 * unit, counted by the shard owning it.
 */
async function overDecidedOccurrences(
  deps: RebuildDeps,
  run: RunState,
  s: ShardState,
  each: (key: string, decision: Decision, occurrence: Occurrence) => Promise<void>,
  counting = false,
): Promise<boolean> {
  if (counting && ownerOf(DECISION_LISTING, run.shards) === s.shard && !s.cursor?.listed) {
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
      if (dayOf(u) <= cutoffDay && ownerOf(u, run.shards) === s.shard) {
        for (;;) {
          const page = await deps.store.listUnitKeys(u, after, KEYS_PER_PAGE);
          await inParallel(page.keys, IN_FLIGHT, async (objectKey) => {
            const key = decisionKeyOfOccurrenceObject(objectKey);
            if (!key) throw new StopRun(`${objectKey} is not an occurrence archive key`);
            const r = await deps.store.readObject(key);
            if (r.kind === 'missing') {
              if (counting) bump(s, 'undecided');
              return;
            }
            if (r.kind !== 'found') throw new StopRun(`decision archive ${key} is ${r.kind}`);
            const { decision, occurrence } = await verify(deps, key, r.body);
            // The occurrence enumerated is the one the decision names, on the day it names.
            const named = evidenceKeys.occurrence(
              decision.sourceId,
              decision.receivedAt,
              decision.observationId,
              decision.instance,
            );
            if (named !== objectKey)
              throw new StopRun(`decision archive ${key} names ${named}, not ${objectKey}`);
            await each(key, decision, occurrence);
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
        const { pk, sk } = reviewKey(decision);
        if (!(await deps.store.reviewExists({ pk, sk })))
          report(s, 'missing-review', `${key}: no review at ${pk} / ${sk}`);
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
      `the source registry is at ${run.registryVersion}, before version ${run.maxRegistryVersion} that the evidence names`,
    );
};

// ----- Phase 5: open reviews have parked decisions (shard 0)

function nextMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
}

/**
 * Page every `REVIEW#<yyyy-mm>` partition from the month schema revision 1 was activated through
 * the cutoff month. An open review whose occurrence's decision is absent or not parked is an
 * orphan that would otherwise stay available for steward action.
 */
const reviews: Runner = async (deps, run, s) => {
  let month = (s.cursor?.month as string | undefined) ?? run.reviewsFrom!;
  let cursor = s.cursor?.page as Cursor | undefined;
  const last = run.cutoff.slice(0, 7);
  while (byteCompare(month, last) <= 0) {
    const page = await deps.store.listReviews(month, cursor);
    for (const item of page.items) {
      if (item.status !== 'open') continue;
      bump(s, 'openReviews');
      let occ: OccurrenceId;
      try {
        occ = occurrenceOf(item.occurrence);
      } catch {
        report(s, 'orphaned-review', `${item.pk} / ${item.sk}: names no occurrence`);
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
          `${item.pk} / ${item.sk}: its occurrence's decision is ${r.kind === 'found' ? 'not parked' : 'absent'}`,
        );
    }
    cursor = page.cursor;
    if (!cursor) month = nextMonth(month);
    s.cursor = { month, ...(cursor ? { page: cursor } : {}) };
    if (!budgetLeft(deps)) return byteCompare(month, last) > 0;
  }
  return true;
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
      throw new StopRun(`${key.pk} is claimed by ${held.assetId} and by ${assetId}`);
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
  throw new Error(`${key.pk} / ${key.sk} kept changing; retry the invocation`);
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
    const ids = page.assetIds;
    for (let i = pos.doneInPage; i < ids.length; i++) {
      if (ownerOf(ids[i]!, run.shards) !== s.shard) continue;
      s.cursor = { ...s.cursor, pos: { ...pos, doneInPage: i } };
      if (!budgetLeft(deps)) return false;
      if (!(await each(ids[i]!, assetType))) return false;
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
 * in ledger order. A long ledger is resumed from its checkpoint, with the views written so far.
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
    throw new StopRun(`ledger entry ${entry.sk} of ${assetId} has no decision assigning it there`);
  const o = entry.occurrence;
  let view = byView.get(o.sourceId);
  if (!view) {
    view = emptyView(o.sourceId);
    byView.set(o.sourceId, view);
  }
  applyOccurrence(view, occurrence);
}

// ----- Phase 9: publish

/**
 * Merge every asset under the active rules and publish its current record (or blocked
 * envelope), once: the head records `rebuiltBy = runId`, and a reread that finds it means the
 * publish already happened.
 */
const publish: Runner = async (deps, run, s) => {
  const { store } = deps;
  const schema = await store.getSchemaRevision(run.schemaRevision!);
  if (!schema) throw new StopRun(`the active schema revision ${run.schemaRevision} is missing`);
  const pointers = { schemaRevision: run.schemaRevision!, registryVersion: run.registryVersion! };
  const targetKey = targetKeyOf(pointers.schemaRevision, pointers.registryVersion);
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
    const plan = {
      assetId,
      runId: run.runId,
      state: { viewsVersion: head.viewsVersion, foldedGen: head.assignGen, targetKey },
      blocked,
      current: blocked ? blockedEnvelope(record, bytes) : record,
      pointers,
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
  identity,
  views,
  publish,
};

const PHASE_ENDS: Partial<Record<WorkPhase, PhaseEnd>> = {
  config: configEnd,
  'archive-decisions': archiveDecisionsEnd,
  identity: identityEnd,
};
