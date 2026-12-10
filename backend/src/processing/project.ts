/**
 * Projection (ADR-0017 section 6): fold pending decisions into source views, then merge the views
 * into the current record. Every step is a compare-and-swap on the asset head's generations, so
 * two workers projecting the same asset converge, a crash at any point loses nothing, and a
 * repeat run is a no-op.
 */
import { indexChanges, indexItems, type IndexItem } from '../field-index.js';
import { isUlid } from '../ids.js';
import { ChangeLogCollision, changeItems } from './change-log.js';
import { estimateItemBytes } from '../store/item-size.js';
import type { Logger } from '../logging.js';
import type { ViewPart } from './keys.js';
import { count, ProcessingMetric, type ProcessingMetrics } from './metrics.js';
import {
  FOLD_CHUNK,
  MAX_CURRENT_RECORD_BYTES,
  MAX_INDEX_CHANGES,
  type SourceView,
} from './model.js';
import { blockedEnvelope, mergeRecord, newerEngine, targetKeyOf } from './merge.js';
import type { ProcessingStore } from './ports.js';
import { evidenceDigestOf, loadOccurrence, recordedDecision } from './load.js';
import { ValidationFailure } from './validate.js';
import { applyOccurrence } from './views.js';

export class ProjectionError extends Error {}
/**
 * An asset is missing a pending marker it still needs (counted as `MissingMarkers`): corruption,
 * repaired by a rebuild. A `ProjectionError`, so callers that do not tell it apart are unchanged.
 */
export class MissingMarkerError extends ProjectionError {}
/** A projection stopped between fold chunks at its caller's deadline; its progress is kept. */
export class ProjectionDeadline extends Error {}

export interface ProjectDeps {
  store: ProcessingStore;
  log: Logger;
  metrics: ProcessingMetrics;
  /** Wall-clock time, for the change log's `at` only: the merged record reads no clock. */
  now: () => Date;
  /**
   * Stop once `now()` reaches `at`: before each occurrence a fold loads and before a merge (the
   * re-merge pass, inside Lambda's time limit).
   */
  deadline?: { at: number; now: () => number };
  /** Wait before retrying a lost compare-and-swap; `attempt` counts from 0. */
  backoff?: (attempt: number) => Promise<void>;
  /**
   * Leave a record a newer merge engine published (the re-merge pass): during a deploy, a run of
   * the old code must not merge it back under the old engine.
   */
  keepNewerEngine?: true;
}

/** How many times one projection retries after losing a compare-and-swap. */
const MAX_ATTEMPTS = 8;

export async function project(
  deps: ProjectDeps,
  assetId: string,
): Promise<'merged' | 'blocked' | 'current' | 'newer'> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    await fold(deps, assetId);
    stopAtDeadline(deps, `merge of ${assetId}`);
    const outcome = await merge(deps, assetId);
    if (outcome !== 'retry') return outcome;
    count(deps.metrics, ProcessingMetric.retries);
    await deps.backoff?.(attempt);
  }
  throw new ProjectionError(`projection of ${assetId} kept losing races`);
}

/** Throw ProjectionDeadline when the caller's deadline has passed. Nothing is half-written then. */
function stopAtDeadline(deps: ProjectDeps, what: string): void {
  if (deps.deadline && deps.deadline.now() >= deps.deadline.at)
    throw new ProjectionDeadline(`${what} stopped at its deadline`);
}

