import { describe, expect, it } from 'vitest';
import { compilePattern, matcherFor, patternProblem } from '../src/pattern/index.js';

/** Patterns that make JavaScript's RegExp backtrack exponentially. */
const CATASTROPHIC = [
  '^(a+)+$',
  '^((a+))+$',
  '^(a|aa)+$',
  '^((a|aa))+$',
  '^(a?a?)+$',
  '^\\d+\\d+\\d+\\d+\\d+\\d+\\d+$',
  '^(a+a+a+a+a+a+)$',
  '^a+aa+aa+aa+aa+aa+$',
  '^\\x61+\\x61+\\x61+\\x61+\\x61+\\x61+$',
  '(x*)*y',
  '.*x*y',
];

describe('pattern engine', () => {
  it('matches catastrophic patterns in bounded time', () => {
    const input = 'a'.repeat(1000) + '!';
    const digits = '1'.repeat(1000) + '!';
    for (const source of CATASTROPHIC) {
      const m = compilePattern(source);
      const started = process.hrtime.bigint();
      const result = m.test(source.includes('\\d') ? digits : input);
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      expect(result, source).toBe(false);
      expect(ms, `${source} took ${ms}ms`).toBeLessThan(200);
    }
  });

  it('agrees with RegExp on ordinary patterns and inputs', () => {
    const cases: [string, string[]][] = [
      ['^[A-Z0-9-]{3,32}$', ['ABC', 'AB', 'abc', 'A-1', 'A'.repeat(32), 'A'.repeat(33), '']],
      [
        '^arn:[a-z0-9-]+:[a-z0-9-]+:[a-z0-9-]*:[0-9]{0,12}:.+$',
        [
          'arn:aws:s3:::bucket',
          'arn:aws-us-gov:iam::123456789012:role/x',
          'arn:aws:s3',
          'my-database',
        ],
      ],
      ['^(dev|prod)-[0-9]+$', ['dev-1', 'prod-22', 'stage-1', 'dev-', 'dev-1x']],
      ['a+b*c?', ['a', 'ab', 'xxabcxx', 'b', 'c', '']],
      ['^\\s*\\S+$', ['  x', 'x', '  ', 'x y', ' x']],
      ['^[^@\\s]+@[^@\\s]+$', ['a@b', 'a b@c', '@b', 'a@', 'ab@cd.e']],
      ['^(FDO|FOC)[0-9A-Z]{8}$', ['FDO2345X1YZ', 'FOC12345678', 'FDO1234567', 'fdo2345X1YZ']],
      ['^[a-z]+(\\.[a-z]+)*$', ['host', 'host.example.com', 'host.', '.host', 'Host']],
      ['\\d{4}-\\d{2}-\\d{2}', ['2026-09-07', 'x2026-09-07y', '2026-9-7']],
      ['^(ab)+$', ['ab', 'abab', 'aba', '']],
      ['^a{2,3}$', ['a', 'aa', 'aaa', 'aaaa']],
      ['^a{2}$', ['a', 'aa', 'aaa']],
      ['^a{2,}$', ['a', 'aa', 'aaaaaa']],
      ['^.$', ['a', 'é', '\u{1F600}', 'ab', '\n']],
      ['^[\\u00e0-\\u00ff]+$', ['éè', 'e', '']],
      ['^\\w+@\\w+\\.\\w+$', ['a_1@b.c', 'a-1@b.c', 'ä@b.c']],
      ['^(?:a|b)*?c$', ['c', 'abc', 'abd']],
      ['^[.]$', ['.', 'a']],
      ['^\\.$', ['.', 'a']],
      ['^[a-]+$', ['a-a', 'b']],
      ['^[-a]+$', ['-a', 'b']],
      ['^[\\]]+$', [']]', 'a']],
      ['^a\\]$', ['a]', 'a']],
      ['^a\\}$', ['a}', 'a']],
      ['^\\t\\n$', ['\t\n', 'tn']],
      ['x|y|^$', ['x', 'y', '', 'z']],
    ];
    for (const [source, inputs] of cases) {
      const m = compilePattern(source);
      const re = new RegExp(source, 'u'); // the engine works on code points, like RegExp's u flag
      for (const input of inputs) {
        expect(m.test(input), `${source} on ${JSON.stringify(input)}`).toBe(re.test(input));
      }
    }
  });

  it('refuses unsupported syntax with a plain message', () => {
    for (const [source, message] of [
      ['^(a)\\1$', /backreferences/],
      ['(?=a)b', /lookaround/],
      ['(?<name>a)', /lookaround|named/],
      ['\\bword\\b', /word boundaries/],
      ['\\p{L}+', /not supported/],
      ['a{200}', /above 100/],
      ['a{3,2}', /max below min/],
      ['(a', /unbalanced/],
      ['a)', /unexpected/],
      ['[a', /unterminated/],
      ['*a', /unexpected/],
      ['a\\', /backslash/],
      ['x'.repeat(501), /longer than 500/],
      ['^*$', /anchor cannot be repeated|unexpected/],
      ['^a]$', /unexpected '\]'/],
      ['^a}$', /unexpected '\}'/],
    ] as const) {
      expect(patternProblem(source), source).toMatch(message);
    }
  });

  it('bounds the state count', () => {
    expect(patternProblem('(a{100}){100}')).toMatch(/too complex/);
  });

  it('caches matchers', () => {
    expect(matcherFor('^a$')).toBe(matcherFor('^a$'));
  });
});

describe('pattern engine: compile bounds and Unicode semantics', () => {
  it('bounds compilation work, not just emitted states', () => {
    const started = process.hrtime.bigint();
    expect(patternProblem('(((((()){100}){100}){100}){100}){100}')).toMatch(/too complex/);
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(500);
  });

  it('treats non-BMP literals and surrogate escape pairs as one character', () => {
    const emoji = String.fromCodePoint(0x1f600);
    expect(compilePattern(`^${emoji}$`).test(emoji)).toBe(true);
    expect(compilePattern('^\\uD83D\\uDE00$').test(emoji)).toBe(true);
    expect(compilePattern(`^[${emoji}]$`).test(emoji)).toBe(true);
    expect(compilePattern('^.$').test(emoji)).toBe(true);
    expect(compilePattern(`^${emoji}{2}$`).test(emoji + emoji)).toBe(true);
  });

  it('does not treat NUL as whitespace', () => {
    const nul = String.fromCharCode(0);
    expect(compilePattern('^\\s$').test(nul)).toBe(false);
    expect(compilePattern('^\\S$').test(nul)).toBe(true);
    expect(compilePattern('^[\\s]$').test(nul)).toBe(false);
    expect(compilePattern('^[^\\s]$').test(nul)).toBe(true);
  });

  it('rejects malformed classes and escapes that Unicode-mode RegExp rejects', () => {
    expect(patternProblem('^[\\d-a]$')).toMatch(/single characters/);
    expect(patternProblem('^\\01$')).toMatch(/followed by a digit/);
    expect(patternProblem('^[a-\\d]$')).toMatch(/single characters/);
  });

  it('supports empty and universal classes with Unicode-mode semantics', () => {
    expect(compilePattern('^[^]$').test('\n')).toBe(true);
    expect(compilePattern('^[^]$').test('a')).toBe(true);
    expect(compilePattern('^[]$').test('a')).toBe(false);
    expect(compilePattern('^[]$').test('')).toBe(false);
    expect(compilePattern('^[\\]]$').test(']')).toBe(true);
  });
});
