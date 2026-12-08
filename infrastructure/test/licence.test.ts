import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// The project's license file and the dependency review's license settings (ADR-0002). Reads files
// only. The workflow and the lockfile are parsed as YAML, as GitHub and pnpm read them, so a quoted
// key or a reordered step cannot hide a setting from these checks.
const root = new URL('../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

// LICENSE is the Apache License 2.0 as published, byte for byte; the copyright line is in NOTICE.
const APACHE_2_SHA256 = 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30';
// A change to this list needs ADR-0002 and this test updated together.
const APPROVED = [
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  'ISC',
  'MIT',
  'MPL-2.0',
];
const ACTION = 'actions/dependency-review-action@';

type Step = { uses?: unknown; with?: Record<string, unknown> };

/**
 * The one step that uses the dependency review action: its `uses`, and its inputs by name in lower
 * case, since GitHub matches input names without regard to case. Two inputs whose names differ
 * only in case are refused, since which one wins is not this test's to guess.
 */
function reviewStep(workflow: unknown): { uses: string; inputs: Record<string, unknown> } {
  const jobs = (workflow as { jobs?: Record<string, { steps?: Step[] }> } | null)?.jobs ?? {};
  const steps = Object.values(jobs).flatMap((job) => job.steps ?? []);
  const review = steps.filter((s) => typeof s.uses === 'string' && s.uses.startsWith(ACTION));
  if (review.length !== 1) throw new Error(`${review.length} steps use ${ACTION}, not one`);
  const inputs: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(review[0]!.with ?? {})) {
    const key = name.toLowerCase();
    if (key in inputs) throw new Error(`the input ${key} is given twice`);
    inputs[key] = value;
  }
  return { uses: review[0]!.uses as string, inputs };
}

/** A comma-separated action input, as the action splits it. */
const list = (value: unknown): string[] => {
  if (value === undefined) return [];
  if (typeof value !== 'string') throw new Error(`a list setting is ${typeof value}, not a string`);
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
};

/**
 * Per-package exceptions (allow-dependencies-licenses). The action exempts a listed package at
 * every version, so each exception names the version a maintainer reviewed, and this check fails
 * once the lockfile holds that package at any other version: a new version is reviewed before its
 * exception moves. Returns one problem per line.
 */
function exceptionProblems(settings: Record<string, unknown>, lockfile: unknown): string[] {
  const packages = Object.keys(
    (lockfile as { packages?: Record<string, unknown> } | null)?.packages ?? {},
  );
  const versions = (name: string) =>
    [
      ...new Set(
        packages
          .filter((k) => k.slice(0, k.lastIndexOf('@')) === name)
          .map((k) => k.slice(k.lastIndexOf('@') + 1)),
      ),
    ].sort();
  return list(settings['allow-dependencies-licenses']).flatMap((purl) => {
    const m = /^pkg:npm\/(.+)@([^@/\s]+)$/.exec(purl);
    if (!m)
      return [`exception '${purl}' is not an npm package URL with a version (pkg:npm/name@1.2.3)`];
    const name = m[1]!.replaceAll('%40', '@');
    const found = versions(name);
    if (found.length === 0)
      return [`exception for ${name}: the lockfile has no such package; remove the exception`];
    if (found.length !== 1 || found[0] !== m[2])
      return [
        `exception for ${name} names version ${m[2]}, but the lockfile has ${found.join(' ')}: review that version's license, then update the exception`,
      ];
    return [];
  });
}

describe('the license (ADR-0002)', () => {
  it('LICENSE is the unchanged Apache License 2.0 text', () => {
    expect(
      createHash('sha256')
        .update(readFileSync(new URL('LICENSE', root)))
        .digest('hex'),
    ).toBe(APACHE_2_SHA256);
  });

  it('NOTICE carries the copyright line and names the license', () => {
    const notice = read('NOTICE');
    expect(notice).toMatch(/^Copyright \d{4} /m);
    expect(notice).toContain('Apache License, Version 2.0');
  });
});

