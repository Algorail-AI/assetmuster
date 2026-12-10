import { describe, expect, it } from 'vitest';
import { admissionItemBytes, estimateItemBytes, MAX_ITEM_BYTES } from '../src/store/item-size.js';
import {
  archivedObservationItem,
  LARGEST_ARCHIVE_MARK,
  observationItem,
} from '../src/store/observation-item.js';
import { observation } from './archive-fakes.js';
import { referenceItemBytes, referenceNumberBytes } from './dynamo-item-size.js';

/** Numbers whose stored size is easy to get wrong. */
const NUMBERS = [
  0,
  1,
  -1,
  9,
  -9,
  10,
  -10,
  99,
  100,
  101,
  1010,
  5.5,
  -5.5,
  0.5,
  0.05,
  -0.001,
  123.456,
  1e-7,
  -1e-7,
  1e-130,
  -1e-130,
  1e21,
  1.5e300,
  2 ** 53 - 1,
  -(2 ** 53 - 1),
  1234567.891,
  0.1 + 0.2,
  1 / 3,
  -2 / 3,
  Number.EPSILON,
];

/** A small deterministic generator, so every run checks the same items. */
function generator(seed: number) {
  let s = seed;
  const next = () => (s = (s * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!;
  const value = (depth: number): unknown => {
    const r = next();
    if (depth > 4 || r < 0.35) return pick(NUMBERS);
    if (r < 0.5) return pick(['', 'a', 'héllo', '日本', '🙂🙂', 'x'.repeat(40)]);
    if (r < 0.6) return pick([true, false, null]);
    if (r < 0.8) return Array.from({ length: Math.floor(next() * 5) }, () => value(depth + 1));
    return Object.fromEntries(
      Array.from({ length: Math.floor(next() * 4) }, (_, i) => [
        pick(['k', 'ключ', `key${i}`]) + i,
        value(depth + 1),
      ]),
    );
  };
  return () => ({ pk: 'P', sk: 'S', v: value(0), w: value(0) });
}

describe('admissionItemBytes: the stored-size bound ingestion admits by', () => {
  it('never counts less than DynamoDB does, number by number', () => {
    for (const n of NUMBERS) {
      expect(referenceNumberBytes(n), String(n)).toBeGreaterThanOrEqual(1);
      expect(admissionItemBytes({ n }), String(n)).toBeGreaterThanOrEqual(
        referenceItemBytes({ n }),
      );
    }
    // The reference: one digit pair; a pair split by the point; a negative's terminator.
    expect(referenceNumberBytes(7)).toBe(2);
    expect(referenceNumberBytes(5.5)).toBe(3);
    expect(referenceNumberBytes(-1)).toBe(3);
    // The bound: decimal text plus 2.
    expect(admissionItemBytes({ n: -1 })).toBe(1 + 4);
    expect(admissionItemBytes({ n: 2 ** 53 - 1 })).toBe(1 + 18);
  });

  it('never counts less than DynamoDB does, for any shape of item', () => {
    const next = generator(7);
    for (let i = 0; i < 2000; i++) {
      const item = next();
      expect(admissionItemBytes(item), JSON.stringify(item)).toBeGreaterThanOrEqual(
        referenceItemBytes(item),
      );
    }
    // Lists, maps, names and strings by the documented rules, exactly.
    const plain = { pk: 'é', l: [[], {}], m: { ключ: 'v', b: true, z: null } };
    expect(admissionItemBytes(plain)).toBe(referenceItemBytes(plain));
  });

  it('counts nested short negative numbers well above their JSON size, and without a stack', () => {
    const nested = { pk: 'P', v: Array.from({ length: 1000 }, () => [[[-1]]]) };
    const json = Buffer.byteLength(JSON.stringify(nested));
    expect(referenceItemBytes(nested)).toBeGreaterThan(1.7 * json);
    expect(admissionItemBytes(nested)).toBeGreaterThanOrEqual(referenceItemBytes(nested));
    let deep: unknown = -1;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(admissionItemBytes({ deep })).toBe(4 + 100_000 * 4 + 4);
  });

  it('measures the observation item as written and as the archiver leaves it', () => {
    const hk = { instance: '01J0000000000000000000000A', archivePending: 'P07', hotUntil: 1 };
    const item = observationItem(observation(1), hk);
    const archived = archivedObservationItem(item);
    expect(archived).not.toHaveProperty('archivePending');
    expect(archived).toMatchObject(LARGEST_ARCHIVE_MARK);
    expect(item).not.toHaveProperty('ttl');
    // The archiver's own values (hotUntil as ttl, now as archivedAt) are never longer.
    expect(String(LARGEST_ARCHIVE_MARK.ttl).length).toBeGreaterThanOrEqual(
      String(4_102_444_800).length,
    );
    for (const t of [0, Date.now(), -8.64e15])
      expect(LARGEST_ARCHIVE_MARK.archivedAt.length).toBeGreaterThanOrEqual(
        new Date(t).toISOString().length,
      );
    expect(admissionItemBytes(archived)).toBeGreaterThan(admissionItemBytes(item));
    expect(admissionItemBytes(archived)).toBeGreaterThanOrEqual(referenceItemBytes(archived));
    expect(MAX_ITEM_BYTES).toBe(409_600);
  });
});

describe('estimateItemBytes', () => {
  it('follows the DynamoDB sizing rules and never undercounts against JSON-cheap shapes', () => {
    expect(estimateItemBytes({ pk: 'A' })).toBe(3); // name + 1-byte string
    expect(estimateItemBytes({ n: 7 })).toBe(1 + 2); // one digit + 1
    expect(estimateItemBytes({ b: true, z: null })).toBe(2 + 2);
    expect(estimateItemBytes({ l: [] })).toBe(1 + 3);
    expect(estimateItemBytes({ l: [[], []] })).toBe(1 + 3 + 2 * (1 + 3));
    expect(estimateItemBytes({ m: { k: 'v' } })).toBe(1 + 3 + 1 + 1 + 1);
    expect(estimateItemBytes({ s: 'héllo' })).toBe(1 + 6); // UTF-8 bytes, no quotes
    const nested = { d: Array.from({ length: 1000 }, () => []) };
    expect(estimateItemBytes(nested)).toBeGreaterThan(Buffer.byteLength(JSON.stringify(nested)));
    let deep: unknown = [];
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(estimateItemBytes({ deep })).toBe(4 + 100_000 * 4 + 3); // no recursion limit
    const digits = { d: Array.from({ length: 1000 }, (_, i) => i % 10) };
    expect(estimateItemBytes(digits)).toBeGreaterThan(Buffer.byteLength(JSON.stringify(digits)));
  });
});
