/**
 * Projection (ADR-0017 section 6): fold pending decisions into source views, then merge the views
 * into the current record. Every step is a compare-and-swap on the asset head's generations, so
 * two workers projecting the same asset converge, a crash at any point loses nothing, and a
 * repeat run is a no-op.
 */
import { estimateItemBytes } from '../store/item-size.js';
import type { Logger } from '../logging.js';
import { VIEW_PARTS, type ViewPart } from './keys.js';
import { count, ProcessingMetric, type ProcessingMetrics } from './metrics.js';
import { FOLD_CHUNK, MAX_CURRENT_RECORD_BYTES, type SourceView } from './model.js';
import { blockedEnvelope, mergeRecord, targetKeyOf } from './merge.js';
import type { ProcessingStore } from './ports.js';
import { validateStoredObservation } from './validate.js';
import { applyOccurrence } from './views.js';

export class ProjectionError extends Error {}

export interface ProjectDeps {
  store: ProcessingStore;
  log: Logger;
  metrics: ProcessingMetrics;
}

/** How many times one projection retries after losing a compare-and-swap. */
const MAX_ATTEMPTS = 8;

export async function project(
  deps: ProjectDeps,
  assetId: string,
): Promise<'merged' | 'blocked' | 'current'> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    await fold(deps, assetId);
    const outcome = await merge(deps, assetId);
    if (outcome !== 'retry') return outcome;
    count(deps.metrics, ProcessingMetric.retries);
  }
  throw new ProjectionError(`projection of ${assetId} kept losing races`);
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
    for (let g = F + 1; g <= to; g++) {
      if (!gens.has(g)) {
        // A missing generation is corruption: alarm, and leave the asset for repair by rebuild.
        count(deps.metrics, ProcessingMetric.missingMarkers);
        throw new ProjectionError(`asset ${assetId} is missing pending marker ${g}`);
      }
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
      const item = await store.getObservationItem(m.occurrence);
      // An archive-only occurrence (its hot item expired or replaced) needs the S3 read path,
      // which arrives with ADR-0018. Refused and alarmed, never skipped.
      if (!item || item.instance !== m.occurrence.instance) {
        count(deps.metrics, ProcessingMetric.validationFailures);
        throw new ProjectionError(
          `occurrence ${m.occurrence.sourceId}/${m.occurrence.observationId}/${m.occurrence.instance} is not in the hot table`,
        );
      }
      const revision = String((item.observation as { schemaRevision?: unknown })?.schemaRevision);
      const schema = await store.getSchemaRevision(revision);
      if (!schema) throw new ProjectionError(`schema revision ${revision} is missing`);
      let occ;
      try {
        occ = validateStoredObservation(item, m.occurrence, schema.compiled, revision);
      } catch (err) {
        count(deps.metrics, ProcessingMetric.validationFailures);
        throw err;
      }
      for (const part of applyOccurrence(view, occ)) changed.get(m.sourceId)!.add(part);
    }

    // One compare-and-swap transaction per changed source; any loss restarts from the head.
    let lost = false;
    for (const [sourceId, parts] of changed) {
      if (parts.size === 0) continue;
      const view = views.get(sourceId)!;
      const result = await store.writeView(
        assetId,
        view,
        VIEW_PARTS.filter((p) => parts.has(p)),
        F,
      );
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
): Promise<'merged' | 'blocked' | 'current' | 'retry'> {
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
  if (same(head.mergeBlocked)) return 'blocked';

  const views = await store.getAllViews(assetId);
  const schema = await store.getSchemaRevision(pointers.schemaRevision);
  if (!schema)
    throw new ProjectionError(`active schema revision ${pointers.schemaRevision} is missing`);
  const registrations = new Map();
  for (const v of views) {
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
    deps.log.error('current record over budget; published a blocked envelope', { assetId, bytes });
  }
  const result = await store.commitMerge({
    assetId,
    read: { mergeGen: head.mergeGen, viewsVersion: head.viewsVersion, assignGen: head.assignGen },
    state,
    blocked,
    current: blocked ? blockedEnvelope(record, bytes) : record,
    pointers,
  });
  if (result === 'conflict') return 'retry';
  return blocked ? 'blocked' : 'merged';
}
