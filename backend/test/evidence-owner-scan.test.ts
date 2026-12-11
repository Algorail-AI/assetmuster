import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith('.ts')
        ? [join(dir, e.name)]
        : [],
  );
}

function parse(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function unwrap(e: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e;
}

/** `name(...)` itself: the call's result, not a property of it or anything built on it. */
function isCallOf(e: ts.Expression, name: string): boolean {
  const x = unwrap(e);
  return ts.isCallExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === name;
}

const OWNER_KEYS = new Set(['Bucket', 'ExpectedBucketOwner']);

/**
 * Why a property written after the leading spread could change the bucket or its owner, or
 * undefined if it cannot. Allowed: a plain key other than the two above, and a spread of a
 * choice whose every outcome is an object literal written in place and itself allowed. Refused:
 * any other spread (a value from elsewhere could carry its own owner), a computed key, a method
 * or accessor.
 */
function laterProblem(p: ts.ObjectLiteralElementLike): string | undefined {
  if (ts.isSpreadAssignment(p)) return spreadProblem(p.expression);
  if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
    const n = p.name;
    if (!ts.isIdentifier(n) && !ts.isStringLiteral(n)) return 'a computed key';
    return OWNER_KEYS.has(n.text) ? `its own ${n.text}` : undefined;
  }
  return 'a method or accessor';
}

function spreadProblem(e: ts.Expression): string | undefined {
  const x = unwrap(e);
  if (ts.isConditionalExpression(x)) return spreadProblem(x.whenTrue) ?? spreadProblem(x.whenFalse);
  if (!ts.isObjectLiteralExpression(x)) return 'a spread of a value from elsewhere';
  for (const p of x.properties) {
    const why = laterProblem(p);
    if (why) return why;
  }
  return undefined;
}

/**
 * Why an S3 command's input could name a bucket or owner other than the ones its leading spread
 * gives, or undefined if it cannot. `first` says whether an expression is that leading spread:
 * at() for the evidence bucket. The input must be at() itself, or an object literal that spreads
 * it first and adds only what laterProblem allows.
 */
function inputProblem(
  input: ts.Expression | undefined,
  first: (e: ts.Expression) => boolean = (e) => isCallOf(e, 'at'),
): string | undefined {
  if (!input) return 'no input';
  if (first(input)) return undefined;
  const x = unwrap(input);
  if (!ts.isObjectLiteralExpression(x)) return 'an input that is neither at() nor written here';
  const [lead, ...rest] = x.properties;
  if (!lead || !ts.isSpreadAssignment(lead) || !first(lead.expression))
    return 'an input that does not start with ...at()';
  for (const p of rest) {
    const why = laterProblem(p);
    if (why) return why;
  }
  return undefined;
}

/**
 * Every S3 command the backend builds: the commands each file imports by name from the S3
 * client, wherever it constructs one. Any other way of importing the client fails, since its
 * commands could then be built unseen.
 */
