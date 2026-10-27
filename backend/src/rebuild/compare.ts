/**
 * Compare two inventory tables' logical content (ADR-0017 section 13, acceptance): source views,
 * current records or blocked envelopes, claims and lookups with owners and raw spellings, type
 * listings, field-index entries, heads' identity and source sets, and the set of ledger entries.
 *
 * Only documented housekeeping is excluded: versions, generations, guard counters, merge state
 * and pending markers. One more allowance, reported as a count: an asset whose original current
 * record was merged under older rules (an earlier schema revision, registry version or merge
 * engine than the rebuild's) is compared without those version stamps, and without its
 * field-index entries, which follow the rules they were merged under (a `merge-1` record has
 * none). Its values and provenance must still match. The re-merge pass (section 7) is what will
 * keep originals current; it is not built yet.
 */
import { canonicalJson } from '@muster/shared';

export type Item = Record<string, unknown> & { pk: string; sk: string };

export interface Comparison {
  equal: boolean;
  /** At most 50, each naming the item and how it differs. */
  differences: string[];
  differenceCount: number;
  /** Assets compared without rule-version stamps, because the original was merged under older rules. */
  olderRules: number;
  items: { old: number; new: number };
}

const HEAD_HOUSEKEEPING = [
  'assignGen',
  'foldedGen',
  'viewsVersion',
  'mergeGen',
  'mergedState',
  'mergeBlocked',
  'projectPendingShard',
  'projectPendingAt',
  'rebuiltBy',
];
const RULE_STAMPS = ['schemaRevision', 'schemaVersion', 'registryVersion', 'mergeEngineVersion'];
const MAX_DIFFERENCES = 50;

/** Sets become sorted lists, so canonical JSON can compare them. */
function plain(value: unknown): unknown {
  if (value instanceof Set) return [...value].map(plain).sort();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}

const omit = (item: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(Object.entries(item).filter(([k]) => !keys.includes(k)));

function withoutRuleStamps(current: Record<string, unknown>) {
  const out = omit(current, RULE_STAMPS);
  const attrs = current.attributes as Record<string, Record<string, unknown>> | undefined;
  if (attrs)
    out.attributes = Object.fromEntries(
      Object.entries(attrs).map(([name, f]) => [
        name,
        { ...f, provenance: omit((f.provenance ?? {}) as Record<string, unknown>, RULE_STAMPS) },
      ]),
    );
  return out;
}

/** The logical form of an item, or undefined for housekeeping-only items. */
function logical(item: Item): Record<string, unknown> | undefined {
  if (item.pk.startsWith('PENDING#') || item.sk === 'GUARD') return undefined;
  if (item.pk.startsWith('ASSET#')) {
    if (item.sk === 'HEAD') return omit(item, HEAD_HOUSEKEEPING);
    if (item.sk.startsWith('LEDGER#')) return omit(item, ['gen']);
    if (item.sk.startsWith('SRC#')) return omit(item, ['version']);
  }
  if (item.sk === 'CLAIM') return omit(item, ['version']);
  return item;
}

const keyOf = (i: { pk: string; sk: string }) => `${i.pk} / ${i.sk}`;

function targetKeys(items: Item[]) {
  const out = new Map<string, unknown>();
  for (const i of items)
    if (i.sk === 'HEAD')
      out.set(i.pk, (i.mergedState as { targetKey?: unknown } | undefined)?.targetKey);
  return out;
}

export function compareInventories(oldItems: Item[], newItems: Item[]): Comparison {
  const oldTargets = targetKeys(oldItems);
  const newTargets = targetKeys(newItems);
  const older = new Set<string>();
  for (const [pk, t] of oldTargets)
    if (newTargets.has(pk) && newTargets.get(pk) !== t) older.add(pk);

  const index = (items: Item[]) => {
    const m = new Map<string, string>();
    for (const item of items) {
      if (item.pk.startsWith('IDX#') && older.has(`ASSET#${String(item.assetId)}`)) continue;
      let form = logical(item);
      if (!form) continue;
      if (item.sk === 'CURRENT' && older.has(item.pk)) form = withoutRuleStamps(form);
      m.set(keyOf(item), canonicalJson(plain(form)));
    }
    return m;
  };
  const a = index(oldItems);
  const b = index(newItems);
  const differences: string[] = [];
  let count = 0;
  const note = (d: string) => {
    count++;
    if (differences.length < MAX_DIFFERENCES) differences.push(d);
  };
  for (const [k, v] of a) {
    if (!b.has(k)) note(`only in the original: ${k}`);
    else if (b.get(k) !== v) note(`differs: ${k}`);
  }
  for (const k of b.keys()) if (!a.has(k)) note(`only in the rebuild: ${k}`);
  return {
    equal: count === 0,
    differences,
    differenceCount: count,
    olderRules: older.size,
    items: { old: a.size, new: b.size },
  };
}
