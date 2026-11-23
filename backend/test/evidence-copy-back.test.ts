import { describe, expect, it } from 'vitest';
import {
  clean,
  copyBack,
  earliest,
  isEvidenceKey,
  keyOrder,
  PROBE_KEY,
  sha256,
  type CopyBackPorts,
  type CopyVersion,
} from '../src/evidence-copy/copy-back.js';
import { main } from '../src/evidence-copy/copy-back-cli.js';

const text = (s: string) => new TextEncoder().encode(s);
const T0 = Date.parse('2026-01-01T00:00:00Z');

interface Stored {
  versionId: string;
  body: string;
  at: number;
}

/** A versioned copy bucket and a plain target bucket, in memory, listed in S3's key order. */
function buckets(
  copy: Record<string, Stored[]>,
  target: Record<string, string> = {},
  pageSize = 3,
) {
  const writes: string[] = [];
  const copyReads: string[] = [];
  const failRead = new Set<string>();
  const sorted = (keys: string[]) => [...keys].sort(keyOrder);
  const versions: CopyVersion[] = sorted(Object.keys(copy)).flatMap((key) =>
    [...copy[key]!]
      .sort((a, b) => b.at - a.at) // newest first, as S3 lists them
      .map((v) => ({
        key,
        versionId: v.versionId,
        etag: `"${sha256(text(v.body))}"`,
        size: text(v.body).length,
        lastModified: new Date(v.at),
      })),
  );
  const ports: CopyBackPorts = {
    async listCopy(token) {
      const start = token ? Number(token) : 0;
      return {
        versions: versions.slice(start, start + pageSize),
        ...(start + pageSize < versions.length ? { next: String(start + pageSize) } : {}),
      };
    },
    async readCopy(key, versionId) {
      copyReads.push(`${key}@${versionId}`);
      if (failRead.has(key)) throw new Error('read failed');
      return {
        body: text(copy[key]!.find((v) => v.versionId === versionId)!.body),
        contentType: 'application/json',
      };
    },
    async writeTarget(key, body, _type, digest) {
      expect(digest).toBe(sha256(body));
      if (key in target) return 'exists';
      writes.push(key);
      target[key] = new TextDecoder().decode(body);
      return 'written';
    },
    async readTarget(key) {
      return text(target[key]!);
    },
    async listTarget(token) {
      const keys = sorted(Object.keys(target));
      const start = token ? Number(token) : 0;
      return {
        objects: keys
          .slice(start, start + pageSize)
          .map((key) => ({ key, size: text(target[key]!).length })),
        ...(start + pageSize < keys.length ? { next: String(start + pageSize) } : {}),
      };
    },
  };
  return { ports, target, writes, copyReads, failRead };
}

const once = (body: string, at = T0, versionId = 'v1'): Stored[] => [{ versionId, body, at }];

