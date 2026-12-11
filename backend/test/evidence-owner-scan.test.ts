import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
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

/** The text of a call's arguments: from just after `(` to its matching `)`. */
function argumentsAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  throw new Error('unbalanced call');
}

/**
 * Every S3 command the backend builds, with its arguments: the commands each file imports from
 * the S3 client, wherever it constructs one.
 */
function s3Commands(): { file: string; command: string; args: string }[] {
  const found: { file: string; command: string; args: string }[] = [];
  for (const path of sources(SRC)) {
    const text = readFileSync(path, 'utf8');
    const imports = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'@aws-sdk\/client-s3'/g)]
      .flatMap((m) => m[1]!.split(','))
      .map((n) => n.trim().replace(/^type\s+/, ''))
      .filter((n) => n.endsWith('Command'));
    for (const command of imports)
      for (const m of text.matchAll(new RegExp(`new ${command}\\(`, 'g')))
        found.push({
          file: relative(SRC, path).split('\\').join('/'),
          command,
          args: argumentsAt(text, m.index! + m[0].length - 1),
        });
  }
  return found;
}

describe('every S3 call names the bucket owner', () => {
  it('builds each command on the evidence bucket from at(), which carries the owner', () => {
    const commands = s3Commands();
    // Evidence writes and reads, the decision archive, bounded reads, the copy check.
    expect(commands.length).toBeGreaterThanOrEqual(9);
    for (const c of commands) {
      // The copy-back names two buckets, each with its owner, from its own arguments.
      if (c.file === 'evidence-copy/copy-back-cli.ts') {
        expect(c.args, `${c.file} ${c.command}`).toMatch(/\.\.\.(from|into)\b/);
        continue;
      }
      // The whole of at(): spread first into the input, or the input itself, and never an
      // owner of the command's own.
      expect(c.args, `${c.file} ${c.command}`).toMatch(/^\s*(\{\s*\.\.\.at\(|at\([^()]*\)\s*$)/);
      expect(c.args, `${c.file} ${c.command}`).not.toMatch(
        /ExpectedBucketOwner|\bBucket:|at\([^()]*\)\./,
      );
      // No later spread may replace the owner at() gave: after it, only a choice between
      // object literals written here (whose keys the check above reads) may be spread, never a
      // value from elsewhere.
      const later = c.args.replace(/^\s*\{\s*\.\.\.at\([^()]*\)/, '');
      expect(later, `${c.file} ${c.command}`).not.toMatch(/\.\.\.(?!\()/);
      for (const m of later.matchAll(/\.\.\.\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g))
        expect(m[1], `${c.file} ${c.command}`).toMatch(
          /^[^?]*\?\s*\{[^{}]*\}\s*:\s*(\{\}|[^:]*\?\s*\{[^{}]*\}\s*:\s*\{\})\s*$/,
        );
    }
  });

  it('gives the copy-back an owner for each of its buckets', () => {
    const text = readFileSync(join(SRC, 'evidence-copy/copy-back-cli.ts'), 'utf8');
    expect(text).toMatch(/const from = \{ Bucket: [^}]*ExpectedBucketOwner: [^}]*\}/);
    expect(text).toMatch(/const into = \{ Bucket: [^}]*ExpectedBucketOwner: [^}]*\}/);
  });
});