describe("the dependency review's settings", () => {
  const step = reviewStep(parse(read('.github/workflows/dependency-review.yml')));
  const settings = step.inputs;

  it('allows exactly the approved licenses, each named in ADR-0002, with no deny list', () => {
    expect(list(settings['allow-licenses']).sort()).toEqual([...APPROVED].sort());
    const adr = read('docs/decisions/ADR-0002-apache-2-license.md');
    for (const id of APPROVED) expect(adr, id).toContain(`\`${id}\``);
    // The action cannot combine a deny list with an allow list.
    expect(settings).not.toHaveProperty('deny-licenses');
  });

  it('fails on high-severity vulnerabilities in every scope', () => {
    expect(settings['fail-on-severity']).toBe('high');
    expect(list(settings['fail-on-scopes']).sort()).toEqual(['development', 'runtime', 'unknown']);
  });

  it('uses the action pinned to a full commit hash', () => {
    expect(step.uses).toMatch(/^actions\/dependency-review-action@[0-9a-f]{40}$/);
  });

  it('holds every license exception to the version in the lockfile', () => {
    expect(exceptionProblems(settings, parse(read('pnpm-lock.yaml')))).toEqual([]);
  });
});

describe('the exception check itself', () => {
  const lock = parse(`lockfileVersion: '9.0'
packages:
  example@1.2.3:
    resolution: {}
  '@scope/thing@2.0.0':
    resolution: {}
  '@scope/thing@2.1.0':
    resolution: {}
snapshots:
  example@1.2.2: {}
`);

  it('passes an exception only while the lockfile holds exactly the reviewed version', () => {
    const problems = exceptionProblems(
      {
        'allow-dependencies-licenses':
          'pkg:npm/example@1.2.3, pkg:npm/example@1.2.2, pkg:npm/%40scope/thing@2.0.0, pkg:npm/missing@1.0.0, pkg:npm/example',
      },
      lock,
    );
    expect(problems).toEqual([
      "exception for example names version 1.2.2, but the lockfile has 1.2.3: review that version's license, then update the exception",
      "exception for @scope/thing names version 2.0.0, but the lockfile has 2.0.0 2.1.0: review that version's license, then update the exception",
      'exception for missing: the lockfile has no such package; remove the exception',
      "exception 'pkg:npm/example' is not an npm package URL with a version (pkg:npm/name@1.2.3)",
    ]);
  });

  const workflow = (inputs: string) =>
    parse(`jobs:
  review:
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000
      - uses: ${ACTION}v5
        with:
${inputs}`);
  const mismatch =
    "exception for example names version 1.2.2, but the lockfile has 1.2.3: review that version's license, then update the exception";

  it('reads a quoted input name, as GitHub does', () => {
    const step = reviewStep(
      workflow(`          "allow-dependencies-licenses": pkg:npm/example@1.2.2\n`),
    );
    expect(exceptionProblems(step.inputs, lock)).toEqual([mismatch]);
  });

  it('reads an input name in any case, as GitHub does, and refuses one given twice', () => {
    const step = reviewStep(
      workflow(`          Allow-Dependencies-Licenses: pkg:npm/example@1.2.2\n`),
    );
    expect(exceptionProblems(step.inputs, lock)).toEqual([mismatch]);
    expect(() =>
      reviewStep(
        workflow(
          `          allow-dependencies-licenses: pkg:npm/example@1.2.3\n          ALLOW-DEPENDENCIES-LICENSES: pkg:npm/example@1.2.2\n`,
        ),
      ),
    ).toThrow('given twice');
  });

  it("checks the step's own uses, not an input of that name", () => {
    const step = reviewStep(
      workflow(`          uses: ${ACTION}0000000000000000000000000000000000000000\n`),
    );
    expect(step.uses).toBe(`${ACTION}v5`);
    expect(step.uses).not.toMatch(/@[0-9a-f]{40}$/);
  });

  it('refuses a workflow with no review step, or two', () => {
    const one = `      - uses: ${ACTION}0000000000000000000000000000000000000000\n`;
    expect(() => reviewStep(parse(`jobs:\n  a:\n    steps:\n      - run: true\n`))).toThrow(
      '0 steps',
    );
    expect(() => reviewStep(parse(`jobs:\n  a:\n    steps:\n${one}${one}`))).toThrow('2 steps');
  });
});
