import { beforeEach, describe, expect, it } from 'vitest';
import { confirmArchive, type ConfirmOutcome } from '../src/archive/confirm.js';
import type { MetricsWriter } from '../src/archive/metrics.js';
import { DEFAULT_SWEEP_BUDGET, mapLimit, runSweep, type SweepDeps } from '../src/archive/sweep.js';
import type { ItemKey } from '../src/store/types.js';
import {
  archiveObject,
  FakeArchiveS3,
  FakeArchiveTable,
  FakeCheckpoints,
  hotUntilFor,
  observation,
} from './archive-fakes.js';
import { silentLog } from './fakes.js';

let clock: number;
let table: FakeArchiveTable;
let s3: FakeArchiveS3;
let checkpoints: FakeCheckpoints;
let emitted: Parameters<MetricsWriter>[0][];
let failOnce: Set<string>;
let n: number;

const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

beforeEach(() => {
  clock = Date.parse('2026-09-10T12:00:00.000Z');
  table = new FakeArchiveTable();
  s3 = new FakeArchiveS3();
  checkpoints = new FakeCheckpoints();
  emitted = [];
  failOnce = new Set();
  n = 0;
});

/** Add a pending observation received `ageMin` minutes ago, archived by ingestion as usual. */
function arrive(ageMin: number, shard = 'P00'): ItemKey {
  const o = observation(++n, iso(clock - ageMin * MIN));
  const instance = `01J000000000000000000${String(n).padStart(5, '0')}`;
  const archive = archiveObject(o, instance, hotUntilFor(o));
  s3.objects.set(archive.key, archive.body);
  return table.put(o, { instance, archivePending: shard, hotUntil: hotUntilFor(o) });
}

/** Replace an item's archive with different content: a permanent mismatch. */
function mismatchArchive(k: ItemKey) {
  const it = table.get(k)!;
  const bad = archiveObject({ ...it.observation, assetType: 'other' }, it.instance!, it.hotUntil!);
  s3.objects.set(bad.key, bad.body);
}

function deps(over: Partial<SweepDeps['budget']> = {}, shards = ['P00', 'P01']): SweepDeps {
  return {
    observations: table,
    checkpoints,
    confirm: async (key): Promise<ConfirmOutcome> => {
      if (failOnce.delete(key.sk)) throw new Error('simulated throttling');
      return confirmArchive(
        {
          observations: table,
          evidence: s3,
          now: () => new Date(clock),
          log: silentLog,
        },
        key,
      );
    },
    metrics: (v) => void emitted.push(v),
    log: silentLog,
    now: () => new Date(clock),
    budget: { ...DEFAULT_SWEEP_BUDGET, pageSize: 2, ...over },
    shards,
  };
}

const confirmed = (k: ItemKey) => table.get(k)!.archivedAt !== undefined;

