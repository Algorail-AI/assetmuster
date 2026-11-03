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
 *
 * **Belief history** (the change log, section 8) is carried, not rebuilt. After a repair rebuild,
 * every entry of the original must be in the rebuild unchanged, and the rebuild holds exactly one
 * more entry per asset: the run's own `rebuild` entry. After an evidence restore (`restore`), the
 * original's history is not carried over, so it is counted, not compared, and each asset holds
 * exactly one `restore` entry.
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
  /**
   * Change-log items: equal in both tables (`copied`), the run's own entries' items (`runItems`),
   * and the original's left out of a restore's comparison (`notCarried`).
   */
  history: { copied: number; runItems: number; notCarried: number };
  items: { old: number; new: number };
}

export interface CompareOptions {
  /** The rebuilt table came from an evidence restore, which does not carry history over. */
  restore?: boolean;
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

export function compareInventories(
  oldItems: Item[],
  newItems: Item[],
  options: CompareOptions = {},
): Comparison {
  const runKind = options.restore ? 'restore' : 'rebuild';
  let notCarried = 0;
  const oldTargets = targetKeys(oldItems);
  const newTargets = targetKeys(newItems);
  const older = new Set<string>();
  for (const [pk, t] of oldTargets)
    if (newTargets.has(pk) && newTargets.get(pk) !== t) older.add(pk);

  const index = (items: Item[], side: 'old' | 'new') => {
    const m = new Map<string, string>();
    for (const item of items) {
      if (item.pk.startsWith('IDX#') && older.has(`ASSET#${String(item.assetId)}`)) continue;
      if (side === 'old' && options.restore && item.pk.startsWith('CHANGE#')) {
        notCarried++;
        continue;
      }
      let form = logical(item);
      if (!form) continue;
      if (item.sk === 'CURRENT' && older.has(item.pk)) form = withoutRuleStamps(form);
      m.set(keyOf(item), canonicalJson(plain(form)));
    }
    return m;
  };
  const a = index(oldItems, 'old');
  const b = index(newItems, 'new');
  const differences: string[] = [];
  let count = 0;
  const note = (d: string) => {
    count++;
    if (differences.length < MAX_DIFFERENCES) differences.push(d);
  };
  let copied = 0;
  for (const [k, v] of a) {
    if (!b.has(k)) note(`only in the original: ${k}`);
    else if (b.get(k) !== v) note(`differs: ${k}`);
    else if (k.startsWith('CHANGE#')) copied++;
  }
  // The run's own history entries are the only items the rebuild may add: one entry per asset.
  const runGens = new Map<string, Set<unknown>>();
  let runItems = 0;
  const byKey = new Map(newItems.map((i) => [keyOf(i), i]));
  for (const k of b.keys()) {
    if (a.has(k)) continue;
    const item = byKey.get(k)!;
    if (item.pk.startsWith('CHANGE#') && item.kind === runKind) {
      runItems++;
      const id = item.pk.slice('CHANGE#'.length);
      runGens.set(id, (runGens.get(id) ?? new Set()).add(item.mergeGen));
    } else note(`only in the rebuild: ${k}`);
  }
  for (const item of newItems) {
    if (!item.pk.startsWith('ASSET#') || item.sk !== 'HEAD') continue;
    const id = item.pk.slice('ASSET#'.length);
    const n = runGens.get(id)?.size ?? 0;
    if (n !== 1) note(`asset ${id} has ${n} ${runKind} entries in its history, not 1`);
    runGens.delete(id);
  }
  for (const id of runGens.keys()) note(`a ${runKind} entry for ${id}, which has no head`);
  return {
    equal: count === 0,
    differences,
    differenceCount: count,
    olderRules: older.size,
    history: { copied, runItems, notCarried },
    items: { old: a.size, new: b.size },
  };
}
