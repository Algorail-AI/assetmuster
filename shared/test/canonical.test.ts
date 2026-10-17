import { describe, expect, it } from 'vitest';
import { canonicalJson, CanonicalJsonError } from '../src/canonical/index.js';

describe('canonicalJson (RFC 8785)', () => {
  it('matches the RFC 8785 section 3.2.3 example', () => {
    const input = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],' +
        '"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/",' +
        '"literals":[null,true,false]}',
    ) as unknown;
    expect(canonicalJson(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],' +
        '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  it('sorts member names by UTF-16 code units (RFC 8785 section 3.2.3 sorting example)', () => {
    const input = {
      '€': 'Euro Sign',
      '\r': 'Carriage Return',
      דּ: 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      '😀': 'Emoji: Grinning Face',
      '\u0080': 'Control',
      ö: 'Latin Small Letter O With Diaeresis',
    };
    const order = Object.keys(JSON.parse(canonicalJson(input)) as object);
    // JSON.parse reorders integer-like keys, so compare the encoded text instead.
    expect(order).toContain('1');
    const encoded = canonicalJson(input);
    const positions = ['\r', '1', '\u0080', 'ö', '€', '😀', 'דּ'].map((k) =>
      encoded.indexOf(JSON.stringify(k)),
    );
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('formats numbers the ECMAScript way', () => {
    expect(canonicalJson([0, -0, 1, -1.5, 1e21, 1e-7, 123456789012345680000])).toBe(
      '[0,0,1,-1.5,1e+21,1e-7,123456789012345680000]',
    );
  });

  it('nests, omits undefined members, and is independent of insertion order', () => {
    expect(canonicalJson({ b: { y: 1, x: [true, null] }, a: 'z', c: undefined })).toBe(
      '{"a":"z","b":{"x":[true,null],"y":1}}',
    );
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
    expect(canonicalJson(Object.assign(Object.create(null) as object, { k: 1 }))).toBe('{"k":1}');
  });

  it.each([
    [Number.NaN, /not finite/],
    [Infinity, /not finite/],
    ['\ud800', /lone surrogate/],
    [{ ['\udc00']: 1 }, /lone surrogate/],
    [[1, undefined], /undefined/],
    [[1, , 2], /missing/],
    [new Array(2), /missing/],
    [new Date(0), /plain object/],
    [10n, /not JSON/],
    [() => 1, /not JSON/],
    [undefined, /not JSON/],
  ])('refuses %s', (value, message) => {
    expect(() => canonicalJson(value)).toThrow(CanonicalJsonError);
    expect(() => canonicalJson(value)).toThrow(message);
  });
});
