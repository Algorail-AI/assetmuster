/**
 * One to-do, from resolution to a committed decision (ADR-0017 sections 2 and 3), then its
 * archive (section 10) and the asset's projection (section 6).
 *
 * The decision transaction deletes the exact to-do, so the decision is unique per occurrence. A
 * cancelled or lost commit is never guessed at: the worker reads the decision and the to-do
 * together, atomically, and acts on what it finds. Contention is never classified as ambiguity.
 */
import { canonicalJson } from '@muster/shared';
import { failureFields } from '../error-log.js';
import { newAssetId } from '../ids.js';
import type { Logger } from '../logging.js';
import { hotUntilOf } from '../occurrence.js';
import { keyRef } from '../keys.js';
import {
  decisionObjectKey,
  occurrenceIdentity,
  occurrenceIsWellFormed,
  processingKeys,
  reviewKey,
  shardOf,
  type OccurrenceId,
} from './keys.js';
import { count, ProcessingMetric, type ProcessingMetrics } from './metrics.js';
import {
  DECISION_FORMAT,
  MAX_RAW_SPELLINGS,
  RESOLVER_VERSION,
  type Decision,
  type Occurrence,
} from './model.js';
import type { AssignedPlan, DecisionCommit, ParkedPlan, ProcessingStore } from './ports.js';
import { evidenceDigestOf, loadOccurrence as loadValidated } from './load.js';

export { evidenceDigestOf };
import { project } from './project.js';
import { mergeRaws, resolve, type Resolution } from './resolve.js';
import { validateDecision, ValidationFailure } from './validate.js';

export interface DecideDeps {
  store: ProcessingStore;
  log: Logger;
  metrics: ProcessingMetrics;
  now: () => Date;
  /** Days a decision stays in DynamoDB; frozen into it as `hotUntil`. */
  observationHotDays: number;
  newAssetId?: () => string;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Projection's deadline (the to-do sweep, inside Lambda's time limit): projection stops between
   * fold chunks once it passes, its progress kept. The stream consumer sets none.
   */
  deadline?: { at: number; now: () => number };
}

export type TodoOutcome =
  /** Decided now, or found already decided; archived and projected. */
  | 'done'
  /**
   * Failed with no decision in hand; left for later (a stream retry, or the to-do sweep). Usually
   * the to-do is still there; if a commit's response was lost it may already be decided, and the
   * next attempt then continues from that decision.
   */
  | 'retry'
  /**
   * Decided, but archiving or projection failed: the to-do is gone. A stream redelivery continues
   * from the decision; the to-do sweep cannot see it again (the decision-archive and projection
   * sweeps pick it up).
   */
  | 'unfinished'
  /** Stopped for an operator: corruption or a validation failure. Never retried automatically. */
  | 'stopped';

/** How many times one to-do is re-resolved after its commit was cancelled. */
const MAX_RESOLVE_ATTEMPTS = 5;

export class CorruptionError extends Error {}

export async function processTodo(deps: DecideDeps, occ: OccurrenceId): Promise<TodoOutcome> {
  const log = deps.log.child({ ...occ });
  let decided = false;
  try {
    const decision = await decideOrRecover(deps, occ, log);
    if (decision === 'retry') return 'retry';
    decided = true; // committed now, or found with its to-do gone
    await archiveDecision(deps, decision, log);
    if (decision.kind === 'assigned') await project(deps, decision.assetId);
    return 'done';
  } catch (err) {
    if (err instanceof ValidationFailure) {
      count(deps.metrics, ProcessingMetric.validationFailures);
      log.error('validation failed; stopped for an operator', { error: err.message });
      return 'stopped';
    }
    if (err instanceof CorruptionError) {
      count(deps.metrics, ProcessingMetric.corruption);
      log.error('corruption; stopped for an operator', { error: err.message });
      return 'stopped';
    }
    count(deps.metrics, ProcessingMetric.failures);
    // By category only: a storage error's text can quote the item it failed on.
    log.error(
      decided ? 'processing failed after its decision' : 'processing failed; will retry',
      failureFields(err),
    );
    return decided ? 'unfinished' : 'retry';
  }
}

