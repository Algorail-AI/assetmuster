/**
 * Muster's pattern engine.
 *
 * Schema patterns (`validation.pattern`, identifier `pattern`) are applied to
 * untrusted collector input, and JavaScript's RegExp is a backtracking engine that
 * can take exponential time on adversarial input for many innocent-looking
 * patterns. Static "safe dialect" checks kept being bypassed, so Muster does not
 * use RegExp for matching at all. It parses a well-defined subset of regular
 * expression syntax into a state machine and simulates it (Thompson's algorithm):
 * every input character advances a set of states once, so matching costs at most
 * (input length) x (state count) steps, for ANY pattern that compiles.
 *
 * Supported syntax: literals; escapes \d \D \w \W \s \S \t \n \r \xHH \uHHHH and
 * escaped punctuation; `.`; character classes with ranges and negation; groups
 * `( )` and `(?: )`; alternation `|`; quantifiers `* + ? {n} {n,} {n,m}` with an
 * optional lazy `?` (which does not change whether a string matches); anchors
 * `^` and `$`. Matching is whole-string semantics as with RegExp.test() (an
 * unanchored pattern matches anywhere).
 *
 * Unsupported, refused at compile time: backreferences, lookaround, named groups,
 * flags, unicode property escapes, word boundaries, and repetition counts above
 * MAX_REPEAT (they would blow up the state count).
 */

export const MAX_PATTERN_LENGTH = 500;
export const MAX_REPEAT = 100;
export const MAX_STATES = 4000;
/** Upper bound on build steps during compilation (nested exact repetitions of empty groups emit no states). */
export const MAX_BUILD_STEPS = 50000;

type CharSet = { ascii: bigint; nonAscii: boolean; negated: boolean; ranges: [number, number][] };

/** A node of the parsed pattern. */
type Node =
  | { kind: 'char'; set: CharSet }
  | { kind: 'any' }
  | { kind: 'bol' }
  | { kind: 'eol' }
  | { kind: 'seq'; items: Node[] }
  | { kind: 'alt'; branches: Node[] }
  | { kind: 'repeat'; node: Node; min: number; max: number | null };

const ALL_ASCII = (1n << 128n) - 1n;
const bit = (code: number) => (code < 128 ? 1n << BigInt(code) : 0n);
function rangeBits(from: number, to: number): bigint {
  let v = 0n;
  for (let c = Math.max(from, 0); c <= Math.min(to, 127); c++) v |= 1n << BigInt(c);
  return v;
}
const DIGITS = rangeBits(48, 57);
const WORD = DIGITS | rangeBits(65, 90) | rangeBits(97, 122) | bit(95);
const SPACE = bit(32) | bit(9) | bit(10) | bit(11) | bit(12) | bit(13); // ASCII whitespace; \s also matches Unicode spaces below

class ParseError extends Error {}

class Parser {
  private i = 0;
  private groups = 0;
  constructor(private readonly src: string) {}

  parse(): Node {
    const node = this.alternation();
    if (this.i < this.src.length)
      throw new ParseError(`unexpected '${this.src[this.i]}' at position ${this.i}`);
    return node;
  }

  private peek(): string | undefined {
    return this.src[this.i];
  }

  private alternation(): Node {
    const branches: Node[] = [this.sequence()];
    while (this.peek() === '|') {
      this.i++;
      branches.push(this.sequence());
    }
    return branches.length === 1 ? branches[0]! : { kind: 'alt', branches };
  }

  private sequence(): Node {
    const items: Node[] = [];
    while (this.i < this.src.length && this.peek() !== '|' && this.peek() !== ')') {
      items.push(this.quantified());
    }
    return { kind: 'seq', items };
  }

  private quantified(): Node {
    const atom = this.atom();
    const c = this.peek();
    let min: number;
    let max: number | null;
    if (c === '*') {
      min = 0;
      max = null;
      this.i++;
    } else if (c === '+') {
      min = 1;
      max = null;
      this.i++;
    } else if (c === '?') {
      min = 0;
      max = 1;
      this.i++;
    } else if (c === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(this.src.slice(this.i));
      if (!m) throw new ParseError(`malformed repetition at position ${this.i}`);
      min = Number(m[1]);
      max = m[2] === undefined ? min : m[3] === '' ? null : Number(m[3]);
      if (max !== null && max < min)
        throw new ParseError(`repetition {${min},${max}} has max below min`);
      if (min > MAX_REPEAT || (max ?? 0) > MAX_REPEAT)
        throw new ParseError(`repetition counts above ${MAX_REPEAT} are not supported`);
      this.i += m[0].length;
    } else {
      return atom;
    }
    if (this.peek() === '?') this.i++; // lazy: same language
    if (atom.kind === 'bol' || atom.kind === 'eol')
      throw new ParseError('an anchor cannot be repeated');
    return { kind: 'repeat', node: atom, min, max };
  }

