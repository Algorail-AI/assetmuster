import { describe, expect, it } from 'vitest';

import { isValidEmail } from '../src/observation/values.js';

// The rule the check replaced. It stays here as the reference the new check must match.
const OLD = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

describe('isValidEmail', () => {
  it('accepts and refuses what the regular expression did', () => {
    const cases = [
      'a@b.c',
      'first.last@example.com',
      'a@b.c.d',
      'a@.b.c',
      'a@b..c',
      'a.@b.c',
      '!@!.!',
      '',
      '@',
      'a@',
      '@b.c',
      'a@b',
      'a@b.',
      'a@.b',
      'a@.',
      'a@@b.c',
      'a@b@c.d',
      'a b@c.d',
      'a@b.c ',
      ' a@b.c',
      'a@b\t.c',
      'a@b.c\n',
      'a@b\u00a0.c',
      '.@b.c',
      'a@b.c.',
    ];
    for (const c of cases) expect(isValidEmail(c), JSON.stringify(c)).toBe(OLD.test(c));
  });

  it('matches it on every string of up to six characters from a small alphabet', () => {
    // 299,593 strings. The alphabet holds both kinds of character the rule cares about (@, the
    // dot), ASCII and Unicode whitespace, and ordinary characters.
    const alphabet = ['a', '.', '@', ' ', '\t', '!', 'Z', '\u2003'];
    let level = [''];
    let checked = 0;
    let accepted = 0;
    for (let len = 0; len <= 6; len++) {
      for (const s of level) {
        const want = OLD.test(s);
        if (isValidEmail(s) !== want) expect(isValidEmail(s), JSON.stringify(s)).toBe(want);
        checked++;
        if (want) accepted++;
      }
      if (len < 6) level = level.flatMap((s) => alphabet.map((c) => s + c));
    }
    expect(checked).toBe(299593);
    // Both answers occur (768 accepted), so agreement means something.
    expect(accepted).toBe(768);
  });

  it('stays fast on the input that made the regular expression slow', () => {
    // 64,003 characters: the old expression took seconds on this; the check takes well under one.
    const v = '!@' + '!.'.repeat(32000) + ' ';
    const start = performance.now();
    expect(isValidEmail(v)).toBe(false);
    expect(performance.now() - start).toBeLessThan(200);
  });
});