/** Return the occurrence's decision: found (already committed) or committed now. */
async function decideOrRecover(
  deps: DecideDeps,
  occ: OccurrenceId,
  log: Logger,
): Promise<Decision | 'retry'> {
  const { store } = deps;
  for (let attempt = 0; attempt <= MAX_RESOLVE_ATTEMPTS; attempt++) {
    const snap = await store.snapshot(occ);
    if (snap.decision !== undefined) return acceptExisting(deps, occ, snap, log);
    if (!snap.todo) throw new CorruptionError('neither a decision nor a to-do exists');

    // Not committed. Before any resolution, a review without its decision is checked for: it can
    // only be corruption or an outside write, unless another worker committed both just now.
    const occurrence = await loadOccurrence(deps, occ, snap.todoReceivedAt);
    if (await store.reviewExists(reviewKeyOnly({ ...occ, receivedAt: occurrence.receivedAt }))) {
      const again = await store.snapshot(occ);
      if (again.decision !== undefined) return acceptExisting(deps, occ, again, log);
      throw new CorruptionError('a review exists for this occurrence but its decision does not');
    }
    if (attempt === MAX_RESOLVE_ATTEMPTS) {
      // Cancelled every time without a competing commit to show for it: alarmed, not just counted.
      count(deps.metrics, ProcessingMetric.failures);
      log.error('decision kept being cancelled; left for a retry');
      return 'retry';
    }
    if (attempt > 0) count(deps.metrics, ProcessingMetric.retries);
    const commit = await buildCommit(deps, occurrence);
    const result = await store.commitDecision(commit);
    if (result === 'committed') {
      const d = commit.decision;
      if (d.kind === 'parked') {
        count(deps.metrics, ProcessingMetric.resolvedParked);
        if (d.parked.reason === 'source-limit')
          count(deps.metrics, ProcessingMetric.parkedSourceLimit);
      } else
        count(
          deps.metrics,
          d.created ? ProcessingMetric.resolvedNew : ProcessingMetric.resolvedMatched,
        );
      log.info('decided', {
        kind: d.kind,
        rule: d.rule,
        ...(d.kind === 'assigned' ? { assetId: d.assetId } : {}),
      });
      return d;
    }
    // Cancelled: loop back to the atomic snapshot and classify from it.
    const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    await sleep(25 * 2 ** attempt + Math.floor(Math.random() * 25));
  }
  return 'retry';
}

/**
 * A decision already exists: validate it fully, confirm its schema revision exists and that its
 * evidence digest matches its occurrence, hot or archived (section 1; ADR-0018 section 6). Only
 * then may it delete a stray to-do, be archived, or drive projection.
 */
async function acceptExisting(
  deps: DecideDeps,
  occ: OccurrenceId,
  snap: { decision?: unknown; todo: boolean },
  log: Logger,
): Promise<Decision> {
  const decision = validateDecision(snap.decision, occ);
  if (!(await deps.store.getSchemaRevision(decision.schemaRevision)))
    throw new ValidationFailure(
      `decision names schema revision ${decision.schemaRevision}, which does not exist`,
    );
  // The evidence, hot or archived, must be what the decision was decided from.
  const occurrence = await loadOccurrence(deps, occ, decision.receivedAt);
  if (evidenceDigestOf(occurrence) !== decision.evidenceDigest)
    throw new CorruptionError("the decision's evidence digest does not match its occurrence");
  if (snap.todo) {
    // Both present: something deleted nothing, or wrote the decision outside a transaction.
    count(deps.metrics, ProcessingMetric.corruption);
    log.error('decision and to-do both present; deleting the to-do behind a decision check');
    await deps.store.deleteTodoGivenDecision(occ);
  }
  return decision;
}

/** The review's DynamoDB key, without its reviewId. */
function reviewKeyOnly(o: OccurrenceId & { receivedAt: string }) {
  const { pk, sk } = reviewKey(o);
  return { pk, sk };
}