  private atom(): Node {
    const c = this.src[this.i]!;
    if (c === '(') {
      this.i++;
      if (this.src.startsWith('?:', this.i)) this.i += 2;
      else if (this.peek() === '?')
        throw new ParseError('lookaround, named groups, and inline flags are not supported');
      if (++this.groups > 50) throw new ParseError('too many groups');
      const inner = this.alternation();
      if (this.peek() !== ')') throw new ParseError('unbalanced parentheses');
      this.i++;
      return inner;
    }
    if (c === '[') return this.charClass();
    if (c === '.') {
      this.i++;
      return { kind: 'any' };
    }
    if (c === '^') {
      this.i++;
      return { kind: 'bol' };
    }
    if (c === '$') {
      this.i++;
      return { kind: 'eol' };
    }
    if (c === '\\') return { kind: 'char', set: this.escape(false) };
    if (c === '*' || c === '+' || c === '?' || c === '{' || c === ')' || c === ']' || c === '}') {
      throw new ParseError(
        `unexpected '${c}' at position ${this.i}; escape it as \\${c} to match it literally`,
      );
    }
    const cp = this.src.codePointAt(this.i)!;
    this.i += cp > 0xffff ? 2 : 1;
    return { kind: 'char', set: single(cp) };
  }

  /** Parse an escape at `\`; returns the set it denotes. */
  private escape(inClass: boolean): CharSet {
    this.i++; // backslash
    const e = this.src[this.i];
    if (e === undefined) throw new ParseError('pattern ends with a backslash');
    this.i++;
    switch (e) {
      case 'd':
        return { ascii: DIGITS, nonAscii: false, negated: false, ranges: [[48, 57]] };
      case 'D':
        if (inClass)
          throw new ParseError(
            '\\D inside a character class is not supported; use a negated class instead',
          );
        return { ascii: ALL_ASCII & ~DIGITS, nonAscii: true, negated: true, ranges: [[48, 57]] };
      case 'w':
        return { ascii: WORD, nonAscii: false, negated: false, ranges: WORD_RANGES };
      case 'W':
        if (inClass)
          throw new ParseError(
            '\\W inside a character class is not supported; use a negated class instead',
          );
        return { ascii: ALL_ASCII & ~WORD, nonAscii: true, negated: true, ranges: WORD_RANGES };
      case 's':
        return { ascii: SPACE, nonAscii: true, negated: false, ranges: SPACE_RANGES };
      case 'S':
        if (inClass)
          throw new ParseError(
            '\\S inside a character class is not supported; use a negated class instead',
          );
        return { ascii: ALL_ASCII & ~SPACE, nonAscii: true, negated: true, ranges: SPACE_RANGES };
      case 't':
        return single(9);
      case 'n':
        return single(10);
      case 'r':
        return single(13);
      case 'f':
        return single(12);
      case 'v':
        return single(11);
      case '0':
        if (/\d/.test(this.src[this.i] ?? ''))
          throw new ParseError('\\0 followed by a digit is not a valid escape');
        return single(0);
      case 'x': {
        const m = /^[0-9a-fA-F]{2}/.exec(this.src.slice(this.i));
        if (!m) throw new ParseError('\\x must be followed by two hex digits');
        this.i += 2;
        return single(Number.parseInt(m[0], 16));
      }
      case 'u': {
        const m = /^[0-9a-fA-F]{4}/.exec(this.src.slice(this.i));
        if (!m) throw new ParseError('\\u must be followed by four hex digits');
        this.i += 4;
        const cp = Number.parseInt(m[0], 16);
        // A surrogate pair written as two escapes denotes one code point.
        if (cp >= 0xd800 && cp <= 0xdbff) {
          const low = /^\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(this.src.slice(this.i));
          if (low) {
            this.i += 6;
            const lo = Number.parseInt(low[1]!, 16);
            return single((cp - 0xd800) * 0x400 + (lo - 0xdc00) + 0x10000);
          }
        }
        return single(cp);
      }
      case 'b':
        if (inClass) return single(8);
        throw new ParseError('word boundaries (\\b) are not supported');
      case 'B':
      case 'p':
      case 'P':
      case 'k':
        throw new ParseError(`\\${e} is not supported`);
      default:
        if (/[1-9]/.test(e)) throw new ParseError('backreferences are not supported');
        if (/[A-Za-z]/.test(e)) throw new ParseError(`unknown escape \\${e}`);
        return single(e.codePointAt(0)!);
    }
  }

