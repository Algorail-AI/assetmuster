/**
 * The change log (ADR-0017 section 8): belief history, what Muster believed and when. Each
 * published merge whose belief differs from the record it read appends one entry, in the same
 * transaction as the record, keyed by the merge generation it commits. Entries are never updated
 * or deleted, and a repair rebuild copies them (section 13). It is not a projection: it cannot be
 * rebuilt from evidence, because it records beliefs later evidence corrected.
 *
 * **What counts as a change** (as built, 2026-11-03; issue #76). A field changes when its value
 * changes, or the basis of the belief does: a different source wins, a different rule selects
 * it, or it falls back to the schema default. A newer report that repeats the same value under
 * the same source and rule is not a change, though the record then cites that newer report.
 * Also a change: the record being created, a source starting or stopping, artifacts added or
 * removed, the record becoming blocked or unblocked, and its curation state. Housekeeping is
 * not: `lastObservedAt`, `updatedAt`, per-source receipt times and the rule-version stamps. The
 * ADR's wording counted any provenance change, which would add an entry for every report.
 *
 * A blocked envelope carries no attributes, sources or artifacts (section 6). Entering a block
 * therefore records every value it displaced, leaving one records every value it restores, and
 * sources and artifacts are compared only between two published records.
 *
 * **Layout** (as built): `CHANGE#<assetId>` / `<generation, 12 digits>#<part>`, a partition of
 * its own rather than beside the record under `ASSET#<assetId>`, so the read role can list
 * history without listing an asset's views or ledger, and the processing roles can only add to
 * it. An entry larger than one item is split, by field, into at most three parts of at most
 * 350 KB. Beyond that it is one part listing only the changed field names, flagged `truncated`,
 * with as many names as fit and a count of the rest (`changedFieldsOmitted`).
 *
 * An artifact is recorded by its hash, source and kind only, each of bounded length: its media
 * type has no length limit, and the record already holds the full reference. So an entry's
 * first part, without its field changes, is always far below the budget.
 */
import { canonicalJson } from '@muster/shared';
import { estimateItemBytes } from '../store/item-size.js';
import { processingKeys } from './keys.js';

/**
 * An entry already exists at the generation a merge commits, while the head's own conditions held:
 * only corruption or tampering explains it (INV-D8). Counted as `Corruption` and never retried.
 */
export class ChangeLogCollision extends Error {
  constructor(assetId: string, mergeGen: number) {
    super(`asset ${assetId} already has a change-log entry at generation ${mergeGen}`);
    this.name = 'ChangeLogCollision';
  }
}

export const MAX_CHANGE_PARTS = 3;
export const MAX_CHANGE_PART_BYTES = 350 * 1024;

/**
 * Who appended the entry: a merge, a repair rebuild's publish (one per asset per run, showing
 * what the rebuild changed against the live record), or an evidence restore's publish (one per
 * asset, the first entry of its history: earlier history is not carried over).
 */
export type ChangeKind = 'merge' | 'rebuild' | 'restore';

/** A merged field as the current record holds it. */
export interface FieldState {
  value: unknown;
  provenance: unknown;
}

export interface FieldChange {
  field: string;
  /** Absent: the field had no value. */
  before?: FieldState;
  /** Absent: the field has no value now. */
  after?: FieldState;
}

export interface ChangeDiff {
  /** There was no record before. */
  created: boolean;
  /** Sorted by field name. */
  fields: FieldChange[];
  blocked?: { before: boolean; after: boolean };
  curationState?: { before?: string; after?: string };
  sources?: { added: string[]; removed: string[] };
  /** Artifacts by hash, source and kind (`compactArtifact`). */
  artifacts?: { added: unknown[]; removed: unknown[] };
}

/** An artifact reference as history records it: the bounded parts that identify it. */
function compactArtifact(a: unknown): Record<string, unknown> {
  const r = (a ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    (['sha256', 'sourceId', 'kind'] as const)
      .filter((k) => r[k] !== undefined)
      .map((k) => [k, r[k]]),
  );
}

