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
 * none). Its values and provenance must still match. The rebuilt table's own entries are proven
 * against its records whatever the original holds (proof.ts). The re-merge pass (section 7) is what will
 * keep originals current; it is not built yet.
 *
 * **Belief history** (the change log, section 8) is carried, not rebuilt. After a repair rebuild,
 * every entry of the original must be in the rebuild unchanged, and the rebuild holds exactly one
 * more entry per asset: the run's own `rebuild` entry. After an evidence restore (`restore`), the
 * original's history is not carried over, so it is counted, not compared, and each asset holds
 * exactly one `restore` entry.
 */
import { canonicalJson } from '@muster/shared';
import { isUlid } from '../ids.js';
import { keyRef } from '../keys.js';
import { OWNER_KEY } from './claim.js';

export type Item = Record<string, unknown> & { pk: string; sk: string };

export interface Comparison {
  equal: boolean;
  /** At most 50, each naming the item (itemName) and how it differs. */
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
  /**
   * The highest generation of each asset's copied history, by asset id, when that history is
   * compared in other parts than the asset (spool.ts).
   */
  historyTop?: ReadonlyMap<string, number>;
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
  // Which run made the table (claim.ts): the rebuilt one's is checked by proof.ts, and the
  // original has one of its own when a rebuild made it too. Exactly this key, no other.
  if (item.pk === OWNER_KEY.pk && item.sk === OWNER_KEY.sk) return undefined;
  if (item.pk.startsWith('ASSET#')) {
    if (item.sk === 'HEAD') return omit(item, HEAD_HOUSEKEEPING);
    if (item.sk.startsWith('LEDGER#')) return omit(item, ['gen']);
    if (item.sk.startsWith('SRC#')) return omit(item, ['version']);
  }
  if (item.sk === 'CLAIM') return omit(item, ['version']);
  return item;
}

const keyOf = (i: { pk: string; sk: string }) => JSON.stringify([i.pk, i.sk]);

/** An asset, by its id once that is known to be one: a damaged id could hold any text. */
export const assetName = (id: string) =>
  isUlid(id) ? `asset ${id}` : `an asset with a malformed id (${keyRef(id)})`;

const KINDS: [pk: string, sk: string, kind: string][] = [
  ['ASSET#', 'HEAD', 'head'],
  ['ASSET#', 'CURRENT', 'current record'],
  ['ASSET#', 'LEDGER#', 'ledger entry'],
  ['ASSET#', 'SRC#', 'source view'],
  ['CHANGE#', '', 'history entry'],
  ['TYPE#', '', 'type listing'],
  ['IDX#', '', 'search entry'],
  ['ID#', '', 'identifier'],
];

/**
 * An item, for a message on a terminal or in a saved result: what it is, the asset its key names,
 * and a reference to the key. Never the key, which holds identifier and field values, and source
 * and observation ids.
 */
export function itemName({ pk, sk }: { pk: string; sk: string }): string {
  const kind = KINDS.find((k) => pk.startsWith(k[0]) && sk.startsWith(k[1]))?.[2] ?? 'item';
  const id = /^(?:ASSET|CHANGE)#(.*)$/s.exec(pk)?.[1] ?? /(?:^|#)ASSET#([^#]*)$/.exec(sk)?.[1];
  return `${kind}${id !== undefined && isUlid(id) ? ` of asset ${id}` : ''} (${keyRef({ pk, sk })})`;
}

function targetKeys(items: Item[]) {
  const out = new Map<string, unknown>();
  for (const i of items)
    if (i.sk === 'HEAD')
      out.set(i.pk, (i.mergedState as { targetKey?: unknown } | undefined)?.targetKey);
  return out;
}