  private charClass(): Node {
    this.i++; // [
    let negated = false;
    if (this.peek() === '^') {
      negated = true;
      this.i++;
    }
    let ascii = 0n;
    let nonAscii = false;
    const ranges: [number, number][] = [];
    // Unicode-mode semantics: `]` right after `[` or `[^` closes an empty class
    // (`[]` matches nothing, `[^]` matches anything, newlines included).
    const isSingle = (set: CharSet) =>
      set.ranges.length === 1 && set.ranges[0]![0] === set.ranges[0]![1];
    while (this.i < this.src.length && this.peek() !== ']') {
      let lo: CharSet;
      if (this.peek() === '\\') lo = this.escape(true);
      else {
        const cp = this.src.codePointAt(this.i)!;
        this.i += cp > 0xffff ? 2 : 1;
        lo = single(cp);
      }
      if (
        this.peek() === '-' &&
        this.src[this.i + 1] !== undefined &&
        this.src[this.i + 1] !== ']'
      ) {
        if (!isSingle(lo))
          throw new ParseError('a class range must be between two single characters');
        this.i++;
        let hi: CharSet;
        if (this.peek() === '\\') hi = this.escape(true);
        else {
          const cp = this.src.codePointAt(this.i)!;
          this.i += cp > 0xffff ? 2 : 1;
          hi = single(cp);
        }
        if (!isSingle(hi))
          throw new ParseError('a class range must be between two single characters');
        const a = lo.ranges[0]![0];
        const b = hi.ranges[0]![0];
        if (b < a) throw new ParseError('character class range out of order');
        ascii |= rangeBits(a, b);
        if (b >= 128) nonAscii = true;
        ranges.push([a, b]);
      } else {
        ascii |= lo.ascii;
        nonAscii ||= lo.nonAscii;
        ranges.push(...lo.ranges);
      }
    }
    if (this.peek() !== ']') throw new ParseError('unterminated character class');
    this.i++;
    return { kind: 'char', set: { ascii, nonAscii, negated, ranges } };
  }
}

const WORD_RANGES: [number, number][] = [
  [48, 57],
  [65, 90],
  [95, 95],
  [97, 122],
];
const UNICODE_SPACES: [number, number][] = [
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];

const SPACE_RANGES: [number, number][] = [[9, 13], [32, 32], ...UNICODE_SPACES];

function single(cp: number): CharSet {
  return { ascii: bit(cp), nonAscii: cp >= 128, negated: false, ranges: [[cp, cp]] };
}

function setMatches(set: CharSet, cp: number): boolean {
  let inSet: boolean;
  if (cp < 128 && !set.negated) inSet = (set.ascii & bit(cp)) !== 0n;
  else inSet = set.ranges.some(([a, b]) => cp >= a && cp <= b);
  // For plain (non-negated) sets, `ranges` is authoritative for non-ASCII; for
  // negated sets, `ranges` lists what is EXCLUDED.
  return set.negated ? !inSet : inSet;
}

/** NFA states: each is a character test, an epsilon fan-out, an anchor, or the accept state. */
type State =
  | { kind: 'char'; set: CharSet; next: number }
  | { kind: 'any'; next: number }
  | { kind: 'split'; next: number[] }
  | { kind: 'bol'; next: number }
  | { kind: 'eol'; next: number }
  | { kind: 'match' };

class Builder {
  readonly states: State[] = [];
  steps = 0;
  step(): void {
    if (++this.steps > MAX_BUILD_STEPS)
      throw new ParseError('pattern is too complex to compile (too many nested repetitions)');
  }
  add(s: State): number {
    if (this.states.length >= MAX_STATES)
      throw new ParseError(`pattern is too complex (more than ${MAX_STATES} states)`);
    this.states.push(s);
    return this.states.length - 1;
  }
}

