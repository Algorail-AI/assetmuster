/**
 * Source views as last-writer-wins registers (ADR-0017 section 6). Applying an occurrence keeps,
 * per register, the touch with the greatest order key, so the result is the same as replaying the
 * source's observations in order, whatever order they arrive in, and applying one twice changes
 * nothing.
 */
import { canonicalJson, encodeKeyComponent } from '@muster/shared';
import { SEQ_AUTO, type ViewPart } from './keys.js';
import type { FieldRegister, Occurrence, Origin, SourceView } from './model.js';
import { byteCompare } from './resolve.js';

export function emptyView(sourceId: string): SourceView {
  return { sourceId, values: {}, origins: {}, versions: { VALUES: 0, ORIGINS: 0, ARTIFACTS: 0 } };
}

/** The order key: key-encoded `(observedAt, receivedAt, observationId)`, then instance and seq. */
export function orderKey(o: Origin, instance: string): string[] {
  return [
    encodeKeyComponent(o.observedAt),
    encodeKeyComponent(o.receivedAt),
    encodeKeyComponent(o.observationId),
    instance,
    o.seq,
  ];
}

export function compareOrder(a: string[], b: string[]): number {
  for (let i = 0; i < a.length; i++) {
    const c = byteCompare(a[i]!, b[i]!);
    if (c !== 0) return c;
  }
  return 0;
}

export function originOf(occ: Occurrence, seq = SEQ_AUTO): Origin {
  return {
    observationId: occ.observationId,
    observedAt: occ.observation.observedAt,
    receivedAt: occ.receivedAt,
    seq,
    schemaRevision: occ.observation.schemaRevision,
    schemaVersion: occ.observation.schemaVersion,
  };
}

/** Which view items an application changed. */
export type ChangedParts = Set<ViewPart>;

/** Apply one occurrence to a source view, in place. Returns the parts whose content changed. */
export function applyOccurrence(view: SourceView, occ: Occurrence): ChangedParts {
  const before = {
    VALUES: canonicalJson(view.values),
    ORIGINS: canonicalJson({ origins: view.origins, latest: view.latest ?? null }),
    ARTIFACTS: canonicalJson(view.artifacts ?? null),
  };
  const origin = originOf(occ);
  const key = orderKey(origin, occ.instance);
  // Origins of the occurrences the registers name, plus this one, to compare order keys.
  const origins: Record<string, Origin> = { ...view.origins, [occ.instance]: origin };
  const wins = (current: string | undefined) => {
    if (current === undefined) return true;
    const o = origins[current];
    // A register naming an origin we do not hold is corrupt; never let it block newer data.
    if (!o) return true;
    return compareOrder(key, orderKey(o, current)) > 0;
  };

  const obs = occ.observation;
  const touched: [string, FieldRegister][] = [];
  if (obs.observationMode === 'patch') {
    for (const [field, v] of Object.entries(obs.attributes))
      touched.push([field, { i: occ.instance, v }]);
  } else {
    // Snapshot: every field in the frozen scope; present is set, absent is retracted.
    for (const field of obs.scope) {
      touched.push([
        field,
        Object.hasOwn(obs.attributes, field)
          ? { i: occ.instance, v: obs.attributes[field] }
          : { i: occ.instance, tomb: true },
      ]);
    }
  }
  for (const [field, reg] of touched) if (wins(view.values[field]?.i)) view.values[field] = reg;

  // Snapshot always touches the list (absent means empty); patch only when it carries the
  // `artifacts` member, so an explicit empty list clears it and an omitted one leaves it.
  const artifacts = obs.artifacts ?? [];
  const touchesArtifacts = obs.observationMode === 'snapshot' || obs.artifacts !== undefined;
  if (touchesArtifacts && wins(view.artifacts?.i))
    view.artifacts = { i: occ.instance, list: artifacts };
  if (wins(view.latest)) view.latest = occ.instance;

  // Keep only referenced origins, so equal register states produce identical items.
  const referenced = new Set<string>(Object.values(view.values).map((r) => r.i));
  if (view.artifacts) referenced.add(view.artifacts.i);
  if (view.latest) referenced.add(view.latest);
  view.origins = Object.fromEntries([...referenced].sort(byteCompare).map((i) => [i, origins[i]!]));

  const changed: ChangedParts = new Set();
  if (canonicalJson(view.values) !== before.VALUES) changed.add('VALUES');
  if (canonicalJson({ origins: view.origins, latest: view.latest ?? null }) !== before.ORIGINS)
    changed.add('ORIGINS');
  if (canonicalJson(view.artifacts ?? null) !== before.ARTIFACTS) changed.add('ARTIFACTS');
  return changed;
}
