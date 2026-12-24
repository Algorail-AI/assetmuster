import { describe, expect, it } from 'vitest';
import {
  checkCopy,
  MAX_PAGES_PER_DAY,
  windowDays,
  type CopyCheckPorts,
  type ReplicationRule,
} from '../src/evidence-copy/check.js';
import type { S3Client } from '@aws-sdk/client-s3';
import { createHandler, emfLine, s3Ports } from '../src/evidence-copy/check-handler.js';
import { evidenceBucket } from '../src/store/evidence-bucket.js';
import { createLogger } from '../src/logging.js';

const NOW = Date.parse('2026-11-23T13:00:00Z');
const MIN = 60_000;
const HOUR = 3600_000;
const target = { ruleId: 'evidence-copy', destinationArn: 'arn:aws:s3:::copy-bucket' };
const goodRule: ReplicationRule = {
  ID: 'evidence-copy',
  Status: 'Enabled',
  Filter: { Prefix: '' },
  Destination: { Bucket: 'arn:aws:s3:::copy-bucket' },
};

interface File {
  key: string;
  /** When it was written. */
  at: number;
  status?: string;
}

function ports(
  files: File[],
  rules: ReplicationRule[] | 'none' = [goodRule],
  pageSize = 1000,
  now = NOW,
) {
  const listed: string[] = [];
  const headed: string[] = [];
  let seed = 0;
  const p: CopyCheckPorts = {
    replicationRules: async () => (rules === 'none' ? undefined : rules),
    async list(prefix, token) {
      listed.push(prefix);
      const all = files.filter((f) => f.key.startsWith(prefix));
      const start = token ? Number(token) : 0;
      const page = all.slice(start, start + pageSize);
      return {
        objects: page.map((f) => ({ key: f.key, lastModified: new Date(f.at) })),
        ...(start + pageSize < all.length ? { next: String(start + pageSize) } : {}),
      };
    },
    async replicationStatus(key) {
      headed.push(key);
      return files.find((f) => f.key === key)!.status;
    },
    now: () => now,
    // Deterministic, spread over [0, 1).
    random: () => (seed = (seed * 9301 + 49297) % 233280) / 233280,
  };
  return { p, listed, headed };
}

/** File n, written `ago` before NOW, in the date folder of when it was written. */
const file = (n: number, ago: number, status?: string, now = NOW): File => {
  const at = now - ago;
  return {
    key: `observations/${new Date(at).toISOString().slice(0, 10)}/src/${String(n).padStart(5, '0')}/i.json`,
    at,
    ...(status ? { status } : {}),
  };
};