describe('copy-back', () => {
  it('copies every file into an empty bucket and checks it is all there', async () => {
    const b = buckets({
      'observations/2026-11-23/src/o1/i.json': once('{"a":1}'),
      'observations/2026-11-23/src/o2/i.json': once('{"a":2}'),
      'decisions/auto/src/o1/i.json': once('{"d":1}'),
      'raw/src/2026/11/23/r1.json': once('{"r":1}'),
    });
    const r = await copyBack(b.ports, 2);
    expect(r).toEqual({
      files: 4,
      probesLeftOut: 0,
      unexpectedKeys: [],
      written: 4,
      alreadyPresent: 0,
      presentButDifferent: [],
      laterVersionsDiffer: [],
      missingAfter: [],
      failed: [],
    });
    expect(clean(r)).toBe(true);
    expect(b.target['observations/2026-11-23/src/o2/i.json']).toBe('{"a":2}');
  });

  it('takes the earliest version, and reports later versions with other content', async () => {
    const b = buckets({
      // A restore's duplicate: same content, later. Not reported.
      'observations/2026-11-23/src/o1/i.json': [
        { versionId: 'v2', body: '{"a":1}', at: T0 + 1000 },
        { versionId: 'v1', body: '{"a":1}', at: T0 },
      ],
      // Tampering: different content written later. The original goes back; a person looks.
      'observations/2026-11-23/src/o2/i.json': [
        { versionId: 'evil', body: '{"a":"changed"}', at: T0 + 5000 },
        { versionId: 'orig', body: '{"a":2}', at: T0 },
      ],
    });
    const r = await copyBack(b.ports);
    expect(b.target['observations/2026-11-23/src/o2/i.json']).toBe('{"a":2}');
    expect(b.copyReads).toContain('observations/2026-11-23/src/o2/i.json@orig');
    expect(r.laterVersionsDiffer).toEqual(['observations/2026-11-23/src/o2/i.json']);
    expect(r.written).toBe(2);
    expect(clean(r)).toBe(false);
  });

  it('never overwrites: a file already there is compared and left alone', async () => {
    const b = buckets(
      {
        'observations/2026-11-23/src/same/i.json': once('{"s":1}'),
        'observations/2026-11-23/src/diff/i.json': once('{"orig":1}'),
        'observations/2026-11-23/src/new/i.json': once('{"n":1}'),
      },
      {
        'observations/2026-11-23/src/same/i.json': '{"s":1}',
        'observations/2026-11-23/src/diff/i.json': '{"other":1}',
        'observations/2026-11-23/src/later/i.json': '{"written by a live writer":1}',
      },
    );
    const r = await copyBack(b.ports);
    expect(b.writes).toEqual(['observations/2026-11-23/src/new/i.json']);
    expect(b.target['observations/2026-11-23/src/diff/i.json']).toBe('{"other":1}');
    expect(r).toMatchObject({
      written: 1,
      alreadyPresent: 1,
      presentButDifferent: ['observations/2026-11-23/src/diff/i.json'],
      // A file present at another size is also flagged by the final listing.
      missingAfter: ['observations/2026-11-23/src/diff/i.json'],
    });
  });

  it("leaves out the IAM probe's files, and only those", async () => {
    const probes = [
      'observations/iam-check-20261123120000-0a1b/probe.json',
      'raw/iam-check-20261123120000-0a1b/probe.json',
      'decisions/auto/iam-check-20261123120000-0a1b/role-a.json',
    ];
    const lookalikes = [
      // A probe source's real request payload: four more path parts.
      'raw/iam-check-20261123120000-0a1b/2026/11/23/r1.json',
      // A real occurrence of a source named like a probe run.
      'observations/2026-11-23/iam-check-20261123120000-0a1b/o1/i.json',
    ];
    // Not a probe's shape (13 digits), and not evidence either: reported, not copied.
    const neither = 'observations/iam-check-2026112312000-0a1b/probe.json';
    for (const k of probes) expect(PROBE_KEY.test(k), k).toBe(true);
    for (const k of [...lookalikes, neither]) expect(PROBE_KEY.test(k), k).toBe(false);
    const b = buckets(
      Object.fromEntries([...probes, ...lookalikes, neither].map((k) => [k, once('{}')])),
    );
    const r = await copyBack(b.ports);
    expect(r).toMatchObject({
      files: 6,
      probesLeftOut: 3,
      unexpectedKeys: [neither],
      written: 2,
      missingAfter: [],
    });
    expect(Object.keys(b.target).sort()).toEqual([...lookalikes].sort());
  });

  it('restores only evidence-shaped files, and reports the rest', async () => {
    const evidence = [
      'observations/2026-11-23/src/o1/i.json',
      'raw/src/2026/11/23/r1.json',
      'decisions/auto/src/o1/i.json',
    ];
    const other = [
      'notes/readme.txt',
      'observations/2026-11-23/src/o1/i.json.bak',
      'observations/2026-11-23/src/extra/o1/i.json',
      'raw/src/2026/11/r1.json',
      'decisions/manual/src/o1/i.json',
      'exports/job-1/out.csv',
    ];
    for (const k of evidence) expect(isEvidenceKey(k), k).toBe(true);
    for (const k of other) expect(isEvidenceKey(k), k).toBe(false);
    const b = buckets(Object.fromEntries([...evidence, ...other].map((k) => [k, once('{}')])));
    const r = await copyBack(b.ports);
    expect(Object.keys(b.target).sort()).toEqual([...evidence].sort());
    expect([...r.unexpectedKeys].sort()).toEqual([...other].sort());
    expect(r).toMatchObject({ written: 3, missingAfter: [] });
    expect(clean(r)).toBe(false);
  });

  it('reports a file it could not copy, and the final listing misses it too', async () => {
    const b = buckets({
      'observations/2026-11-23/src/a/i.json': once('{"a":1}'),
      'observations/2026-11-23/src/b/i.json': once('{"b":1}'),
    });
    b.failRead.add('observations/2026-11-23/src/a/i.json');
    const r = await copyBack(b.ports);
    expect(r.failed).toEqual(['observations/2026-11-23/src/a/i.json']);
    expect(r.missingAfter).toEqual(['observations/2026-11-23/src/a/i.json']);
    expect(clean(r)).toBe(false);
  });

  it('streams in S3 key order across pages, whatever the page size', async () => {
    const copy: Record<string, Stored[]> = {};
    for (let n = 0; n < 25; n++)
      copy[`observations/2026-11-23/src/${n}/i.json`] = [
        { versionId: 'b', body: `{"n":${n}}`, at: T0 + 10 },
        { versionId: 'a', body: `{"n":${n}}`, at: T0 },
      ];
    copy['observations/2026-11-23/src/é/i.json'] = once('{"u":1}');
    for (const pageSize of [1, 2, 7, 1000]) {
      const b = buckets(copy, {}, pageSize);
      const r = await copyBack(b.ports, 4);
      expect(r, `page ${pageSize}`).toMatchObject({
        files: 26,
        written: 26,
        missingAfter: [],
        failed: [],
      });
    }
    expect(keyOrder('a', 'b')).toBeLessThan(0);
    expect(keyOrder('\u{ff}', '\u{1f600}')).toBeLessThan(0);
  });

  it('picks the earliest version, the last listed on a tie', () => {
    const v = (versionId: string, at: number): CopyVersion => ({
      key: 'k',
      versionId,
      etag: '',
      size: 0,
      lastModified: new Date(at),
    });
    expect(earliest([v('new', 2), v('old', 1)]).versionId).toBe('old');
    expect(earliest([v('second', 1), v('first', 1)]).versionId).toBe('first');
  });
});