/** Compile a node into states that lead to `next`; returns the entry state. */
function build(b: Builder, node: Node, next: number): number {
  b.step();
  switch (node.kind) {
    case 'char':
      return b.add({ kind: 'char', set: node.set, next });
    case 'any':
      return b.add({ kind: 'any', next });
    case 'bol':
      return b.add({ kind: 'bol', next });
    case 'eol':
      return b.add({ kind: 'eol', next });
    case 'seq': {
      let entry = next;
      for (let i = node.items.length - 1; i >= 0; i--) entry = build(b, node.items[i]!, entry);
      return entry;
    }
    case 'alt': {
      const entries = node.branches.map((br) => build(b, br, next));
      return b.add({ kind: 'split', next: entries });
    }
    case 'repeat': {
      // Expand: min copies, then (max - min) optional copies, or a loop when unbounded.
      let entry = next;
      if (node.max === null) {
        // loop: split -> (node -> split) | next
        const split = b.add({ kind: 'split', next: [] });
        const body = build(b, node.node, split);
        (b.states[split] as { next: number[] }).next = [body, next];
        entry = split;
      } else {
        for (let i = node.max - 1; i >= node.min; i--) {
          const body = build(b, node.node, entry);
          entry = b.add({ kind: 'split', next: [body, next] });
        }
      }
      for (let i = 0; i < node.min; i++) entry = build(b, node.node, entry);
      return entry;
    }
  }
}

export interface Matcher {
  readonly source: string;
  readonly stateCount: number;
  test(input: string): boolean;
}

/**
 * Compile a pattern. Throws with a plain-language message for unsupported syntax.
 * The returned matcher never backtracks: cost is bounded by input length x states.
 */
export function compilePattern(source: string): Matcher {
  if (source.length > MAX_PATTERN_LENGTH)
    throw new ParseError(`pattern is longer than ${MAX_PATTERN_LENGTH} characters`);
  const ast = new Parser(source).parse();
  const b = new Builder();
  const match = b.add({ kind: 'match' });
  // Unanchored search: an implicit `.*` prefix is simulated by re-adding the start state
  // at every position rather than by building it into the automaton.
  const start = build(b, ast, match);
  const states = b.states;

  function addClosure(set: Set<number>, s: number, atStart: boolean, atEnd: boolean): void {
    const stack = [s];
    while (stack.length) {
      const id = stack.pop()!;
      if (set.has(id)) continue;
      const st = states[id]!;
      if (st.kind === 'split') {
        set.add(id);
        for (const n of st.next) stack.push(n);
      } else if (st.kind === 'bol') {
        set.add(id);
        if (atStart) stack.push(st.next);
      } else if (st.kind === 'eol') {
        set.add(id);
        if (atEnd) stack.push(st.next);
      } else {
        set.add(id);
      }
    }
  }

  return {
    source,
    stateCount: states.length,
    test(input: string): boolean {
      const chars = Array.from(input); // code points
      let current = new Set<number>();
      for (let pos = 0; pos <= chars.length; pos++) {
        const atStart = pos === 0;
        const atEnd = pos === chars.length;
        // Unanchored: the pattern may begin at any position.
        addClosure(current, start, atStart, atEnd);
        if (current.has(match)) return true;
        if (atEnd) break;
        const cp = chars[pos]!.codePointAt(0)!;
        const nextSet = new Set<number>();
        for (const id of current) {
          const st = states[id]!;
          if (st.kind === 'char' && setMatches(st.set, cp))
            addClosure(nextSet, st.next, false, pos + 1 === chars.length);
          else if (st.kind === 'any' && cp !== 10 && cp !== 13 && cp !== 0x2028 && cp !== 0x2029) {
            addClosure(nextSet, st.next, false, pos + 1 === chars.length);
          }
        }
        current = nextSet;
      }
      return current.has(match);
    },
  };
}

/** Compile-time check for schema validation. Returns a problem message or undefined. */
export function patternProblem(source: string): string | undefined {
  try {
    compilePattern(source);
    return undefined;
  } catch (err) {
    return err instanceof ParseError ? err.message : `invalid pattern: ${(err as Error).message}`;
  }
}

const cache = new Map<string, Matcher>();
const CACHE_LIMIT = 2000;

/** Cached matcher for a pattern that already passed patternProblem(). */
export function matcherFor(source: string): Matcher {
  let m = cache.get(source);
  if (!m) {
    m = compilePattern(source);
    if (cache.size >= CACHE_LIMIT) cache.clear();
    cache.set(source, m);
  }
  return m;
}
