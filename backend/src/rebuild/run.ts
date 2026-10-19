/**
 * The repair rebuild (ADR-0017 section 13): regenerate every projection, into a fresh inventory
 * table, from the recorded decisions and the occurrences they were decided from.
 *
 * One call runs as much of the run as fits in the time it is given, checkpointing after every
 * page, and returns where it stands; scripts/rebuild.sh calls again until the run is done or
 * stopped. Every write is idempotent, so a lost response or a resumed page repeats harmlessly.
 * Each phase finishes completely before the next starts, and nothing is written to the target
 * until every decision has been verified against its archive and its evidence.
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
import { canonicalJson } from '@muster/shared';
import type { Logger } from '../logging.js';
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
import { blockedEnvelope, mergeRecord, targetKeyOf } from '../processing/merge.js';
import {
  MAX_CURRENT_RECORD_BYTES,
  MAX_RAW_SPELLINGS,
  type Decision,
  type Occurrence,
  type SourceView,
} from '../processing/model.js';
import { byteCompare, mergeRaws } from '../processing/resolve.js';
import { validateDecision, ValidationFailure } from '../processing/validate.js';
import { applyOccurrence, emptyView } from '../processing/views.js';
import { loadOccurrence } from '../processing/load.js';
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

export interface Report {
  kind: 'missing-review' | 'orphaned-review' | 'todo-with-decision';
  detail: string;
}

/** The run's checkpoint, kept in the control table as `REBUILD#<runId>` / `RUN`. */
export interface RunState {
  runId: string;
  targetTable: string;
  /** No decision can commit after this time: the pipeline was quiesced before the run began. */
  cutoff: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  phase: Phase;
  /** Phase-specific position, opaque outside this module. */
  cursor?: Record<string, unknown>;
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
  stopped?: { phase: Phase; reason: string };
}

export interface RebuildDeps {
  store: RebuildStore;
  log: Logger;
  now: () => Date;
  /** Milliseconds this invocation has left. */
  remainingMs: () => number;
  /** The table this deployment's rebuild writes; a run is bound to it. */
  targetTable: string;
}

export interface RebuildRequest {
  action: 'start' | 'continue' | 'status';
  runId: string;
}

export interface RunSummary {
  runId: string;
  targetTable: string;
  phase: Phase;
  done: boolean;
  stopped?: { phase: Phase; reason: string };
  counts: Record<string, number>;
  reports: Report[];
  reportCount: number;
}

/** Stop working when less than this is left, so the checkpoint always lands. */
export const RESERVE_MS = 3 * 60_000;
/** Decision archives read per page. */
export const KEYS_PER_PAGE = 100;
/** Reports kept in the checkpoint; the count goes on. */
export const MAX_REPORTS = 50;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Ends the run for an operator. */
export class StopRun extends Error {}

export async function rebuildStep(deps: RebuildDeps, req: RebuildRequest): Promise<RunSummary> {
  if (!RUN_ID.test(req.runId)) throw new Error('runId must be 1-64 letters, digits, . _ or -');
  const existing = await deps.store.getRun(req.runId);
  let state: RunState;
  if (req.action === 'start') {
    if (existing !== undefined) throw new Error(`run ${req.runId} already exists; continue it`);
    const now = deps.now().toISOString();
    state = {
      runId: req.runId,
      targetTable: deps.targetTable,
      cutoff: now,
      startedAt: now,
      updatedAt: now,
      phase: 'config',
      assetTypes: [],
      counts: {},
      reports: [],
      reportCount: 0,
    };
    await save(deps, state);
  } else {
    if (existing === undefined) throw new Error(`run ${req.runId} does not exist`);
    state = checkState(existing, req.runId);
    if (state.targetTable !== deps.targetTable)
      throw new Error(
        `run ${req.runId} fills ${state.targetTable}, but this deployment's target is ${deps.targetTable}`,
      );
  }
  if (req.action === 'status' || state.stopped || state.phase === 'done') return summary(state);

  const log = deps.log.child({ runId: state.runId });
  try {
    while (state.phase !== 'done' && deps.remainingMs() > RESERVE_MS) {
      const before: Phase = state.phase;
      const finished = await PHASE_RUNNERS[state.phase as Exclude<Phase, 'done'>](deps, state);
      if (finished) {
        state.phase = PHASES[PHASES.indexOf(before) + 1]!;
        delete state.cursor;
        if (state.phase === 'done') state.finishedAt = deps.now().toISOString();
        log.info('phase finished', { phase: before, counts: state.counts });
      }
      await save(deps, state);
      if (!finished) break;
    }
  } catch (err) {
    if (!(err instanceof StopRun)) throw err;
    state.stopped = { phase: state.phase, reason: err.message };
    log.error('rebuild stopped for an operator', { phase: state.phase, reason: err.message });
    await save(deps, state);
  }
  return summary(state);
}

