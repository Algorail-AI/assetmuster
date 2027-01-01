/**
 * The smoke test's comparison of a restored observations table with the live one (ADR-0018).
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Item } from '../src/rebuild/compare.js';
import { main as cliMain } from '../src/rebuild/restore-compare-cli.js';
import { compareObservations } from '../src/rebuild/restore-compare.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CUTOFF = '2026-10-20T12:00:00.000Z';
const AT = Math.floor(Date.parse(CUTOFF) / 1000);

const hot = (id: string, extra: Record<string, unknown> = {}): Item => ({
  pk: 'SRC#seed-01',
  sk: `OBS#${id}`,
  instance: `I-${id}`,
  observation: { observationId: id, attributes: { deviceName: id } },
  hotUntil: AT + 86_400,
  ttl: AT + 86_400,
  archivedAt: '2026-10-19T08:00:00.000Z',
  ...extra,
});
const decision = (id: string, extra: Record<string, unknown> = {}): Item => ({
  pk: `DECAUTO#seed-01#${id}`,
  sk: `I-${id}`,
  decision: { kind: 'assigned', assetId: 'A1' },
  ttl: AT + 3_600,
  archivedAt: '2026-10-19T08:00:01.000Z',
  ...extra,
});
const todo = (id: string): Item => ({
  pk: `TODO#seed-01#${id}`,
  sk: `I-${id}`,
  receivedAt: '2026-10-20T11:59:00.000Z',
  archivePending: 'T07',
});
const restoredFrom = (i: Item): Item =>
  i.pk.startsWith('TODO#') ? { ...i } : { ...i, archivedAt: CUTOFF };

describe('compareObservations', () => {
  const live = [hot('o1'), decision('o1'), hot('o2'), todo('o2')];

  it('finds a faithful restore equal, apart from archivedAt', () => {
    const r = compareObservations(live, live.map(restoredFrom), CUTOFF);
    expect(r).toMatchObject({ equal: true, differenceCount: 0, items: { live: 4, restored: 4 } });
  });

  it('leaves out batch receipts and items that expired by the cutoff', () => {
    const r = compareObservations(
      [
        ...live,
        { pk: 'BATCH#seed-01', sk: 'R1', receivedAt: CUTOFF },
        hot('old', { ttl: AT }),
        decision('old', { ttl: AT - 10 }),
      ],
      live.map(restoredFrom),
      CUTOFF,
    );
    expect(r).toMatchObject({ equal: true, expired: 2 });
  });

  it('reports a missing, extra or different item', () => {
    const restored = [
      restoredFrom(hot('o1', { observation: { observationId: 'o1', attributes: {} } })),
      restoredFrom(decision('o1')),
      todo('o2'),
      restoredFrom(hot('o3')),
    ];
    const r = compareObservations(live, restored, CUTOFF);
    expect(r.equal).toBe(false);
    expect(r.differences.sort()).toEqual(
      [
        'differs: SRC#seed-01 / OBS#o1',
        'only in the live table: SRC#seed-01 / OBS#o2',
        'only in the restored table: SRC#seed-01 / OBS#o3',
      ].sort(),
    );
  });

  it('leaves out, on both sides, items that expired between the cutoff and the comparison', () => {
    const soon = hot('soon', { ttl: AT + 60 });
    const later = AT + 120;
    const at = new Date(later * 1000).toISOString();
    // DynamoDB deleted it from the live table only; the other way round must pass too.
    const r = compareObservations(live, [...live, soon].map(restoredFrom), CUTOFF, at);
    expect(r).toMatchObject({ equal: true, items: { live: 4, restored: 4 } });
    expect(compareObservations([...live, soon], live.map(restoredFrom), CUTOFF, at).equal).toBe(
      true,
    );
    // Before it expires, it must be on both sides.
    expect(compareObservations([...live, soon], live.map(restoredFrom), CUTOFF).equal).toBe(false);
  });

  it('counts a restored item that had expired by the cutoff as a difference', () => {
    const r = compareObservations([], [restoredFrom(hot('old', { ttl: AT }))], CUTOFF);
    expect(r.differences).toEqual(['restored, but expired by the cutoff: SRC#seed-01 / OBS#old']);
  });

  it("compares a to-do's every attribute", () => {
    const r = compareObservations(
      [todo('o2')],
      [{ ...todo('o2'), receivedAt: '2026-10-20T11:00:00.000Z' }],
      CUTOFF,
    );
    expect(r.differences).toEqual(['differs: TODO#seed-01#o2 / I-o2']);
  });

  it('counts a live item still pending archival as a difference', () => {
    const pending: Item = { ...hot('o1'), archivePending: 'P03' };
    delete pending.archivedAt;
    const r = compareObservations([pending], [], CUTOFF);
    expect(r.differences).toEqual([
      'still pending archival in the live table: SRC#seed-01 / OBS#o1',
    ]);
  });

  it('counts a restored item a restore never writes as a difference', () => {
    const r = compareObservations([], [{ pk: 'BATCH#seed-01', sk: 'R1' }], CUTOFF);
    expect(r.differences).toEqual([
      'restored, but not an item a restore writes: BATCH#seed-01 / R1',
    ]);
  });

  it('keeps at most 50 differences but counts them all', () => {
    const many = Array.from({ length: 60 }, (_, n) => hot(`x${n}`));
    const r = compareObservations(many, [], CUTOFF);
    expect(r.differenceCount).toBe(60);
    expect(r.differences).toHaveLength(50);
  });

  it('refuses a cutoff or comparison time that is not a time', () => {
    expect(() => compareObservations([], [], 'yesterday')).toThrow('not a time');
    expect(() => compareObservations([], [], CUTOFF, 'soon')).toThrow('not a time');
  });
});

describe('the compare commands, run as commands', () => {
  // Each CLI runs only as its own entry point: importing one module must not start another.
  const run = (cli: string) =>
    spawnSync(
      resolve(HERE, '../node_modules/.bin/tsx'),
      [resolve(HERE, `../src/rebuild/${cli}`), 'r'],
      {
        encoding: 'utf8',
        timeout: 60_000,
      },
    );

  it.each([
    ['restore-compare-cli.ts', 'usage: restore-compare-cli.ts'],
    ['compare-cli.ts', 'usage: compare-cli.ts'],
  ])('%s prints its own usage and exits 2', (cli, usage) => {
    const r = run(cli);
    expect(r.status).toBe(2);
    // Its own usage and no other command's, each way to call it on a line.
    expect(r.stdout.match(/usage: \S+/g)).toEqual([usage]);
    const name = usage.slice('usage: '.length);
    for (const line of r.stdout.trim().split('\n')) expect(line).toContain(` ${name} <`);
  });
});

describe('restore-compare-cli main', () => {
  const tables: Record<string, Item[]> = { live: [hot('o1')], fresh: [restoredFrom(hot('o1'))] };
  const scan = (t: string) => Promise.resolve(tables[t] ?? []);
  // A fixed clock: on the real one, the fixtures would expire and the results change.
  const main = (args: string[], s: typeof scan, print: (l: string) => void) =>
    cliMain(args, s, print, () => new Date(CUTOFF));

  it('exits 0 for equal tables and prints the summary', async () => {
    const lines: string[] = [];
    expect(await main(['r', 'live', 'fresh', CUTOFF], scan, (l) => lines.push(l))).toBe(0);
    expect(JSON.parse(lines[0]!)).toMatchObject({ equal: true });
  });

  it('exits 1 for different tables', async () => {
    expect(await main(['r', 'live', 'none', CUTOFF], scan, () => undefined)).toBe(1);
  });

  it('exits 2 on bad arguments, the same table twice, or a read failure', async () => {
    const lines: string[] = [];
    const print = (l: string) => lines.push(l);
    expect(await main(['r', 'live', 'fresh'], scan, print)).toBe(2);
    expect(await main(['r', 'live', 'live', CUTOFF], scan, print)).toBe(2);
    expect(await main(['r', 'live', 'fresh', 'soon'], scan, print)).toBe(2);
    expect(
      await main(['r', 'live', 'fresh', CUTOFF], () => Promise.reject(new Error('denied')), print),
    ).toBe(2);
    expect(lines.at(-1)).toBe('restore-compare: cannot read the tables: Error');
  });
});
