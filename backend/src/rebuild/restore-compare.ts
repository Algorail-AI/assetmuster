/**
 * Compare a restore's fresh observations table with the live one it was restored from (ADR-0018,
 * `make smoke-restore`). Only possible when the live table survived, so only the smoke test uses
 * it; a real restore has nothing left to compare with.
 *
 * What the restore puts back: every hot observation item, every decision item still hot, and every
 * to-do. So batch receipts are left out, and so is any live item whose `ttl` is at or before the
 * cutoff: it has expired, and DynamoDB simply has not deleted it yet. An item that expires between
 * the cutoff and the comparison may already be gone from either table, so items whose `ttl` is at
 * or before the comparison time are left out on both sides; a restored item that had expired by
 * the cutoff is still a difference, since the restore must never write one. The one documented
 * difference is `archivedAt`, which a restored item carries as the cutoff instead of the time the
 * archiver confirmed it. A live item still pending archival cannot be compared (its archive may
 * not exist yet), so it is a difference: wait for the archiver before comparing.
 */
import { canonicalJson } from '@muster/shared';
import type { Item } from './compare.js';

export interface ObservationsComparison {
  equal: boolean;
  /** At most 50, each naming the item and how it differs. */
  differences: string[];
  differenceCount: number;
  /** Live items left out because they expired by the comparison time. */
  expired: number;
  items: { live: number; restored: number };
}

const MAX_DIFFERENCES = 50;
const RESTORED = ['SRC#', 'DECAUTO#', 'TODO#'];
const keyOf = (i: { pk: string; sk: string }) => `${i.pk} / ${i.sk}`;

const omit = (item: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(Object.entries(item).filter(([k]) => !keys.includes(k)));

/**
 * Compare by content, with `cutoff` the restore run's cutoff and `at` the time of the comparison
 * (both ISO 8601; `at` defaults to the cutoff).
 */
export function compareObservations(
  live: Item[],
  restored: Item[],
  cutoff: string,
  at: string = cutoff,
): ObservationsComparison {
  const seconds = (t: string, name: string) => {
    const s = Math.floor(Date.parse(t) / 1000);
    if (!Number.isFinite(s)) throw new Error(`the ${name} ${t} is not a time`);
    return s;
  };
  const cutoffSeconds = seconds(cutoff, 'cutoff');
  const atSeconds = Math.max(cutoffSeconds, seconds(at, 'comparison time'));
  const differences: string[] = [];
  let count = 0;
  const note = (d: string) => {
    count++;
    if (differences.length < MAX_DIFFERENCES) differences.push(d);
  };
  let expired = 0;
  const index = (items: Item[], side: 'live' | 'restored') => {
    const m = new Map<string, string>();
    for (const item of items) {
      if (!RESTORED.some((p) => item.pk.startsWith(p))) {
        if (side === 'restored') note(`restored, but not an item a restore writes: ${keyOf(item)}`);
        continue;
      }
      if (typeof item.ttl === 'number') {
        if (side === 'restored' && item.ttl <= cutoffSeconds) {
          note(`restored, but expired by the cutoff: ${keyOf(item)}`);
          continue;
        }
        if (item.ttl <= atSeconds) {
          if (side === 'live') expired++;
          continue;
        }
      }
      const todo = item.pk.startsWith('TODO#');
      if (side === 'live' && !todo && item.archivePending !== undefined) {
        note(`still pending archival in the live table: ${keyOf(item)}`);
        continue;
      }
      m.set(keyOf(item), canonicalJson(todo ? item : omit(item, ['archivedAt'])));
    }
    return m;
  };
  const a = index(live, 'live');
  const b = index(restored, 'restored');
  for (const [k, v] of a) {
    if (!b.has(k)) note(`only in the live table: ${k}`);
    else if (b.get(k) !== v) note(`differs: ${k}`);
  }
  for (const k of b.keys()) if (!a.has(k)) note(`only in the restored table: ${k}`);
  return {
    equal: count === 0,
    differences,
    differenceCount: count,
    expired,
    items: { live: a.size, restored: b.size },
  };
}