export interface ChangeContext {
  assetId: string;
  /** The merge generation this entry belongs to: the one its transaction commits. */
  mergeGen: number;
  kind: ChangeKind;
  /** When Muster published this belief (ISO 8601). */
  at: string;
  /** The rebuild or restore run, for those kinds. */
  runId?: string;
}

export type ChangeItem = Record<string, unknown> & { pk: string; sk: string };

const byteCompare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

const attributesOf = (r: Record<string, unknown> | undefined) =>
  (r?.attributes && typeof r.attributes === 'object' ? r.attributes : {}) as Record<
    string,
    FieldState
  >;

/** The basis of a belief: the schema default, or the winning source and the rule that chose it. */
function basis(f: FieldState): string {
  const p = (f.provenance ?? {}) as Record<string, unknown>;
  return p.default === true
    ? canonicalJson(['default'])
    : canonicalJson([p.sourceId ?? null, p.rule ?? null]);
}

// A merged value is never undefined: an explicit null is a value, and an absent field has no entry.
const sameBelief = (a: FieldState, b: FieldState) =>
  canonicalJson(a.value ?? null) === canonicalJson(b.value ?? null) && basis(a) === basis(b);

function sourceIds(r: Record<string, unknown>): string[] {
  const list = Array.isArray(r.sources) ? (r.sources as { sourceId?: unknown }[]) : [];
  return list.map((s) => String(s.sourceId)).sort(byteCompare);
}

function setDiff<T>(before: T[], after: T[], key: (x: T) => string) {
  const b = new Map(before.map((x) => [key(x), x]));
  const a = new Map(after.map((x) => [key(x), x]));
  const order = (m: Map<string, T>, other: Map<string, T>) =>
    [...m.keys()]
      .filter((k) => !other.has(k))
      .sort(byteCompare)
      .map((k) => m.get(k)!);
  return { added: order(a, b), removed: order(b, a) };
}

/** What changed in belief between the record a merge read and the one it publishes. */
export function diffRecords(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
): ChangeDiff {
  const b = attributesOf(before);
  const a = attributesOf(after);
  const fields: FieldChange[] = [];
  for (const field of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort(byteCompare)) {
    const was = Object.hasOwn(b, field) ? b[field] : undefined;
    const now = Object.hasOwn(a, field) ? a[field] : undefined;
    if (was && now && sameBelief(was, now)) continue;
    fields.push({
      field,
      ...(was ? { before: { value: was.value, provenance: was.provenance } } : {}),
      ...(now ? { after: { value: now.value, provenance: now.provenance } } : {}),
    });
  }
  const diff: ChangeDiff = { created: !before, fields };
  const wasBlocked = before?.blocked === true;
  const isBlocked = after.blocked === true;
  if (before && wasBlocked !== isBlocked) diff.blocked = { before: wasBlocked, after: isBlocked };
  const cs = (r: Record<string, unknown> | undefined) =>
    typeof r?.curationState === 'string' ? r.curationState : undefined;
  if (before && cs(before) !== cs(after))
    diff.curationState = {
      ...(cs(before) !== undefined ? { before: cs(before) } : {}),
      ...(cs(after) !== undefined ? { after: cs(after) } : {}),
    };
  // A blocked envelope holds no sources or artifacts, so only two published records compare.
  if (before && !wasBlocked && !isBlocked) {
    const s = setDiff(sourceIds(before), sourceIds(after), (x) => x);
    if (s.added.length || s.removed.length) diff.sources = s;
    const list = (r: Record<string, unknown>) =>
      Array.isArray(r.artifacts) ? (r.artifacts as unknown[]) : [];
    const art = setDiff(list(before), list(after), (x) => canonicalJson(x));
    if (art.added.length || art.removed.length)
      diff.artifacts = {
        added: art.added.map(compactArtifact),
        removed: art.removed.map(compactArtifact),
      };
  }
  return diff;
}

