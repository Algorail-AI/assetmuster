/**
 * Merge (ADR-0017 section 9; data-model 5): a pure function of the source views, the rules, and
 * the registrations. It reads no clock: `updatedAt` is the latest receipt among its inputs, so the
 * same evidence and rules always give the same record, and a rebuild reproduces it byte for byte.
 *
 * Not in this batch, by design: manual overrides (Phase 3; `manual_then_precedence` therefore
 * behaves as `precedence`), the change log (section 8), findings (section 9). The field-index
 * entries are derived from the record this builds (field-index.ts) and written with it.
 */
import type { ArtifactReference, CompiledSchema, FieldDefinition } from '@muster/shared';
import type { SourceRecord } from '../store/types.js';
import { MERGE_ENGINE_VERSION, type Origin, type SourceView } from './model.js';
import type { FrozenSchema } from './ports.js';
import { byteCompare } from './resolve.js';
import { compareOrder, orderKey } from './views.js';

export interface MergeInputs {
  assetId: string;
  assetType: string;
  views: SourceView[];
  schema: FrozenSchema;
  registryVersion: string;
  /** Each viewed source's registration at `registryVersion`. A missing one is a retryable failure. */
  registrations: Map<string, SourceRecord>;
}

export interface Provenance {
  sourceId: string;
  observationId: string;
  instance: string;
  receivedAt: string;
  observedAt: string;
  rule: string;
  /** The revision and version the winning observation was accepted under. */
  frozenSchemaRevision: string;
  frozenSchemaVersion: string;
  /** The revision and version this merge applied. */
  schemaRevision: string;
  schemaVersion: string;
  registryVersion: string;
  mergeEngineVersion: string;
}

export interface DefaultProvenance {
  default: true;
  rule: string;
  schemaRevision: string;
}

export interface MergedField {
  value: unknown;
  provenance: Provenance | DefaultProvenance;
}

interface Candidate {
  sourceId: string;
  value: unknown;
  instance: string;
  origin: Origin;
}

/** `<schemaRevision>|<registryVersion>|<mergeEngineVersion>` (section 6). */
export function targetKeyOf(schemaRevision: string, registryVersion: string): string {
  return `${schemaRevision}|${registryVersion}|${MERGE_ENGINE_VERSION}`;
}

/** The merge engine number a target key names (`…|merge-2` is 2), or undefined. */
export function engineOf(targetKey: string | undefined): number | undefined {
  const m = /\|merge-(\d+)$/.exec(targetKey ?? '');
  return m ? Number(m[1]) : undefined;
}

/** Whether a target key names a newer merge engine than this code's. */
export const newerEngine = (targetKey: string | undefined): boolean =>
  (engineOf(targetKey) ?? 0) > engineOf(`|${MERGE_ENGINE_VERSION}`)!;

function strategyOf(schema: CompiledSchema, field: FieldDefinition) {
  return field.merge?.strategy ?? schema.document.defaults.mergeStrategy;
}

/** Ranking: list position, priority (higher wins), order key (later wins), source id (smaller wins). */
function rankBy(
  strategy: string,
  field: FieldDefinition,
  registrations: Map<string, SourceRecord>,
): (a: Candidate, b: Candidate) => number {
  const list = field.merge?.sourcePriority ?? [];
  const pos = (s: string) => {
    const i = list.indexOf(s);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const priority = (s: string) => registrations.get(s)?.defaultPriority ?? 100;
  const byOrder = (a: Candidate, b: Candidate) =>
    compareOrder(orderKey(b.origin, b.instance), orderKey(a.origin, a.instance));
  return (a, b) => {
    if (strategy !== 'freshest') {
      const p = pos(a.sourceId) - pos(b.sourceId);
      if (p !== 0) return p;
      const q = priority(b.sourceId) - priority(a.sourceId);
      if (q !== 0) return q;
    }
    return byOrder(a, b) || byteCompare(a.sourceId, b.sourceId);
  };
}

/** Artifact order: the full tuple, an absent element sorting first (section 9). */
function compareArtifact(a: ArtifactReference, b: ArtifactReference): number {
  const parts = (x: ArtifactReference) => [x.sha256, x.uri, x.kind, x.mediaType, x.bytes];
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < pa.length; i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const c = typeof x === 'number' ? x - (y as number) : byteCompare(String(x), String(y));
    if (c !== 0) return c;
  }
  return 0;
}