describe('evidence copy check', () => {
  it('is healthy when the rule is on and files are copied or briefly pending', async () => {
    const { p, listed } = ports([
      file(1, 20 * MIN, 'COMPLETED'),
      file(2, 30 * MIN, 'PENDING'),
      file(3, 8 * HOUR, 'COMPLETED'),
    ]);
    const r = await checkCopy(p, target);
    expect(r).toEqual({
      healthy: true,
      problems: [],
      checked: 3,
      listed: 3,
      statuses: { COMPLETED: 2, PENDING: 1 },
    });
    // Every date the window touches: 13:00 back 26 hours is yesterday 11:00.
    expect(listed).toEqual(['observations/2026-11-22/', 'observations/2026-11-23/']);
  });

  it('lists every date the window touches, yesterday too just after midnight', () => {
    expect(windowDays(Date.parse('2026-11-23T00:30:00Z'))).toEqual([
      '2026-11-21',
      '2026-11-22',
      '2026-11-23',
    ]);
    expect(windowDays(Date.parse('2026-11-23T00:10:00Z'))).toEqual(['2026-11-21', '2026-11-22']);
    expect(windowDays(Date.parse('2026-11-23T01:00:00Z'))).toEqual([
      '2026-11-21',
      '2026-11-22',
      '2026-11-23',
    ]);
    expect(windowDays(Date.parse('2026-11-23T03:00:00Z'))).toEqual(['2026-11-22', '2026-11-23']);
  });

  it("finds yesterday's uncopied file at 00:30", async () => {
    const now = Date.parse('2026-11-23T00:30:00Z');
    const r = await checkCopy(
      ports([file(1, 3 * HOUR, undefined, now)], [goodRule], 1000, now).p,
      target,
    );
    expect(r.healthy).toBe(false);
    expect(r.problems).toEqual(['1 of 1 sampled occurrence archives are not copied (NONE 1)']);
  });

  it('passes a quiet day on the files, and still checks the rule', async () => {
    expect((await checkCopy(ports([]).p, target)).healthy).toBe(true);
    const r = await checkCopy(ports([], [{ ...goodRule, Status: 'Disabled' }]).p, target);
    expect(r.healthy).toBe(false);
    expect(r.problems).toEqual(['the replication rule evidence-copy is Disabled']);
  });

  it('fails when copying is switched off, pointed elsewhere, or narrowed', async () => {
    const cases: [ReplicationRule[] | 'none', RegExp][] = [
      ['none', /has no replication configuration/],
      [[], /rule evidence-copy is missing/],
      [[{ ...goodRule, ID: 'other' }], /rule evidence-copy is missing/],
      [
        [{ ...goodRule, Destination: { Bucket: 'arn:aws:s3:::elsewhere' } }],
        /sends to arn:aws:s3:::elsewhere/,
      ],
      [[{ ...goodRule, Filter: { Prefix: 'raw/' } }], /no longer covers the whole bucket/],
      [
        [{ ...goodRule, Filter: { Prefix: '', Tag: { Key: 'a', Value: 'b' } } }],
        /no longer covers/,
      ],
      [[{ ...goodRule, Filter: undefined, Prefix: 'observations/' }], /no longer covers/],
    ];
    for (const [rules, problem] of cases) {
      const r = await checkCopy(ports([file(1, HOUR, 'COMPLETED')], rules).p, target);
      expect(r.healthy, String(problem)).toBe(false);
      expect(r.problems[0]).toMatch(problem);
    }
  });

  it('fails on a file that failed, has no status, or is stuck pending', async () => {
    for (const [f, status] of [
      [file(1, HOUR, 'FAILED'), 'FAILED 1'],
      [file(1, HOUR), 'NONE 1'],
      [file(1, 7 * HOUR, 'PENDING'), 'PENDING 1'],
      [file(1, 7 * HOUR, 'FAILED'), 'FAILED 1'],
    ] as const) {
      const r = await checkCopy(ports([f]).p, target);
      expect(r.healthy, status).toBe(false);
      expect(r.problems).toEqual([`1 of 1 sampled occurrence archives are not copied (${status})`]);
    }
  });

  it('keeps a failure in view all day: a 10:50 batch still fails at 12:00, 13:00 and the next morning', async () => {
    const written = Date.parse('2026-11-23T10:50:00Z');
    for (const hour of [12, 13, 24 + 9]) {
      const at = Date.parse('2026-11-23T00:00:00Z') + hour * HOUR;
      const { p } = ports([file(1, NOW - written, 'FAILED')], [goodRule], 1000, at);
      expect((await checkCopy(p, target)).healthy, `at hour ${hour}`).toBe(false);
    }
  });

  it('ignores files too new to judge and too old to matter', async () => {
    const r = await checkCopy(
      ports([file(1, 5 * MIN, 'PENDING'), file(2, 27 * HOUR), file(3, 2 * HOUR, 'COMPLETED')]).p,
      target,
    );
    expect(r).toMatchObject({ healthy: true, checked: 1, listed: 1 });
  });

  it('sees stuck older files however busy the newest are', async () => {
    // Writes every minute keep the newest always pending; everything older is stuck.
    const files = [
      ...Array.from({ length: 300 }, (_, n) => file(n, 20 * MIN + n * MIN, 'PENDING')),
      ...Array.from({ length: 500 }, (_, n) => file(1000 + n, 6 * HOUR + n * MIN, 'PENDING')),
    ];
    const { p, headed } = ports(files, [goodRule], 100);
    const r = await checkCopy(p, target);
    expect(r.healthy).toBe(false);
    expect(r.problems).toEqual([
      '10 of 20 sampled occurrence archives are not copied (PENDING 20)',
    ]);
    // The 10 newest, and 10 of the older ones.
    expect(headed.slice(0, 10)).toEqual(files.slice(0, 10).map((f) => f.key));
    expect(headed.slice(10).every((k) => files.slice(300).some((f) => f.key === k))).toBe(true);
  });

  it('samples the older files across the whole window, not just the first listed', async () => {
    const files = Array.from({ length: 2000 }, (_, n) =>
      file(n, 6 * HOUR + n * 30_000, 'COMPLETED'),
    );
    const { p, headed } = ports(files, [goodRule], 250);
    await checkCopy(p, target);
    const picked = headed.map((k) => files.findIndex((f) => f.key === k));
    expect(picked).toHaveLength(10);
    expect(Math.max(...picked)).toBeGreaterThan(1000);
  });

  it('fails rather than pass a date folder too big to list in full', async () => {
    const many = Array.from({ length: MAX_PAGES_PER_DAY + 1 }, (_, n) =>
      file(n, HOUR, 'COMPLETED'),
    );
    const busy = ports(many, [goodRule], 1);
    const r = await checkCopy(busy.p, target);
    expect(busy.listed.filter((x) => x === 'observations/2026-11-23/')).toHaveLength(
      MAX_PAGES_PER_DAY,
    );
    expect(r.healthy).toBe(false);
    expect(r.problems).toEqual([
      `observations/2026-11-23/ holds more than ${MAX_PAGES_PER_DAY * 1000} archives, more than the check lists`,
    ]);
  });
});

