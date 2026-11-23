import { describe, expect, it } from 'vitest';
import {
  checkCopy,
  MAX_PAGES_PER_DAY,
  type CopyCheckPorts,
  type ReplicationRule,
} from '../src/evidence-copy/check.js';
import { createHandler, emfLine } from '../src/evidence-copy/check-handler.js';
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
  ageMs: number;
  status?: string;
}

function ports(files: File[], rules: ReplicationRule[] | 'none' = [goodRule], pageSize = 1000) {
  const listed: string[] = [];
  const headed: string[] = [];
  const p: CopyCheckPorts = {
    replicationRules: async () => (rules === 'none' ? undefined : rules),
    async list(prefix, token) {
      listed.push(prefix);
      const all = files.filter((f) => f.key.startsWith(prefix));
      const start = token ? Number(token) : 0;
      const page = all.slice(start, start + pageSize);
      return {
        objects: page.map((f) => ({ key: f.key, lastModified: new Date(NOW - f.ageMs) })),
        ...(start + pageSize < all.length ? { next: String(start + pageSize) } : {}),
      };
    },
    async replicationStatus(key) {
      headed.push(key);
      return files.find((f) => f.key === key)!.status;
    },
    now: () => NOW,
  };
  return { p, listed, headed };
}

const today = (n: number, ageMs: number, status?: string): File => ({
  key: `observations/2026-11-23/src/${String(n).padStart(4, '0')}/i.json`,
  ageMs,
  ...(status ? { status } : {}),
});

describe('evidence copy check', () => {
  it('is healthy when the rule is on and the newest files are copied or briefly pending', async () => {
    const { p, listed } = ports([today(1, 20 * MIN, 'COMPLETED'), today(2, 30 * MIN, 'PENDING')]);
    const r = await checkCopy(p, target);
    expect(r).toEqual({
      healthy: true,
      problems: [],
      checked: 2,
      statuses: { COMPLETED: 1, PENDING: 1 },
    });
    // Today's folder and yesterday's: the window reaches back 26 hours.
    expect(listed).toEqual(['observations/2026-11-23/', 'observations/2026-11-22/']);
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
      const r = await checkCopy(ports([today(1, HOUR, 'COMPLETED')], rules).p, target);
      expect(r.healthy, String(problem)).toBe(false);
      expect(r.problems[0]).toMatch(problem);
    }
  });

  it('fails on a file that failed, has no status, or is stuck pending', async () => {
    for (const [file, status] of [
      [today(1, HOUR, 'FAILED'), 'FAILED 1'],
      [today(1, HOUR), 'NONE 1'],
      [today(1, 7 * HOUR, 'PENDING'), 'PENDING 1'],
    ] as const) {
      const r = await checkCopy(ports([file]).p, target);
      expect(r.healthy).toBe(false);
      expect(r.problems).toEqual([
        `1 of the 1 newest occurrence archives are not copied (${status})`,
      ]);
    }
  });

  it('keeps a failure in view all day: a 10:50 batch still fails at 12:00, 13:00 and the next morning', async () => {
    const written = Date.parse('2026-11-23T10:50:00Z');
    for (const hour of [12, 13, 24 + 9]) {
      const at = Date.parse('2026-11-23T00:00:00Z') + hour * HOUR;
      const { p } = ports([today(1, NOW - written, 'FAILED')]);
      p.now = () => at;
      expect((await checkCopy(p, target)).healthy, `at hour ${hour}`).toBe(false);
    }
  });

  it('ignores files too new to judge and too old to matter', async () => {
    const r = await checkCopy(
      ports([today(1, 5 * MIN, 'PENDING'), today(2, 27 * HOUR), today(3, 2 * HOUR, 'COMPLETED')]).p,
      target,
    );
    expect(r).toMatchObject({ healthy: true, checked: 1 });
  });

  it('checks the 20 newest, and bounds the listing of a busy day', async () => {
    const files = Array.from({ length: 30 }, (_, n) =>
      today(n, (20 + n) * MIN, n >= 20 ? 'FAILED' : 'COMPLETED'),
    );
    const { p, headed } = ports(files, [goodRule], 5);
    const r = await checkCopy(p, target);
    expect(r.healthy).toBe(true);
    expect(headed).toHaveLength(20);
    expect(headed).not.toContain(files[25]!.key);

    const many = Array.from({ length: (MAX_PAGES_PER_DAY + 5) * 2 }, (_, n) =>
      today(n, HOUR, 'COMPLETED'),
    );
    const busy = ports(many, [goodRule], 2);
    await checkCopy(busy.p, target);
    expect(busy.listed.filter((x) => x === 'observations/2026-11-23/')).toHaveLength(
      MAX_PAGES_PER_DAY,
    );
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
        environment: 'dev',
        write: (l) => lines.push(l),
        log: createLogger({}, (l) => logs.push(l)),
      })();
    expect((await run([goodRule])).healthy).toBe(true);
    expect((await run('none')).healthy).toBe(false);
    expect(lines.map((l) => JSON.parse(l).EvidenceCopyHealthy)).toEqual([1, 0]);
    expect(JSON.parse(lines[0]!)._aws.CloudWatchMetrics[0]).toEqual({
      Namespace: 'Muster/EvidenceCopy',
      Dimensions: [['Environment']],
      Metrics: [{ Name: 'EvidenceCopyHealthy', Unit: 'Count' }],
    });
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
      environment: 'dev',
      write: (l) => lines.push(l),
      log: createLogger({}, () => {}),
    })();
    expect(r).toEqual({
      healthy: false,
      problems: ['the check could not run: AccessDenied'],
      checked: 0,
      statuses: {},
    });
    expect(JSON.parse(lines[0]!).EvidenceCopyHealthy).toBe(0);
    expect(emfLine('x', true, 1)).toContain('"EvidenceCopyHealthy":1');
  });
});