export function mergeRecord(input: MergeInputs): Record<string, unknown> {
  const { schema, views, registrations, registryVersion } = input;
  const compiled = schema.compiled;
  const views_ = [...views].sort((a, b) => byteCompare(a.sourceId, b.sourceId));

  // Every field any view holds, plus every applicable field with a default.
  const names = new Set<string>();
  for (const v of views_) for (const f of Object.keys(v.values)) names.add(f);
  for (const f of compiled.fieldsByAssetType.get(input.assetType) ?? [])
    if (f.default !== undefined) names.add(f.name);

  const attributes: Record<string, MergedField> = {};
  for (const name of [...names].sort(byteCompare)) {
    const field = compiled.fields.get(name);
    // A field the active schema does not define cannot be presented (schemas never remove fields).
    if (!field) continue;
    const strategy = strategyOf(compiled, field);
    let candidates: Candidate[] = [];
    for (const v of views_) {
      const reg = v.values[name];
      if (!reg || 'tomb' in reg) continue;
      const origin = v.origins[reg.i];
      if (!origin) continue;
      candidates.push({ sourceId: v.sourceId, value: reg.v, instance: reg.i, origin });
    }
    if (strategy === 'authoritative_only') {
      const named = new Set(field.merge?.authoritativeSources ?? []);
      candidates = candidates.filter(
        (c) =>
          named.has(c.sourceId) ||
          (registrations.get(c.sourceId)?.authoritativeFields ?? []).includes(name),
      );
    }
    candidates.sort(rankBy(strategy, field, registrations));
    const winner = candidates[0];
    if (winner) {
      attributes[name] = {
        value: winner.value,
        provenance: {
          sourceId: winner.sourceId,
          observationId: winner.origin.observationId,
          instance: winner.instance,
          receivedAt: winner.origin.receivedAt,
          observedAt: winner.origin.observedAt,
          rule: `${strategy}:${name}`,
          frozenSchemaRevision: winner.origin.schemaRevision,
          frozenSchemaVersion: winner.origin.schemaVersion,
          schemaRevision: schema.revision,
          schemaVersion: schema.schemaVersion,
          registryVersion,
          mergeEngineVersion: MERGE_ENGINE_VERSION,
        },
      };
    } else if (field.default !== undefined) {
      attributes[name] = {
        value: field.default,
        provenance: { default: true, rule: `default:${name}`, schemaRevision: schema.revision },
      };
    }
  }

  // Artifacts from every source, ordered by the full tuple, one per SHA-256, first 50.
  const all: (ArtifactReference & { sourceId: string })[] = [];
  for (const v of views_)
    for (const a of v.artifacts?.list ?? []) all.push({ ...a, sourceId: v.sourceId });
  all.sort((a, b) => compareArtifact(a, b) || byteCompare(a.sourceId, b.sourceId));
  const seen = new Set<string>();
  const artifacts = all.filter((a) => !seen.has(a.sha256) && seen.add(a.sha256)).slice(0, 50);

  const sources = views_.map((v) => {
    const latest = v.latest ? v.origins[v.latest] : undefined;
    return {
      sourceId: v.sourceId,
      ...(latest ? { lastObservedAt: latest.observedAt, lastReceivedAt: latest.receivedAt } : {}),
    };
  });
  const maxOf = (xs: (string | undefined)[]) =>
    xs
      .filter((x): x is string => !!x)
      .sort(byteCompare)
      .at(-1);
  const lastObservedAt = maxOf(sources.map((s) => s.lastObservedAt));
  const updatedAt = maxOf(views_.flatMap((v) => Object.values(v.origins).map((o) => o.receivedAt)));

  return {
    assetId: input.assetId,
    assetType: input.assetType,
    curationState: 'discovered',
    ...(lastObservedAt ? { lastObservedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    attributes,
    artifacts,
    sources,
    schemaRevision: schema.revision,
    schemaVersion: schema.schemaVersion,
    registryVersion,
    mergeEngineVersion: MERGE_ENGINE_VERSION,
  };
}

/** The bounded record published when the full one would exceed its budget (section 6). */
export function blockedEnvelope(
  record: Record<string, unknown>,
  bytes: number,
): Record<string, unknown> {
  const keep = ['assetId', 'assetType', 'curationState', 'lastObservedAt', 'updatedAt'];
  return {
    ...Object.fromEntries(keep.filter((k) => k in record).map((k) => [k, record[k]])),
    blocked: true,
    sizes: { record: bytes },
    schemaRevision: record.schemaRevision,
    registryVersion: record.registryVersion,
    mergeEngineVersion: record.mergeEngineVersion,
  };
}
