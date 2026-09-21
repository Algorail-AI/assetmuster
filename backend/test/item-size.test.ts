import { describe, expect, it } from 'vitest';
import { estimateItemBytes } from '../src/store/item-size.js';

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