/** This occurrence, hot or archived, validated (see load.ts). */
function loadOccurrence(
  deps: DecideDeps,
  occ: OccurrenceId,
  receivedAt: string | undefined,
): Promise<Occurrence> {
  return loadValidated(deps.store, occ, receivedAt);
}

async function buildCommit(deps: DecideDeps, occ: Occurrence): Promise<DecisionCommit> {
  const schema = await deps.store.getSchemaRevision(occ.observation.schemaRevision);
  if (!schema) throw new Error(`schema revision ${occ.observation.schemaRevision} is missing`);
  const resolution = await resolve(schema.compiled, occ.observation, deps.store);
  const decidedAt = deps.now().toISOString();
  const base = {
    sourceId: occ.sourceId,
    observationId: occ.observationId,
    instance: occ.instance,
    receivedAt: occ.receivedAt,
    observedAt: occ.observation.observedAt,
    evidenceDigest: evidenceDigestOf(occ),
    schemaRevision: occ.observation.schemaRevision,
    decidedAt,
    decisionFormat: DECISION_FORMAT,
    resolverVersion: RESOLVER_VERSION,
    hotUntil: hotUntilOf(decidedAt, deps.observationHotDays),
  } as const;
  const occurrence: OccurrenceId = {
    sourceId: occ.sourceId,
    observationId: occ.observationId,
    instance: occ.instance,
  };
  const archiveShard = shardOf('D', occurrenceIdentity(occurrence));

  if (resolution.kind === 'parked') {
    const review = reviewKey(base);
    return {
      occurrence,
      archiveShard,
      decision: {
        ...base,
        kind: 'parked',
        rule: `parked:${resolution.parked.reason}`,
        reasons: [resolution.parked.reason],
        parked: resolution.parked,
      },
      parked: parkedPlan(resolution, review),
    };
  }
  const created = resolution.kind === 'new';
  const assetId = created ? (deps.newAssetId ?? newAssetId)() : resolution.assetId;
  const head = resolution.kind === 'match' ? resolution.head : undefined;
  const plan = await assignedPlan(
    deps.store,
    resolution,
    occ,
    assetId,
    created,
    head?.assignGen ?? 0,
    head?.sources ?? [],
  );
  return {
    occurrence,
    archiveShard,
    decision: {
      ...base,
      kind: 'assigned',
      assetId,
      created,
      rule: resolution.kind === 'match' ? resolution.rule : 'new',
      reasons: [],
    },
    assigned: { ...plan, assetType: occ.observation.assetType, newAsset: created },
  };
}

function parkedPlan(
  r: Extract<Resolution, { kind: 'parked' }>,
  review: ParkedPlan['review'],
): ParkedPlan {
  return {
    review,
    guardChecks: r.reads
      .filter((x) => x.identifier.strength === 'weak' && x.consulted)
      .map((x) => ({ idPk: x.idPk, generation: x.guard ?? 0 })),
    claimChecks: r.reads
      .filter((x) => x.identifier.strength === 'strong')
      .map((x) => ({ idPk: x.idPk, ...(x.claim ? { version: x.claim.version ?? 1 } : {}) })),
    headChecks: r.checkedHeads.map((h) => ({ assetId: h.assetId, assignGen: h.assignGen })),
  };
}