/** Every part of one entry, each once: parts 0 to `parts - 1`. */
export function wholeEntry(parts: Item[]): boolean {
  const sorted = [...parts].sort((x, y) => Number(x.part) - Number(y.part));
  const n = Number(sorted[0]?.parts);
  return (
    sorted.length === n && sorted.every((p, i) => Number(p.part) === i && Number(p.parts) === n)
  );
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

  const differences: string[] = [];
  let count = 0;
  const note = (d: string) => {
    count++;
    if (differences.length < MAX_DIFFERENCES) differences.push(d);
  };
  const unreadable = new Set<string>();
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
      let content: string;
      try {
        content = canonicalJson(plain(form));
      } catch {
        // A difference by itself, also where there is nothing to compare it with. The error's text
        // could hold a value.
        const where = side === 'old' ? 'original' : 'rebuild';
        note(`has no canonical form, in the ${where}: ${itemName(item)}`);
        content = '';
        unreadable.add(keyOf(item));
      }
      m.set(keyOf(item), content);
    }
    return m;
  };
  const a = index(oldItems, 'old');
  const b = index(newItems, 'new');
  const named = (key: string) => {
    const [pk, sk] = JSON.parse(key) as [string, string];
    return itemName({ pk, sk });
  };
  let copied = 0;
  for (const [k, v] of a) {
    if (!b.has(k)) note(`only in the original: ${named(k)}`);
    else if (unreadable.has(k)) continue;
    else if (b.get(k) !== v) note(`differs: ${named(k)}`);
    else if (k.startsWith('["CHANGE#')) copied++;
  }
  // The run's own history entries are the only items the rebuild may add. Each asset holds one:
  // every part of it, from one run, above all its copied history, at its head's merge generation
  // (so the worker's next merge appends after it).
  const runParts = new Map<string, Item[]>();
  const copiedTop = new Map<string, number>();
  let runItems = 0;
  const byKey = new Map(newItems.map((i) => [keyOf(i), i]));
  for (const k of b.keys()) {
    const item = byKey.get(k)!;
    const id = item.pk.startsWith('CHANGE#') ? item.pk.slice('CHANGE#'.length) : undefined;
    if (a.has(k)) {
      if (id !== undefined)
        copiedTop.set(id, Math.max(copiedTop.get(id) ?? 0, Number(item.mergeGen) || 0));
      continue;
    }
    if (id !== undefined && item.kind === runKind) {
      runItems++;
      runParts.set(id, [...(runParts.get(id) ?? []), item]);
    } else note(`only in the rebuild: ${named(k)}`);
  }
  for (const head of newItems) {
    if (!head.pk.startsWith('ASSET#') || head.sk !== 'HEAD') continue;
    const id = head.pk.slice('ASSET#'.length);
    const parts = runParts.get(id) ?? [];
    runParts.delete(id);
    const gens = new Set(parts.map((p) => p.mergeGen));
    if (gens.size !== 1) {
      note(`${assetName(id)} has ${gens.size} ${runKind} entries in its history, not 1`);
      continue;
    }
    const gen = Number(parts[0]!.mergeGen);
    if (!wholeEntry(parts) || new Set(parts.map((p) => p.runId)).size !== 1)
      note(`${assetName(id)}: its ${runKind} entry is missing a part or mixes runs`);
    if (!(gen > Math.max(copiedTop.get(id) ?? 0, options.historyTop?.get(id) ?? 0)))
      note(`${assetName(id)}: its ${runKind} entry is not above its copied history`);
    if (head.mergeGen !== gen)
      note(
        `${assetName(id)}: its head is at generation ${Number(head.mergeGen)}, not its ${runKind} entry's ${gen}`,
      );
  }
  for (const id of runParts.keys())
    note(`a ${runKind} entry for ${assetName(id)}, which has no head`);
  return {
    equal: count === 0,
    differences,
    differenceCount: count,
    olderRules: older.size,
    history: { copied, runItems, notCarried },
    items: { old: a.size, new: b.size },
  };
}

/** One comparison of two tables compared in parts that share nothing (spool.ts). */
export function addComparison(total: Comparison, part: Comparison): Comparison {
  return {
    equal: total.equal && part.equal,
    differences: [...total.differences, ...part.differences].slice(0, MAX_DIFFERENCES),
    differenceCount: total.differenceCount + part.differenceCount,
    olderRules: total.olderRules + part.olderRules,
    history: {
      copied: total.history.copied + part.history.copied,
      runItems: total.history.runItems + part.history.runItems,
      notCarried: total.history.notCarried + part.history.notCarried,
    },
    items: { old: total.items.old + part.items.old, new: total.items.new + part.items.new },
  };
}