function summary(s: RunState): RunSummary {
  return {
    runId: s.runId,
    targetTable: s.targetTable,
    phase: s.phase,
    done: s.phase === 'done',
    ...(s.stopped ? { stopped: s.stopped } : {}),
    counts: s.counts,
    reports: s.reports,
    reportCount: s.reportCount,
  };
}

async function save(deps: RebuildDeps, s: RunState) {
  s.updatedAt = deps.now().toISOString();
  await deps.store.putRun(s.runId, s as unknown as Record<string, unknown>);
}

/** The checkpoint is this module's own item, but it is still read back with care. */
function checkState(raw: unknown, runId: string): RunState {
  const s = raw as Partial<RunState>;
  if (
    typeof raw !== 'object' ||
    raw === null ||
    s.runId !== runId ||
    typeof s.targetTable !== 'string' ||
    typeof s.cutoff !== 'string' ||
    !PHASES.includes(s.phase as Phase) ||
    !Array.isArray(s.assetTypes) ||
    typeof s.counts !== 'object' ||
    !Array.isArray(s.reports)
  )
    throw new Error(`the checkpoint of run ${runId} is malformed`);
  return s as RunState;
}

const bump = (s: RunState, name: string, by = 1) => {
  s.counts[name] = (s.counts[name] ?? 0) + by;
};

function report(s: RunState, kind: Report['kind'], detail: string) {
  s.reportCount++;
  if (s.reports.length < MAX_REPORTS) s.reports.push({ kind, detail });
}

const budgetLeft = (deps: RebuildDeps) => deps.remainingMs() > RESERVE_MS;

type Runner = (deps: RebuildDeps, s: RunState) => Promise<boolean>;

// ----- Phase 1: configuration

const config: Runner = async (deps, s) => {
  const pointers = await deps.store.getPointers();
  if (!pointers) throw new StopRun('the active schema or source registry pointer is missing');
  if (!(await deps.store.getSchemaRevision(pointers.schemaRevision)))
    throw new StopRun(`the active schema revision ${pointers.schemaRevision} is missing`);
  const first = await deps.store.schemaActivatedAt(1);
  if (!first) throw new StopRun('schema revision 1 is missing, so reviews cannot be bounded');
  s.schemaRevision = pointers.schemaRevision;
  s.registryVersion = pointers.registryVersion;
  s.reviewsFrom = first.slice(0, 7);
  return true;
};

// ----- Phase 2a: every table decision has an identical archive

/**
 * Scan the observations table. Each automated decision must equal its S3 copy, canonical byte for
 * canonical byte; a difference, or a decision with no copy, stops the run. No winner is ever
 * chosen. Each to-do is checked for a decision that should have deleted it (phase 6 of the ADR).
 *
 * This is also what the ADR's drain step protects: after it, every decision is in S3. Observations
 * still waiting for archive confirmation keep their hot items (expiry is set only on confirmation),
 * so the rebuild reads those from the table.
 */