describe('runSweep', () => {
  it('confirms pending entries older than 15 minutes and leaves newer ones to the stream path', async () => {
    const old = arrive(30);
    const fresh = arrive(5);
    const r = await runSweep(deps());
    expect(confirmed(old)).toBe(true);
    expect(confirmed(fresh)).toBe(false);
    expect(r).toMatchObject({ shardsCompleted: 2, confirmations: 1, pendingCount: 1 });
    expect(r.oldestPendingAgeSeconds).toBe(5 * 60);
  });

  it('emits all six metrics, including the heartbeat when nothing is pending', async () => {
    await runSweep(deps());
    expect(emitted).toEqual([
      {
        PendingCount: 0,
        OldestPendingAgeSeconds: 0,
        Confirmations: 0,
        ContentMismatches: 0,
        Failures: 0,
        SweepHeartbeat: 2,
      },
    ]);
  });

  it('resumes from its checkpoint with the same cutoff when the item budget runs out', async () => {
    const keys = [arrive(40), arrive(39), arrive(38), arrive(37), arrive(36)];
    const first = await runSweep(deps({ maxItems: 2 }, ['P00']));
    expect(first.shardsCompleted).toBe(0);
    expect(keys.map(confirmed)).toEqual([true, true, false, false, false]);
    const saved = checkpoints.saved.get('P00')!;
    expect(saved.cutoff).toBe(iso(clock - 15 * MIN));
    expect(saved.cursor).toBeDefined();

    // Time passes and an entry arrives that would be inside a new cutoff but not the saved one.
    clock += 30 * MIN;
    const late = arrive(20);
    await runSweep(deps({ maxItems: 2 }, ['P00']));
    expect(checkpoints.saved.get('P00')!.cutoff).toBe(saved.cutoff);
    expect(keys.map(confirmed)).toEqual([true, true, true, true, false]);
    expect(confirmed(late)).toBe(false);
  });

  it('resets the checkpoint when a pass completes, so the next pass starts from the oldest entry', async () => {
    arrive(40);
    await runSweep(deps({}, ['P00']));
    const saved = checkpoints.saved.get('P00')!;
    expect(saved.cursor).toBeUndefined();
    expect(saved.cutoff).toBeUndefined();
    expect(saved.lastPassCompletedAt).toBe(iso(clock));
  });

  it('retries an item that failed in an earlier pass, even under sustained new arrivals', async () => {
    const stuck = arrive(60);
    failOnce.add(stuck.sk);
    for (let run = 0; run < 6; run++) {
      for (let i = 0; i < 3; i++) arrive(16); // steady arrivals behind the item
      await runSweep(deps({ maxItems: 4 }, ['P00']));
      clock += 60 * MIN;
    }
    expect(confirmed(stuck)).toBe(true);
    expect(emitted.some((m) => (m.Failures ?? 0) > 0)).toBe(true);
  });

  it('picks up an index entry that appears late on a later pass', async () => {
    const a = arrive(50);
    const lagging = arrive(45);
    const b = arrive(40);
    table.notYetIndexed.add(`${lagging.pk}|${lagging.sk}`);
    await runSweep(deps({}, ['P00']));
    expect([confirmed(a), confirmed(lagging), confirmed(b)]).toEqual([true, false, true]);
    table.notYetIndexed.clear(); // it shows up behind where the last pass already went
    clock += 60 * MIN;
    await runSweep(deps({}, ['P00']));
    expect(confirmed(lagging)).toBe(true);
  });

  it('stops at the time budget, saves its place, and reports an incomplete pass', async () => {
    arrive(40);
    arrive(39);
    arrive(38);
    const d = deps({ timeBudgetMs: 5 * MIN }, ['P00']);
    const confirm = d.confirm;
    d.confirm = async (k) => {
      clock += 3 * MIN; // slow confirmations exhaust the budget
      return confirm(k);
    };
    const r = await runSweep(d);
    expect(r.shardsCompleted).toBe(0);
    expect(checkpoints.saved.get('P00')!.cursor).toBeDefined();
    expect(emitted[0]!.SweepHeartbeat).toBe(0);
  });

  it('keeps an earlier pass-completion time while a later pass is incomplete', async () => {
    arrive(40);
    await runSweep(deps({}, ['P00']));
    const completedAt = checkpoints.saved.get('P00')!.lastPassCompletedAt;
    arrive(30);
    arrive(29);
    arrive(28);
    clock += 60 * MIN;
    await runSweep(deps({ maxItems: 2 }, ['P00']));
    expect(checkpoints.saved.get('P00')!.lastPassCompletedAt).toBe(completedAt);
  });

  it('counts a shard whose query fails as incomplete and as a failure, and still finishes the others', async () => {
    const ok = arrive(30, 'P01');
    table.failList = (s) => s === 'P00';
    const r = await runSweep(deps());
    expect(confirmed(ok)).toBe(true);
    expect(r.shardsCompleted).toBe(1);
    expect(r.failures).toBe(1);
  });

  it('counts a mismatch and leaves that item pending', async () => {
    const k = arrive(30);
    mismatchArchive(k);
    const r = await runSweep(deps({}, ['P00']));
    expect(r.mismatches).toBe(1);
    expect(r.pendingCount).toBe(1);
  });

  it('gives every shard its own share of the item budget, so a stuck shard cannot starve the rest', async () => {
    // Shard P00 holds more persistent mismatches than one run's whole budget; P01 holds one item.
    for (let i = 0; i < 6; i++) {
      const k = arrive(60, 'P00');
      mismatchArchive(k);
    }
    const lonely = arrive(30, 'P01');
    await runSweep(deps({ maxItems: 4 }));
    expect(confirmed(lonely)).toBe(true);
  });

  it('stops launching confirmations at the deadline, even part-way through a page, and loses nothing', async () => {
    const keys = [arrive(40), arrive(39), arrive(38), arrive(37)];
    const d = deps({ timeBudgetMs: 5 * MIN, pageSize: 4, perShardInFlight: 1 }, ['P00']);
    const confirm = d.confirm;
    const started: string[] = [];
    d.confirm = async (k) => {
      started.push(k.sk);
      clock += 3 * MIN; // each confirmation is slow
      return confirm(k);
    };
    const first = await runSweep(d);
    expect(started).toHaveLength(2); // the third would start after the deadline
    expect(first.shardsCompleted).toBe(0);
    // It resumes just after the last entry it tried, so the untried two come first next run.
    expect(checkpoints.saved.get('P00')!.cursor).toEqual({
      receivedAt: iso(clock - 6 * MIN - 39 * MIN),
      id: `${keys[1]!.pk}|${keys[1]!.sk}`,
    });
    clock += 60 * MIN;
    await runSweep(deps({}, ['P00']));
    expect(keys.map(confirmed)).toEqual([true, true, true, true]);
  });

  it('gives each shard its own slice of the time budget, so slow shards cannot starve later ones', async () => {
    const shards = ['P00', 'P01', 'P02', 'P03'];
    for (let i = 0; i < 10; i++) arrive(60, 'P00'); // a slow, deep shard
    const late = arrive(30, 'P03');
    const d = deps(
      { timeBudgetMs: 8 * MIN, shardsInParallel: 1, pageSize: 10, perShardInFlight: 1 },
      shards,
    );
    const confirm = d.confirm;
    d.confirm = async (k) => {
      clock += MIN; // every confirmation takes a minute
      return confirm(k);
    };
    await runSweep(d);
    // One shard at a time, 2 minutes each: P00 is cut off at its slice, and P03 still gets a turn.
    expect(confirmed(late)).toBe(true);
  });

  it('starts each run at the first shard the last run did not complete, so even overrunning confirmations skip no shard forever', async () => {
    const shards = ['P00', 'P01', 'P02', 'P03'];
    for (const sh of shards.slice(0, 3)) for (let i = 0; i < 3; i++) arrive(60, sh);
    const last = arrive(59, 'P03');
    const attemptsPerRun: number[][] = [];
    for (let run = 0; run < 6 && !confirmed(last); run++) {
      const d = deps(
        { timeBudgetMs: 8 * MIN, shardsInParallel: 1, pageSize: 1, perShardInFlight: 1 },
        shards,
      );
      const confirm = d.confirm;
      d.confirm = async (k) => {
        clock += 3 * MIN; // every confirmation overruns its 2-minute slice
        return confirm(k);
      };
      const r = await runSweep(d);
      attemptsPerRun.push(shards.map((sh) => r.shards.find((x) => x.shard === sh)!.attempted));
      clock += 60 * MIN;
    }
    // Run 1: P00, P01 and P02 each overrun, and P03 gets no turn. Run 2 starts with P03.
    expect(attemptsPerRun[0]).toEqual([1, 1, 1, 0]);
    expect(attemptsPerRun[1]![3]).toBe(1);
    expect(confirmed(last)).toBe(true);
  });

  it('rotates past a first shard whose query fails, so it cannot pin the order', async () => {
    const shards = ['P00', 'P01', 'P02', 'P03', 'P04'];
    for (const sh of ['P01', 'P02', 'P03']) for (let i = 0; i < 3; i++) arrive(60, sh);
    const last = arrive(59, 'P04');
    table.failList = (sh) => sh === 'P00';
    const starts: number[] = [];
    for (let run = 0; run < 4 && !confirmed(last); run++) {
      starts.push(checkpoints.startShard);
      const d = deps(
        { timeBudgetMs: 8 * MIN, shardsInParallel: 1, pageSize: 1, perShardInFlight: 1 },
        shards,
      );
      const confirm = d.confirm;
      d.confirm = async (k) => {
        clock += 3 * MIN;
        return confirm(k);
      };
      await runSweep(d);
      clock += 60 * MIN;
    }
    expect(starts[1]).toBe(4); // P00 failed but had its turn; P04 had none, so it goes first
    expect(confirmed(last)).toBe(true);
  });

  it('a page of slow, stuck entries cannot stall a shard: later entries are reached on later runs', async () => {
    const stuck: ItemKey[] = [];
    for (let i = 0; i < 3; i++) {
      const k = arrive(60 - i);
      mismatchArchive(k); // a permanent mismatch
      stuck.push(k);
    }
    const behind = arrive(40);
    const slow = (d: SweepDeps) => {
      const confirm = d.confirm;
      d.confirm = async (k) => {
        clock += 2 * MIN; // every confirmation is slow
        return confirm(k);
      };
      return d;
    };
    for (let run = 0; run < 3 && !confirmed(behind); run++) {
      await runSweep(
        slow(deps({ timeBudgetMs: 3 * MIN, pageSize: 4, perShardInFlight: 1 }, ['P00'])),
      );
      clock += 60 * MIN;
    }
    expect(confirmed(behind)).toBe(true);
    expect(stuck.map(confirmed)).toEqual([false, false, false]);
  });

  it('reports a partial backlog count when counting runs out of time', async () => {
    arrive(30);
    table.countRunsOut = true;
    const r = await runSweep(deps({}, ['P00']));
    expect(r.pendingCountComplete).toBe(false);
  });

  it('gives the backlog count two minutes past a budget counted from after the rotation read', async () => {
    arrive(30);
    const stops: (number | undefined)[] = [];
    const count = table.countPending.bind(table);
    table.countPending = async (shard: string, stopAtMs?: number) => {
      stops.push(stopAtMs);
      return count(shard);
    };
    checkpoints.getStartShard = async () => {
      clock += MIN; // a slow rotation read must not shorten the count's allowance
      return 0;
    };
    const afterRotation = clock + MIN;
    await runSweep(deps());
    expect(stops).toEqual([
      afterRotation + DEFAULT_SWEEP_BUDGET.timeBudgetMs + 2 * MIN,
      afterRotation + DEFAULT_SWEEP_BUDGET.timeBudgetMs + 2 * MIN,
    ]);
  });

  it('covers all sixteen shards by default', async () => {
    const d = deps();
    delete d.shards;
    const r = await runSweep(d);
    expect(r.shards.map((s) => s.shard)).toHaveLength(16);
    expect(r.shardsCompleted).toBe(16);
  });
});

describe('mapLimit', () => {
  it('keeps order and never exceeds the limit', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5], 2, async (x) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return x * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50]);
    expect(peak).toBe(2);
    expect(await mapLimit([], 3, async (x) => x)).toEqual([]);
  });
});