function s3Commands(): { where: string; command: string; input: ts.Expression | undefined }[] {
  const found: { where: string; command: string; input: ts.Expression | undefined }[] = [];
  for (const path of sources(SRC)) {
    const file = relative(SRC, path).split('\\').join('/');
    const sf = parse(path, readFileSync(path, 'utf8'));
    const commands = new Map<string, string>();
    for (const s of sf.statements) {
      if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
      if (s.moduleSpecifier.text !== '@aws-sdk/client-s3') continue;
      const b = s.importClause?.namedBindings;
      expect(s.importClause?.name, `${file}: a default import of the S3 client`).toBeUndefined();
      expect(b && ts.isNamedImports(b), `${file}: imports the S3 client other than by name`).toBe(
        true,
      );
      for (const el of (b as ts.NamedImports).elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (imported.endsWith('Command')) commands.set(el.name.text, imported);
      }
    }
    const visit = (n: ts.Node): void => {
      if (ts.isNewExpression(n) && ts.isIdentifier(n.expression)) {
        const command = commands.get(n.expression.text);
        if (command) {
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          found.push({ where: `${file}:${line}`, command, input: n.arguments?.[0] });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return found;
}

/** The expression in a snippet of source, for the checker's own tests. */
function expr(text: string): ts.Expression {
  const s = parse('snippet.ts', `(${text});`).statements[0] as ts.ExpressionStatement;
  return s.expression;
}

describe('every S3 call names the bucket owner', () => {
  it('builds each command on the evidence bucket from at(), which carries the owner', () => {
    const commands = s3Commands();
    // Evidence writes and reads, the decision archive, bounded reads, the copy check, the
    // rebuild listings, and the copy-back.
    expect(commands.length).toBeGreaterThanOrEqual(18);
    for (const c of commands) {
      // The copy-back names two buckets, each with its owner (checked below), from its own
      // arguments: it spreads one of them first instead of at().
      const copyBack = c.where.startsWith('evidence-copy/copy-back-cli.ts:');
      const first = copyBack
        ? (e: ts.Expression) => ts.isIdentifier(e) && /^(from|into)$/.test(e.text)
        : undefined;
      expect(inputProblem(c.input, first), `${c.where} ${c.command}`).toBeUndefined();
    }
  });

  it('gives the copy-back an owner for each of its buckets', () => {
    const text = readFileSync(join(SRC, 'evidence-copy/copy-back-cli.ts'), 'utf8');
    expect(text).toMatch(/const from = \{ Bucket: [^}]*ExpectedBucketOwner: [^}]*\}/);
    expect(text).toMatch(/const into = \{ Bucket: [^}]*ExpectedBucketOwner: [^}]*\}/);
  });

  it('accepts the input forms the backend uses', () => {
    for (const ok of [
      'at(bucket)',
      '{ ...at(this.t.evidenceBucket), Key: key }',
      '{ ...at(b), Prefix: p, MaxKeys: max, ...(startAfter ? { StartAfter: startAfter } : {}) }',
      '{ ...at(b), ...(token ? { ContinuationToken: token } : s ? { StartAfter: s } : {}) }',
      '{ ...at(b), ...(f(g(h(x))) ? { StartAfter: k(m(n)) } : {}) }',
      "{ ...at(b), 'Key': key, Body }",
    ])
      expect(inputProblem(expr(ok)), ok).toBeUndefined();
  });

  it('refuses any input that could name another bucket or owner', () => {
    for (const [bad, why] of [
      ['{ Bucket: b, Key: k }', 'does not start with ...at()'],
      ['{ Key: k, ...at(b) }', 'does not start with ...at()'],
      ['{ ...at(b).x, Key: k }', 'does not start with ...at()'],
      ['{ ...other(b), Key: k }', 'does not start with ...at()'],
      ['at(b).Bucket', 'neither at() nor written here'],
      ['input', 'neither at() nor written here'],
      ['{ ...at(b), ExpectedBucketOwner: o }', 'its own ExpectedBucketOwner'],
      ["{ ...at(b), 'Bucket': b }", 'its own Bucket'],
      ['{ ...at(b), Bucket }', 'its own Bucket'],
      ['{ ...at(b), [name]: v }', 'a computed key'],
      ['{ ...at(b), get Bucket() { return b; } }', 'a method or accessor'],
      ['{ ...at(b), ...opts }', 'a value from elsewhere'],
      ['{ ...at(b), ...opts() }', 'a value from elsewhere'],
      // The case a text match missed: calls nested in the choice.
      ['{ ...at(b), ...(f(g(x)) ? opts() : {}) }', 'a value from elsewhere'],
      ['{ ...at(b), ...(c ? {} : f(g(h()))) }', 'a value from elsewhere'],
      ['{ ...at(b), ...(c ? { K: v } : d ? opts : {}) }', 'a value from elsewhere'],
      ['{ ...at(b), ...(c ? { ...opts } : {}) }', 'a value from elsewhere'],
      ['{ ...at(b), ...(c ? { ExpectedBucketOwner: o } : {}) }', 'its own ExpectedBucketOwner'],
      ['{ ...at(b), ...(c ? { ...(d ? { Bucket: x } : {}) } : {}) }', 'its own Bucket'],
    ])
      expect(inputProblem(expr(bad!)), bad).toContain(why);
  });
});