const tableDecisions: Runner = async (deps, s) => {
  let cursor = s.cursor?.scan as Cursor | undefined;
  do {
    const page = await deps.store.scanObservations(cursor);
    for (const item of page.items) {
      if (item.pk.startsWith('DECAUTO#')) {
        await verifyTableDecision(deps, item.pk, item.sk, item.decision);
        bump(s, 'tableDecisions');
      } else if (item.pk.startsWith('TODO#')) {
        bump(s, 'todos');
        const key = { pk: `DECAUTO#${item.pk.slice('TODO#'.length)}`, sk: item.sk };
        if (await deps.store.decisionItemExists(key))
          report(s, 'todo-with-decision', `${item.pk} / ${item.sk}`);
      }
    }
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

// ----- Phase 2b and 3: every archived decision is valid and matches its evidence

/** Read one archived decision and its occurrence, verifying both, or stop the run. */
async function verifiedDecision(
  deps: RebuildDeps,
  key: string,
): Promise<{ decision: Decision; occurrence: Occurrence }> {
  const r = await deps.store.readObject(key);
  if (r.kind !== 'found') throw new StopRun(`decision archive ${key} is ${r.kind}`);
  let decision: Decision;
  let occ: OccurrenceId;
  try {
    const parsed: unknown = JSON.parse(r.body);
    if (canonicalJson(parsed) !== r.body) throw new ValidationFailure('it is not canonical JSON');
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

/** Run `each` over the decision archives, a page at a time, from the checkpoint. */
async function overDecisionKeys(
  deps: RebuildDeps,
  s: RunState,
  each: (key: string) => Promise<void>,
): Promise<boolean> {
  let after = s.cursor?.after as string | undefined;
  for (;;) {
    const { keys, more } = await deps.store.listDecisionKeys(after, KEYS_PER_PAGE);
    for (const key of keys) await each(key);
    if (keys.length) after = keys.at(-1);
    s.cursor = after ? { after } : {};
    if (!more) return true;
    if (!budgetLeft(deps)) return false;
  }
}

const archiveDecisions: Runner = async (deps, s) => {
  const finished = await overDecisionKeys(deps, s, async (key) => {
    const { decision, occurrence } = await verifiedDecision(deps, key);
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
  });
  if (!finished) return false;
  // The registry pointer must be at or after every frozen registry version the evidence names.
  if (s.maxRegistryVersion && byteCompare(s.maxRegistryVersion, s.registryVersion!) > 0)
    throw new StopRun(
      `the source registry is at ${s.registryVersion}, before version ${s.maxRegistryVersion} that the evidence names`,
    );
  return true;
};

// ----- Phase 5: open reviews have parked decisions

function nextMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
}

/**
 * Page every `REVIEW#<yyyy-mm>` partition from the month schema revision 1 was activated through
 * the cutoff month. An open review whose occurrence's decision is absent or not parked is an
 * orphan that would otherwise stay available for steward action.
 */
const reviews: Runner = async (deps, s) => {
  let month = (s.cursor?.month as string | undefined) ?? s.reviewsFrom!;
  let cursor = s.cursor?.page as Cursor | undefined;
  const last = s.cutoff.slice(0, 7);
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

// ----- Phase 4: identity

/**
 * For each assigned decision, its identity effects: the head's type, the ledger entry, the claims
 * and lookups as set merges of raw spellings, and the type listing. The original decisions were
 * mutually consistent, so a claim held by another asset can only be corruption, and stops.
 */
const identity: Runner = async (deps, s) => {
  const { store } = deps;
  const types = new Set(s.assetTypes);
  const finished = await overDecisionKeys(deps, s, async (key) => {
    const { decision: d, occurrence } = await verifiedDecision(deps, key);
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
      const holderKey = strong
        ? processingKeys.claim(idPk)
        : processingKeys.lookup(idPk, d.assetId);
      const held = await store.getHolder(holderKey);
      if (strong && held && held.assetId !== d.assetId)
        throw new StopRun(`${idPk} is claimed by ${held.assetId} and by ${d.assetId}`);
      const merged = mergeRaws(held, identifier.value, MAX_RAW_SPELLINGS);
      if (held && !merged.changed) continue;
      await store.putHolder(holderKey, {
        assetId: d.assetId,
        raws: merged.raws,
        ...(merged.rawOverflow ? { rawOverflow: true as const } : {}),
        ...(strong ? { version: 1 } : {}),
      });
    }
    await store.putTypeListing(assetType, d.assetId);
    types.add(assetType);
    bump(s, 'ledgerEntries');
  });
  s.assetTypes = [...types].sort(byteCompare);
  return finished;
};

// ----- Enumeration of the target's assets, for the views and publish phases

interface AssetPosition {
  typeIndex: number;
  page?: Cursor;
  /** Assets of the current page already done. */
  doneInPage: number;
}

/**
 * Run `each` over every asset of the target, type by type, from the checkpoint. `each` returns
 * false to stop for the budget, with its own progress saved in `s.cursor.asset`; the asset is
 * then resumed first next time.
 */
async function overAssets(
  deps: RebuildDeps,
  s: RunState,
  each: (assetId: string, assetType: string) => Promise<boolean>,
): Promise<boolean> {
  const pos: AssetPosition = (s.cursor?.pos as AssetPosition | undefined) ?? {
    typeIndex: 0,
    doneInPage: 0,
  };
  while (pos.typeIndex < s.assetTypes.length) {
    const assetType = s.assetTypes[pos.typeIndex]!;
    const page = await deps.store.listTypeAssets(assetType, pos.page);
    const ids = page.assetIds;
    for (let i = pos.doneInPage; i < ids.length; i++) {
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
const views: Runner = async (deps, s) =>
  overAssets(deps, s, async (assetId, assetType) => {
    const { store } = deps;
    const saved = s.cursor?.asset as FoldProgress | undefined;
    const resume = saved?.assetId === assetId ? saved : undefined;
    const byView = new Map<string, SourceView>();
    if (resume) for (const v of await store.getAllViews(assetId)) byView.set(v.sourceId, v);
    let gens = resume?.gens ?? 0;
    let cursor = resume?.ledger;
    do {
      const page = await store.queryLedger(assetId, cursor);
      for (const entry of page.entries) {
        gens++;
        if (entry.gen !== gens) await store.setLedgerGen(assetId, entry.sk, gens);
        await foldEntry(deps, assetId, byView, entry);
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
 * Fold one ledger entry. Its evidence is loaded again, possibly from the archive if the hot item
 * expired since it was verified, so it goes through the same check: its decision's archive,
 * assigning this asset, and that decision's evidence digest.
 */
async function foldEntry(
  deps: RebuildDeps,
  assetId: string,
  byView: Map<string, SourceView>,
  entry: LedgerEntry,
) {
  const o = entry.occurrence;
  const occ = { sourceId: o.sourceId, observationId: o.observationId, instance: o.instance };
  const { decision, occurrence } = await verifiedDecision(deps, decisionObjectKey(occ));
  if (decision.kind !== 'assigned' || decision.assetId !== assetId)
    throw new StopRun(`ledger entry ${entry.sk} of ${assetId} has no decision assigning it there`);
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
const publish: Runner = async (deps, s) => {
  const { store } = deps;
  const schema = await store.getSchemaRevision(s.schemaRevision!);
  if (!schema) throw new StopRun(`the active schema revision ${s.schemaRevision} is missing`);
  const pointers = { schemaRevision: s.schemaRevision!, registryVersion: s.registryVersion! };
  const targetKey = targetKeyOf(pointers.schemaRevision, pointers.registryVersion);
  return overAssets(deps, s, async (assetId, assetType) => {
    const head = await store.getHead(assetId);
    if (!head) throw new StopRun(`asset ${assetId} is listed but has no head`);
    if (head.rebuiltBy === s.runId) {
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
    const result = await store.publish({
      assetId,
      runId: s.runId,
      state: { viewsVersion: head.viewsVersion, foldedGen: head.assignGen, targetKey },
      blocked,
      current: blocked ? blockedEnvelope(record, bytes) : record,
      pointers,
    });
    if (result === 'conflict') {
      const again = await store.getHead(assetId);
      if (again?.rebuiltBy !== s.runId) {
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

const PHASE_RUNNERS: Record<Exclude<Phase, 'done'>, Runner> = {
  config,
  'table-decisions': tableDecisions,
  'archive-decisions': archiveDecisions,
  reviews,
  identity,
  views,
  publish,
};