describe('evidence copy check handler', () => {
  it('publishes 1 or 0 as an embedded metric and returns the result', async () => {
    const lines: string[] = [];
    const logs: string[] = [];
    const run = async (rules: ReplicationRule[] | 'none') =>
      createHandler({
        ports: ports([], rules).p,
        target,
        installation: { prefix: 'other', environment: 'dev' },
        write: (l) => lines.push(l),
        log: createLogger({}, (l) => logs.push(l)),
      })();
    expect((await run([goodRule])).healthy).toBe(true);
    expect((await run('none')).healthy).toBe(false);
    expect(lines.map((l) => JSON.parse(l).EvidenceCopyHealthy)).toEqual([1, 0]);
    expect(JSON.parse(lines[0]!)._aws.CloudWatchMetrics[0]).toEqual({
      Namespace: 'Muster/EvidenceCopy',
      Dimensions: [['Prefix', 'Environment']],
      Metrics: [{ Name: 'EvidenceCopyHealthy', Unit: 'Count' }],
    });
    expect(JSON.parse(lines[0]!)).toMatchObject({ Prefix: 'other', Environment: 'dev' });
    expect(logs.map((l) => JSON.parse(l).level)).toEqual(['info', 'error']);
  });

  it('reports 0 when the check cannot run, so a broken permission never looks healthy', async () => {
    const lines: string[] = [];
    const { p } = ports([]);
    p.replicationRules = async () => {
      throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
    };
    const r = await createHandler({
      ports: p,
      target,
      installation: { prefix: 'other', environment: 'dev' },
      write: (l) => lines.push(l),
      log: createLogger({}, () => {}),
    })();
    expect(r).toEqual({
      healthy: false,
      problems: ['the check could not run: AccessDenied'],
      checked: 0,
      listed: 0,
      statuses: {},
    });
    expect(JSON.parse(lines[0]!).EvidenceCopyHealthy).toBe(0);
    for (const prefix of ['muster', 'other'])
      expect(JSON.parse(emfLine({ prefix, environment: 'dev' }, true, 1))).toMatchObject({
        Prefix: prefix,
        Environment: 'dev',
      });
    expect(emfLine({ prefix: 'other', environment: 'dev' }, true, 1)).toContain(
      '"EvidenceCopyHealthy":1',
    );
  });
});

describe('s3Ports', () => {
  it("asks about the evidence bucket only as owned by the deployment's account", async () => {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const s3 = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ name: cmd.constructor.name, input: cmd.input });
        return {
          ReplicationConfiguration: { Rules: [] },
          Contents: [],
          ReplicationStatus: 'COMPLETED',
        };
      },
    } as unknown as S3Client;
    const ports = s3Ports(s3, evidenceBucket('evidence', '111111111111'));
    await ports.replicationRules();
    await ports.list('observations/', undefined);
    expect(await ports.replicationStatus('observations/a.json')).toBe('COMPLETED');
    expect(sent.map((c) => c.name)).toEqual([
      'GetBucketReplicationCommand',
      'ListObjectsV2Command',
      'HeadObjectCommand',
    ]);
    for (const c of sent)
      expect(c.input, c.name).toMatchObject({
        Bucket: 'evidence',
        ExpectedBucketOwner: '111111111111',
      });
  });
});