/** Nothing but housekeeping changed: a merge appends no entry. */
export const unchanged = (d: ChangeDiff) =>
  !d.created &&
  d.fields.length === 0 &&
  !d.blocked &&
  !d.curationState &&
  !d.sources &&
  !d.artifacts;

/**
 * A value's size as a list element, as `estimateItemBytes` counts it: the value plus one byte.
 * As the only attribute of an item named `x`, it is the value plus the one-byte name: the same.
 */
const elementBytes = (v: unknown) => estimateItemBytes({ x: v });

/**
 * The entry's items, or none when a merge changed only housekeeping. A rebuild or restore entry
 * is always written, even when empty, so the history shows where it happened.
 */
export function changeItems(
  ctx: ChangeContext,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
): ChangeItem[] {
  const diff = diffRecords(before, after);
  if (ctx.kind === 'merge' && unchanged(diff)) return [];
  const rules = Object.fromEntries(
    ['schemaRevision', 'schemaVersion', 'registryVersion', 'mergeEngineVersion']
      .filter((k) => typeof after[k] === 'string')
      .map((k) => [k, after[k]]),
  );
  const common = (part: number, parts: number) => ({
    ...processingKeys.change(ctx.assetId, ctx.mergeGen, part),
    assetId: ctx.assetId,
    mergeGen: ctx.mergeGen,
    part,
    parts,
    kind: ctx.kind,
    at: ctx.at,
    ...(ctx.runId ? { runId: ctx.runId } : {}),
  });
  const header = {
    ...(typeof after.assetType === 'string' ? { assetType: after.assetType } : {}),
    // A merge's first record is the asset's creation; a rebuild or restore creates nothing.
    ...(diff.created && ctx.kind === 'merge' ? { created: true } : {}),
    ...(diff.blocked ? { blocked: diff.blocked } : {}),
    ...(diff.curationState ? { curationState: diff.curationState } : {}),
    ...(diff.sources ? { sources: diff.sources } : {}),
    ...(diff.artifacts ? { artifacts: diff.artifacts } : {}),
    rules,
  };

  // Pack the field changes, in field order, into at most three parts. The estimator is additive,
  // so a part's size is its empty form plus each change's size as a list element.
  const parts: FieldChange[][] = [[]];
  let size = estimateItemBytes({ ...common(0, MAX_CHANGE_PARTS), ...header, fields: [] });
  let fits = size <= MAX_CHANGE_PART_BYTES;
  for (const change of diff.fields) {
    if (!fits) break;
    const bytes = elementBytes(change);
    if (size + bytes <= MAX_CHANGE_PART_BYTES) {
      parts.at(-1)!.push(change);
      size += bytes;
      continue;
    }
    size = estimateItemBytes({ ...common(parts.length, MAX_CHANGE_PARTS), fields: [] }) + bytes;
    parts.push([change]);
    fits = parts.length <= MAX_CHANGE_PARTS && size <= MAX_CHANGE_PART_BYTES;
  }
  if (fits)
    return parts.map((fields, i) => ({
      ...common(i, parts.length),
      ...(i === 0 ? header : {}),
      fields,
    }));
  // Too large for three parts: the changed field names only, as many as fit, and how many not.
  // The header is bounded (sources, compact artifacts, rule versions), so the budget holds.
  const empty = { ...common(0, 1), ...header, fields: [], truncated: true, changedFields: [] };
  let used = estimateItemBytes({ ...empty, changedFieldsOmitted: diff.fields.length });
  const names: string[] = [];
  for (const f of diff.fields) {
    const bytes = elementBytes(f.field);
    if (used + bytes > MAX_CHANGE_PART_BYTES) break;
    names.push(f.field);
    used += bytes;
  }
  const omitted = diff.fields.length - names.length;
  return [
    { ...empty, changedFields: names, ...(omitted > 0 ? { changedFieldsOmitted: omitted } : {}) },
  ];
}