describe('copy-back command line', () => {
  const full = [
    '--from',
    'a',
    '--from-region',
    'us-east-1',
    '--from-account',
    '111111111111',
    '--into',
    'b',
    '--into-region',
    'us-east-1',
    '--into-account',
    '111111111111',
  ];
  const without = (flag: string) => {
    const i = full.indexOf(flag);
    return [...full.slice(0, i), ...full.slice(i + 2)];
  };
  const run = async (argv: string[]) => {
    const lines: string[] = [];
    return { code: await main(argv, (l) => lines.push(l)), lines };
  };

  it('needs both buckets, both regions and both owners, before any call to S3', async () => {
    expect((await run([])).code).toBe(2);
    for (const flag of [
      '--from',
      '--from-region',
      '--from-account',
      '--into',
      '--into-region',
      '--into-account',
    ]) {
      const r = await run(without(flag));
      expect(r.code, flag).toBe(2);
      expect(r.lines[0], flag).toMatch(
        /^usage: copy-back-cli.ts .*--from-account <id>.*--into-account <id>/,
      );
    }
    for (const bad of ['1234', '1111111111111', 'abcdefghijkl', ''])
      expect((await run([...without('--from-account'), '--from-account', bad])).code, bad).toBe(2);
    expect((await run([...without('--into-account'), '--into-account', '12345'])).code).toBe(2);
    expect((await run([...full, '--concurrency', '0'])).code).toBe(2);
    expect((await run([...full, '--stray'])).code).toBe(2);
  });

  it('refuses to copy a bucket into itself', async () => {
    const r = await run([...without('--into'), '--into', 'a']);
    expect(r.code).toBe(2);
    expect(r.lines.at(-1)).toBe('copy-back: --from and --into are the same bucket');
  });
});