/** Fold until `foldedGen` reaches `assignGen`, in chunks of at most 100 generations. */
export async function fold(deps: ProjectDeps, assetId: string): Promise<void> {
  const { store } = deps;
  for (let attempt = 0; attempt < MAX_ATTEMPTS * 4; attempt++) {
    const head = await store.getHead(assetId);
    if (!head) throw new ProjectionError(`asset ${assetId} has no head`);
    const G = head.assignGen;
    const F = head.foldedGen;
    if (G === F) return;
    const to = Math.min(G, F + FOLD_CHUNK);
    const markers = await store.queryPending(assetId, F + 1, to);
    const gens = new Set(markers.map((m) => m.gen));
    let missing: number | undefined;
    for (let g = F + 1; g <= to && missing === undefined; g++) if (!gens.has(g)) missing = g;
    if (missing !== undefined) {
      // Another projector may have folded these generations, then deleted their markers, between
      // the head read and the marker query. It advances the head before it deletes, so a strong
      // reread shows it: start again from the new head.
      const again = await store.getHead(assetId);
      if (again && again.foldedGen > F) continue;
      // Still needed and still missing: corruption. Alarm, and leave the asset for a rebuild.
      count(deps.metrics, ProcessingMetric.missingMarkers);
      throw new MissingMarkerError(`asset ${assetId} is missing pending marker ${missing}`);
    }

    // Apply each marker's occurrence to its source's view; applying is idempotent.
    const views = new Map<string, SourceView>();
    const changed = new Map<string, Set<ViewPart>>();
    for (const m of [...markers].sort((a, b) => a.gen - b.gen)) {
      let view = views.get(m.sourceId);
      if (!view) {
        view = await store.getView(assetId, m.sourceId);
        views.set(m.sourceId, view);
        changed.set(m.sourceId, new Set());
      }
      // A chunk writes only after it has loaded every occurrence, and each chunk commits on its
      // own, so stopping here loses nothing: the next call continues from the head.
      stopAtDeadline(deps, `fold of ${assetId} at generation ${m.gen}`);
      // A validation failure propagates to the caller, which counts and alarms it once. What is
      // folded must be what was decided: assigned here, from exactly this evidence, hot or archived.
      const occ = await loadOccurrence(store, m.occurrence, m.occurrence.receivedAt);
      const decision = await recordedDecision(store, m.occurrence);
      if (decision.kind !== 'assigned' || decision.assetId !== assetId)
        throw new ValidationFailure(
          `marker ${m.gen} of ${assetId} has no decision assigning it here`,
        );
      if (evidenceDigestOf(occ) !== decision.evidenceDigest)
        throw new ValidationFailure(
          `marker ${m.gen} of ${assetId} does not match its decision's digest`,
        );
      for (const part of applyOccurrence(view, occ)) changed.get(m.sourceId)!.add(part);
    }

    // One compare-and-swap transaction per changed source; any loss restarts from the head.
    let lost = false;
    for (const [sourceId, parts] of changed) {
      if (parts.size === 0) continue;
      const view = views.get(sourceId)!;
      const result = await store.writeView(assetId, view, F);
      if (result === 'conflict') {
        lost = true;
        break;
      }
    }
    if (lost) continue;
    if ((await store.advanceFolded(assetId, F, to)) === 'conflict') continue;
    // Clean up the folded markers, behind a check that the head really folded them.
    await store.deleteMarkers(assetId, [...gens]);
  }
  throw new ProjectionError(`fold of ${assetId} kept losing races`);
}