async function assignedPlan(
  store: ProcessingStore,
  r: Extract<Resolution, { kind: 'new' | 'match' }>,
  occ: Occurrence,
  assetId: string,
  created: boolean,
  readAssignGen: number,
  sources: string[],
): Promise<Omit<AssignedPlan, 'assetType' | 'newAsset'>> {
  const claims: AssignedPlan['claims'] = [];
  const lookups: AssignedPlan['lookups'] = [];
  for (const read of r.reads) {
    const raw = read.identifier.value;
    if (read.identifier.strength === 'strong') {
      if (!read.claim) {
        claims.push({ idPk: read.idPk, action: 'put', raws: [raw] });
        continue;
      }
      // Resolution never assigns past another asset's claim; this asserts it.
      if (read.claim.assetId !== assetId)
        throw new CorruptionError('assigned past a foreign claim');
      const merged = mergeRaws(read.claim, raw, MAX_RAW_SPELLINGS);
      claims.push({
        idPk: read.idPk,
        action: merged.changed ? 'update' : 'check',
        readVersion: read.claim.version ?? 1,
        raws: merged.raws,
        ...(merged.rawOverflow ? { rawOverflow: true as const } : {}),
      });
    } else {
      // The probe lists at most 25 holders. When it was cut short, absence from the list proves
      // nothing, so read this asset's exact lookup (a new asset has none yet).
      let holder = read.holders?.find((h) => h.assetId === assetId);
      if (!holder && read.truncated && !created) holder = await store.getLookup(read.idPk, assetId);
      const merged = mergeRaws(holder, raw, MAX_RAW_SPELLINGS);
      const action = !holder ? 'put' : merged.changed ? 'update' : 'none';
      lookups.push({
        idPk: read.idPk,
        action,
        raws: merged.raws,
        ...(merged.rawOverflow ? { rawOverflow: true as const } : {}),
        guardRead: read.guard ?? 0,
        guard: action !== 'none' ? 'bump' : read.consulted ? 'check' : 'none',
      });
    }
  }
  return {
    assetId,
    readAssignGen,
    sourceIsNew: !sources.includes(occ.sourceId),
    headShard: shardOf('H', assetId),
    projectPendingShard: shardOf('Q', assetId),
    ledgerSk: processingKeys.ledger(assetId, {
      ...occ,
      observedAt: occ.observation.observedAt,
    }).sk,
    claims,
    lookups,
  };
}

const ARCHIVE_CONFLICT_RETRIES = 3;

/** What archiving a decision uses: the stream consumer's and the decision-archive sweep's alike. */
export interface ArchiveDeps {
  store: Pick<
    ProcessingStore,
    'putDecisionObject' | 'readDecisionObject' | 'markDecisionArchived' | 'decisionArchived'
  >;
  metrics: ProcessingMetrics;
  now: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Archive the decision payload to S3 write-once, then mark the item archived with
 * `ttl = hotUntil` (section 10). A different existing copy is never overwritten: it is counted
 * and alarmed (`mismatch`), and the decision stays unarchived, so it never expires.
 */
export async function archiveDecision(
  deps: ArchiveDeps,
  d: Decision,
  log: Logger,
): Promise<'archived' | 'mismatch'> {
  const { store } = deps;
  const occ = { sourceId: d.sourceId, observationId: d.observationId, instance: d.instance };
  const key = decisionObjectKey(occ);
  const body = canonicalJson(d);
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    const w = await store.putDecisionObject(key, body);
    if (w === 'written') break;
    if (w === 'forbidden') throw new Error('decision archive write refused');
    if (w === 'exists') {
      const r = await store.readDecisionObject(key);
      if (r.kind !== 'found') throw new Error('decision archive exists but cannot be read');
      let parsed: unknown;
      try {
        parsed = JSON.parse(r.body);
      } catch {
        parsed = undefined;
      }
      // Validate before comparing, then compare canonical bytes.
      try {
        validateDecision(parsed, occ);
      } catch {
        parsed = undefined;
      }
      if (parsed === undefined || r.body !== body) {
        count(deps.metrics, ProcessingMetric.archiveMismatches);
        // The object key holds the occurrence's parts: named as it is only when they are
        // well formed, and otherwise by reference.
        log.error('decision archive differs from the decision; it will not expire', {
          key: occurrenceIsWellFormed(occ) ? key : keyRef(key),
        });
        return 'mismatch';
      }
      break;
    }
    if (attempt >= ARCHIVE_CONFLICT_RETRIES)
      throw new Error('decision archive write kept conflicting');
    await sleep(100 * 2 ** attempt);
  }
  const shard = shardOf('D', occurrenceIdentity(occ));
  const marked = await store.markDecisionArchived(occ, shard, d.hotUntil, deps.now().toISOString());
  if (marked === 'conditionFailed' && !(await store.decisionArchived(occ)))
    throw new Error('decision housekeeping update failed its condition unexpectedly');
  return 'archived';
}