/** Merge the folded views into the current record. `retry` when a fold or a race intervened. */
async function merge(
  deps: ProjectDeps,
  assetId: string,
): Promise<'merged' | 'blocked' | 'current' | 'newer' | 'retry'> {
  const { store } = deps;
  const head = await store.getHead(assetId);
  if (!head) throw new ProjectionError(`asset ${assetId} has no head`);
  if (head.assignGen !== head.foldedGen) return 'retry';
  const pointers = await store.getPointers();
  if (!pointers) throw new ProjectionError('schema or registry pointer is missing');
  const target = targetKeyOf(pointers.schemaRevision, pointers.registryVersion);
  const state = { viewsVersion: head.viewsVersion, foldedGen: head.foldedGen, targetKey: target };
  const same = (s: typeof state | undefined) =>
    s &&
    s.viewsVersion === state.viewsVersion &&
    s.foldedGen === state.foldedGen &&
    s.targetKey === target;
  // Already merged (or already blocked) for exactly these inputs: nothing to do.
  if (same(head.mergedState) && !head.mergeBlocked) return 'current';
  if (deps.keepNewerEngine && newerEngine((head.mergeBlocked ?? head.mergedState)?.targetKey))
    return 'newer';
  if (same(head.mergeBlocked)) return 'blocked';

  // The published record, for its index entries (to be replaced) and the change log's diff. Read
  // after the head: a merge that commits in between changes `mergeGen`, which cancels this one,
  // so the diff is always against the record at exactly generation `mergeGen`.
  const published = await store.getCurrent(assetId);
  const before = await publishedIndex(deps, published);
  // A deadline is checked before each further read, so nothing starts after it.
  const stop = () => stopAtDeadline(deps, `merge of ${assetId}`);
  const views = await store.getAllViews(assetId, stop);
  stop();
  const schema = await store.getSchemaRevision(pointers.schemaRevision);
  if (!schema)
    throw new ProjectionError(`active schema revision ${pointers.schemaRevision} is missing`);
  const registrations = new Map();
  for (const v of views) {
    stop();
    const r = await store.getRegistration(v.sourceId, pointers.registryVersion);
    // A missing expected item is a retryable failure, never "use the previous one".
    if (!r)
      throw new ProjectionError(
        `registration of ${v.sourceId} at ${pointers.registryVersion} is missing`,
      );
    registrations.set(v.sourceId, r);
  }
  const record = mergeRecord({
    assetId,
    assetType: head.assetType,
    views,
    schema,
    registryVersion: pointers.registryVersion,
    registrations,
  });
  const bytes = estimateItemBytes({ pk: `ASSET#${assetId}`, sk: 'CURRENT', ...record });
  const blocked = bytes > MAX_CURRENT_RECORD_BYTES;
  if (blocked) {
    count(deps.metrics, ProcessingMetric.blockedMerges);
    // A damaged asset id is left out: the caller's log names the key by reference.
    deps.log.error('current record over budget; published a blocked envelope', {
      ...(isUlid(assetId) ? { assetId } : {}),
      bytes,
    });
  }
  const current = blocked ? blockedEnvelope(record, bytes) : record;
  const index = indexChanges(before, indexItems(current, schema.compiled));
  // The schema allows at most 40 indexed fields per type, so this cannot happen; if it did, the
  // transaction would be refused for size on every retry.
  if (index.put.length + index.delete.length > MAX_INDEX_CHANGES)
    throw new ProjectionError(
      `merge of ${assetId} would change ${index.put.length + index.delete.length} index entries`,
    );
  // Belief history (section 8): the entry this merge appends, keyed by the generation it
  // commits; none when only housekeeping changed.
  const changes = changeItems(
    { assetId, mergeGen: head.mergeGen + 1, kind: 'merge', at: deps.now().toISOString() },
    published,
    current,
  );
  if (changes.some((c) => c.truncated))
    deps.log.warn('change-log entry too large; recorded the changed field names only', {
      assetId,
      mergeGen: head.mergeGen + 1,
    });
  // The last point to stop at a deadline: nothing of this merge is written before it.
  stop();
  const result = await store
    .commitMerge({
      assetId,
      read: { mergeGen: head.mergeGen, viewsVersion: head.viewsVersion, assignGen: head.assignGen },
      state,
      blocked,
      current,
      pointers,
      index,
      changes,
    })
    .catch((err: unknown) => {
      // History already written at this generation: corruption, alarmed once here (INV-D8).
      if (err instanceof ChangeLogCollision) count(deps.metrics, ProcessingMetric.corruption);
      throw err;
    });
  if (result === 'conflict') return 'retry';
  return blocked ? 'blocked' : 'merged';
}

/**
 * The index entries a published record has, under the schema it was merged with. A record from
 * `merge-1`, which wrote no index, has none: its next merge puts every entry.
 */
async function publishedIndex(
  deps: ProjectDeps,
  published: Record<string, unknown> | undefined,
): Promise<IndexItem[]> {
  if (!published || typeof published.mergeEngineVersion !== 'string') return [];
  if (published.mergeEngineVersion === 'merge-1') return [];
  const revision = String(published.schemaRevision);
  const schema = await deps.store.getSchemaRevision(revision);
  if (!schema)
    throw new ProjectionError(`schema revision ${revision} of the published record is missing`);
  return indexItems(published, schema.compiled);
}
