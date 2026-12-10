import { canonicalJson } from '@muster/shared';
import type { DynamoDBRecord } from 'aws-lambda';
import { beforeEach, describe, expect, it } from 'vitest';
import { keyRef, observationKeys } from '../src/keys.js';
import {
  DEFAULT_DECISION_ARCHIVE_BUDGET,
  runDecisionArchiveSweep,
  type DecisionArchiveBudget,
  type DecisionArchiveDeps,
} from '../src/processing/decision-archive-sweep.js';
import { archiveDecision, processTodo, type DecideDeps } from '../src/processing/decide.js';
import { createHandler } from '../src/processing/handler.js';
import { SweepDeadline, type HardStop } from '../src/processing/hard-stop.js';
import {
  decisionObjectKey,
  DECISION_ARCHIVE_SHARDS,
  decisionOccurrenceOfKey,
  occurrenceIdentity,
  processingKeys,
  shardOf,
  type OccurrenceId,
} from '../src/processing/keys.js';
import type { ProcessingMetrics } from '../src/processing/metrics.js';
import type { DecisionArchiveItem } from '../src/processing/ports.js';
import { FakeCheckpoints } from './archive-fakes.js';
import { FakeDecisionIndex, MIN, occKey, recordingLog, world } from './sweep-kit.js';

let w: ReturnType<typeof world>;
let index: FakeDecisionIndex;
let checkpoints: FakeCheckpoints;
let emitted: ProcessingMetrics[];
let hardStop: HardStop;
let rec: ReturnType<typeof recordingLog>;
/** While set, the store refuses S3 decision writes, as the live test's IAM deny does. */
let refuseCopies: boolean;

beforeEach(() => {
  w = world();
  index = new FakeDecisionIndex(w.store);
  checkpoints = new FakeCheckpoints();
  emitted = [];
  hardStop = { at: Number.POSITIVE_INFINITY };
  rec = recordingLog();
  refuseCopies = false;
  const put = w.store.putDecisionObject.bind(w.store);
  w.store.putDecisionObject = async (key, body) => (refuseCopies ? 'forbidden' : put(key, body));
});

function deps(
  over: Omit<Partial<DecisionArchiveDeps>, 'budget'> & {
    budget?: Partial<DecisionArchiveBudget>;
  } = {},
): DecisionArchiveDeps {
  const { budget, ...rest } = over;
  return {
    index,
    checkpoints,
    store: w.store,
    ageStore: w.store,
    hardStop,
    metrics: (m) => void emitted.push(m),
    log: rec.log,
    now: w.now,
    sleep: async () => undefined,
    ...rest,
    budget: { ...DEFAULT_DECISION_ARCHIVE_BUDGET, ...budget },
  };
}

const decideDeps = (log = recordingLog().log): DecideDeps => ({
  store: w.store,
  log,
  metrics: {},
  now: w.now,
  observationHotDays: 400,
  sleep: async () => undefined,
});

/** A report decided by the stream, whose copy to S3 was refused: committed, never copied. */
async function uncopied(ageMs: number): Promise<OccurrenceId> {
  const occ = w.ingest(ageMs);
  refuseCopies = true;
  expect(await processTodo(decideDeps(), occ)).toBe('unfinished');
  refuseCopies = false;
  return occ;
}

const item = (o: OccurrenceId) => w.store.decisions.get(occKey(o))!;
const copyOf = (o: OccurrenceId) => w.store.decisionObjects.get(decisionObjectKey(o));
const shardOfOcc = (o: OccurrenceId) => shardOf('D', occurrenceIdentity(o));
const handled = (o: OccurrenceId) =>
  rec.lines.filter(
    (l) => l.msg === 'decision handled' && l.fields.observationId === o.observationId,
  );

describe('the decision-archive sweep (ADR-0017 sections 10 and 12)', () => {
  it('copies a committed decision the stream never copied, with the bytes the stream writes, and marks it', async () => {
    const occ = await uncopied(10 * MIN);
    expect(item(occ).archivePending).toBe(shardOfOcc(occ));
    expect(copyOf(occ)).toBeUndefined();

    const r = await runDecisionArchiveSweep(deps());
    expect(r.outcomes).toEqual({ done: 1 });
    expect(copyOf(occ)).toBe(canonicalJson(w.decisionOf(occ)));
    expect(item(occ)).toMatchObject({ ttl: w.decisionOf(occ)!.hotUntil });
    expect(item(occ).archivedAt).toBeDefined();
    expect(item(occ).archivePending).toBeUndefined();
    expect(emitted).toEqual([
      { OldestUnarchivedDecisionAgeSeconds: 0, DecisionArchiveSweepRuns: 1 },
    ]);
    expect(handled(occ)[0]?.fields).toMatchObject({ trigger: 'sweep', outcome: 'done' });

    // The bytes are exactly the stream's: an archive made inline is the same canonical form.
    const inline = w.ingest(10 * MIN);
    expect(await processTodo(decideDeps(), inline)).toBe('done');
    expect(copyOf(inline)).toBe(canonicalJson(w.decisionOf(inline)));
  });

  it("leaves decisions that arrived after the run's cutoff to the stream", async () => {
    const young = await uncopied(1 * MIN);
    w.clock += 3 * MIN; // arrived 4 minutes ago, decided 3 minutes ago
    const r = await runDecisionArchiveSweep(deps());
    expect(r.attempted).toBe(0);
    expect(copyOf(young)).toBeUndefined();
    // Not hidden from the age, though: it counts from its commit.
    expect(emitted[0]!.OldestUnarchivedDecisionAgeSeconds).toBe(3 * 60);
  });

  it('treats an index entry for a decision already archived, or gone, as done: no write, no corruption', async () => {
    const archived = w.ingest(10 * MIN);
    expect(await processTodo(decideDeps(), archived)).toBe('done');
    const shard = shardOfOcc(archived);
    const gone = { sourceId: 'cmdb', observationId: 'expired', instance: '01JX' };
    index.extra.push(
      { shard, key: processingKeys.decision(archived), receivedAt: '2026-10-17T11:00:00.000Z' },
      { shard, key: processingKeys.decision(gone), receivedAt: '2026-10-17T11:01:00.000Z' },
    );
    const writes = w.store.decisionObjects.size;
    const r = await runDecisionArchiveSweep(deps({ shards: [shard] }));
    expect(r.outcomes).toEqual({ done: 2 });
    expect(w.store.decisionObjects.size).toBe(writes);
    expect(emitted[0]!.Corruption).toBeUndefined();
    expect(r.completed).toBe(true);
  });

  it('marks a decision whose copy already exists and matches', async () => {
    const occ = await uncopied(10 * MIN);
    w.store.decisionObjects.set(decisionObjectKey(occ), canonicalJson(w.decisionOf(occ)));
    const r = await runDecisionArchiveSweep(deps());
    expect(r.outcomes).toEqual({ done: 1 });
    expect(item(occ).archivedAt).toBeDefined();
  });

  it('never overwrites a copy that differs: counted, left unarchived, not retried, met again on the next pass', async () => {
    const occ = await uncopied(10 * MIN);
    w.store.decisionObjects.set(decisionObjectKey(occ), '{"tampered":true}');
    const r1 = await runDecisionArchiveSweep(deps());
    expect(r1.outcomes).toEqual({ stopped: 1 });
    expect(emitted[0]!.ArchiveMismatches).toBe(1);
    expect(item(occ).archivePending).toBeDefined();
    expect(copyOf(occ)).toBe('{"tampered":true}');
    expect(checkpoints.saved.get(shardOfOcc(occ))?.retry).toBeUndefined();

    const r2 = await runDecisionArchiveSweep(deps());
    expect(r2.outcomes).toEqual({ stopped: 1 });
    expect(emitted[1]!.ArchiveMismatches).toBe(1);
  });

  it('names the differing archive copy of a damaged occurrence only by reference', async () => {
    const occ = await uncopied(10 * MIN);
    const damaged = { ...occ, instance: 'CANARY-not-a-ulid' };
    const key = decisionObjectKey(damaged);
    w.store.decisionObjects.set(key, '{"tampered":true}');
    const out = await archiveDecision(
      { store: w.store, metrics: {}, now: w.now },
      { ...w.decisionOf(occ)!, instance: damaged.instance },
      rec.log,
    );
    expect(out).toBe('mismatch');
    const line = rec.lines.find((l) => l.msg.includes('differs from the decision'));
    expect(line?.fields).toMatchObject({ key: keyRef(key) });
    expect(JSON.stringify(rec.lines)).not.toContain('CANARY');
  });

  it('counts a key that is not a decision as corruption and skips it, naming it only by reference', async () => {
    const key = observationKeys.todo('cmdb-CANARY-src', 'CANARY-obs-7Qd', 'y');
    index.extra.push({ shard: 'D00', key, receivedAt: '2026-10-17T11:00:00.000Z' });
    const r = await runDecisionArchiveSweep(deps({ shards: ['D00'] }));
    expect(r.outcomes).toEqual({ malformed: 1 });
    expect(emitted[0]!.Corruption).toBe(1);
    const line = rec.lines.find((l) => l.msg.includes('is not a decision'));
    expect(line?.fields).toMatchObject({ key: keyRef(key) });
    // The key holds source and observation ids: neither part reaches the log.
    expect(JSON.stringify(rec.lines)).not.toContain('CANARY');
  });

  it("names a decision's parts in its log lines only when each has ingest's form", async () => {
    const key = processingKeys.decision({
      sourceId: 'cmdb',
      observationId: 'obs-1',
      instance: 'CANARY-not-a-ulid',
    });
    index.extra.push({ shard: 'D00', key, receivedAt: '2026-10-17T11:00:00.000Z' });
    await runDecisionArchiveSweep(deps({ shards: ['D00'] }));
    expect(rec.lines.length).toBeGreaterThan(0);
    expect(rec.lines.some((l) => l.fields.key === keyRef(key))).toBe(true);
    expect(JSON.stringify(rec.lines)).not.toContain('CANARY');
  });

  it('stops for an operator on an invalid decision, or one filed under the wrong shard', async () => {
    const invalid = await uncopied(10 * MIN);
    (item(invalid).decision as Record<string, unknown>).surprise = true;
    const misfiled = await uncopied(10 * MIN);
    const wrong = DECISION_ARCHIVE_SHARDS.find((s) => s !== shardOfOcc(misfiled))!;
    item(misfiled).archivePending = wrong;

    const r = await runDecisionArchiveSweep(deps());
    expect(r.outcomes).toEqual({ stopped: 2 });
    expect(emitted[0]).toMatchObject({ ValidationFailures: 1, Corruption: 1 });
    expect(copyOf(invalid)).toBeUndefined();
    expect(copyOf(misfiled)).toBeUndefined();
    expect(checkpoints.saved.get(shardOfOcc(invalid))?.retry).toBeUndefined();
  });

  it('counts an S3 failure and retries it first on the next run', async () => {
    const occ = await uncopied(10 * MIN);
    refuseCopies = true;
    const r1 = await runDecisionArchiveSweep(deps());
    expect(r1.outcomes).toEqual({ retry: 1 });
    expect(emitted[0]!.Failures).toBe(1);
    expect(r1.completed).toBe(true); // item failures have their own alarm
    expect(checkpoints.saved.get(shardOfOcc(occ))?.retry).toEqual([processingKeys.decision(occ)]);

    refuseCopies = false;
    const r2 = await runDecisionArchiveSweep(deps());
    expect(r2.outcomes).toEqual({ done: 1 });
    expect(copyOf(occ)).toBe(canonicalJson(w.decisionOf(occ)));
    expect(checkpoints.saved.get(shardOfOcc(occ))?.retry).toBeUndefined();
  });

  it('races the stream safely: both finish, with one copy and one housekeeping update', async () => {
    const occ = await uncopied(10 * MIN);
    // The stream's retry archives the same decision just as the sweep is about to.
    const put = w.store.putDecisionObject;
    let raced = false;
    w.store.putDecisionObject = async (key, body) => {
      if (!raced) {
        raced = true;
        w.store.putDecisionObject = put;
        expect(await processTodo(decideDeps(), occ)).toBe('done');
      }
      return put(key, body);
    };
    const archivedAt = () => item(occ).archivedAt;
    const r = await runDecisionArchiveSweep(deps());
    expect(raced).toBe(true);
    expect(r.outcomes).toEqual({ done: 1 });
    expect(copyOf(occ)).toBe(canonicalJson(w.decisionOf(occ)));
    expect(archivedAt()).toBeDefined();
    expect(emitted[0]!.ArchiveMismatches).toBeUndefined();
  });

  it('stops at the hard stop with time left to save its checkpoints and report', async () => {
    const occ = await uncopied(10 * MIN);
    // The copy takes past the hard stop; the housekeeping update after it is refused, as
    // hard-stop.ts refuses every request then.
    const put = w.store.putDecisionObject;
    w.store.putDecisionObject = async (key, body) => {
      w.clock += 3.5 * MIN;
      return put(key, body);
    };
    const mark = w.store.markDecisionArchived.bind(w.store);
    w.store.markDecisionArchived = async (...a) => {
      if (w.clock >= hardStop.at) throw new SweepDeadline('request not sent');
      return mark(...a);
    };
    const r1 = await runDecisionArchiveSweep(deps());
    expect(hardStop.at).toBeLessThanOrEqual(w.clock);
    expect(r1.outcomes).toEqual({ retry: 1 });
    expect(r1.completed).toBe(true);
    expect(emitted[0]).toMatchObject({ Failures: 1, DecisionArchiveSweepRuns: 1 });
    expect(checkpoints.saved.get(shardOfOcc(occ))?.retry).toEqual([processingKeys.decision(occ)]);
    expect(item(occ).archivePending).toBeDefined();

    // The next run finds the copy it wrote, compares it, and marks the decision.
    w.store.putDecisionObject = put;
    const r2 = await runDecisionArchiveSweep(deps());
    expect(r2.outcomes).toEqual({ done: 1 });
    expect(item(occ).archivedAt).toBeDefined();
  });

  it('the late stream record of a decision the sweep copied changes nothing', async () => {
    const occ = await uncopied(10 * MIN);
    await runDecisionArchiveSweep(deps());
    const archivedAt = item(occ).archivedAt;
    const stream = recordingLog();
    const handler = createHandler({
      store: w.store,
      log: stream.log,
      metrics: () => undefined,
      now: w.now,
      observationHotDays: 400,
    });
    const key = observationKeys.todo(occ.sourceId, occ.observationId, occ.instance);
    const r = await handler({
      Records: [
        {
          eventName: 'INSERT',
          dynamodb: { Keys: { pk: { S: key.pk }, sk: { S: key.sk } }, SequenceNumber: '1' },
        } as DynamoDBRecord,
      ],
    });
    expect(r.batchItemFailures).toEqual([]);
    expect(item(occ).archivedAt).toBe(archivedAt);
  });
});

describe('the oldest unarchived decision, measured from its commit', () => {
  /** Index entries with chosen arrivals, and decision items the age read finds for them. */
  const items = new Map<string, DecisionArchiveItem>();
  const ageStore = {
    async getDecisionForArchive(o: OccurrenceId) {
      ageReads++;
      return items.get(occKey(o));
    },
  };
  let ageReads = 0;
  beforeEach(() => {
    items.clear();
    ageReads = 0;
  });
  const at = (minutesAgo: number) => new Date(w.clock - minutesAgo * MIN).toISOString();
  function entry(
    n: number,
    arrivedMinutesAgo: number,
    state?: { decidedMinutesAgo: number } | 'archived',
  ) {
    const occ = { sourceId: 'cmdb', observationId: `age-${n}`, instance: '01JX' };
    index.extra.push({
      shard: 'D00',
      key: processingKeys.decision(occ),
      receivedAt: at(arrivedMinutesAgo),
    });
    if (state === 'archived') items.set(occKey(occ), { decision: {}, archivedAt: at(0) });
    else if (state)
      items.set(occKey(occ), {
        decision: { decidedAt: at(state.decidedMinutesAgo) },
        archivePending: 'D00',
      });
  }
  const run = (budget: Partial<DecisionArchiveBudget> = {}) =>
    runDecisionArchiveSweep(deps({ ageStore, shards: ['D00'], budget }));

  it('reports a long-ago arrival decided a minute ago as a minute, and still finds a stale one behind it', async () => {
    entry(1, 60, { decidedMinutesAgo: 1 }); // in flight during a backlog
    entry(2, 50, { decidedMinutesAgo: 50 }); // really stuck
    const r = await run();
    expect(r.oldestUnarchivedDecisionAgeSeconds).toBe(50 * 60);
    expect(r.completed).toBe(true);
  });

  it('stops reading a shard once no later entry can be older', async () => {
    entry(1, 60, { decidedMinutesAgo: 30 });
    entry(2, 20, { decidedMinutesAgo: 20 });
    entry(3, 10, { decidedMinutesAgo: 10 });
    const r = await run();
    expect(r.oldestUnarchivedDecisionAgeSeconds).toBe(30 * 60);
    expect(ageReads).toBe(1);
  });

  it('skips archived and absent entries', async () => {
    entry(1, 60, 'archived');
    entry(2, 55); // absent
    entry(3, 40, { decidedMinutesAgo: 39 });
    expect((await run()).oldestUnarchivedDecisionAgeSeconds).toBe(39 * 60);
  });

  it('is 0 when nothing waits', async () => {
    expect((await run()).oldestUnarchivedDecisionAgeSeconds).toBe(0);
  });

  it('treats a search cut short by its cap as a failed read, never a smaller age', async () => {
    for (let i = 0; i < 100; i++) entry(i, 120 - i * 0.1, 'archived'); // archived, still indexed
    entry(100, 100, { decidedMinutesAgo: 100 }); // overdue, at entry 101
    const r = await run();
    expect(r.oldestUnarchivedDecisionAgeSeconds).toBeUndefined();
    expect(r.completed).toBe(false);
    expect(emitted[0]!.Failures).toBe(1);
    expect(emitted[0]!.DecisionArchiveSweepRuns).toBeUndefined();
    expect(emitted[0]!.OldestUnarchivedDecisionAgeSeconds).toBeUndefined();
    // With room for it, the overdue one is found.
    emitted = [];
    expect((await run({ ageReadMax: 101 })).oldestUnarchivedDecisionAgeSeconds).toBe(100 * 60);
  });

  it('treats a last read that ends past its four minutes as a failed read', async () => {
    // The last shard's query starts in time and returns nothing, but late.
    const slowIndex = {
      listPending: async (...a: Parameters<FakeDecisionIndex['listPending']>) => {
        const page = await index.listPending(...a);
        if (a[1] === '\uffff') w.clock += DEFAULT_DECISION_ARCHIVE_BUDGET.ageStopMs;
        return page;
      },
      resumeAfter: index.resumeAfter.bind(index),
    };
    const r1 = await runDecisionArchiveSweep(deps({ index: slowIndex, ageStore, shards: ['D00'] }));
    expect(r1.oldestUnarchivedDecisionAgeSeconds).toBeUndefined();
    expect(r1.completed).toBe(false);
    expect(emitted[0]).toMatchObject({ Failures: 1 });

    // The last decision read starts in time and ends late.
    emitted = [];
    entry(1, 60, { decidedMinutesAgo: 30 });
    const lateStore = {
      async getDecisionForArchive(o: OccurrenceId) {
        const item = await ageStore.getDecisionForArchive(o);
        w.clock += DEFAULT_DECISION_ARCHIVE_BUDGET.ageStopMs;
        return item;
      },
    };
    const r2 = await runDecisionArchiveSweep(deps({ ageStore: lateStore, shards: ['D00'] }));
    expect(r2.oldestUnarchivedDecisionAgeSeconds).toBeUndefined();
    expect(r2.completed).toBe(false);
    expect(emitted[0]!.DecisionArchiveSweepRuns).toBeUndefined();
  });

  it('withholds the heartbeat when the read fails', async () => {
    entry(1, 60, { decidedMinutesAgo: 30 });
    const failing = {
      getDecisionForArchive: async (): Promise<DecisionArchiveItem | undefined> => {
        throw new Error('throttled');
      },
    };
    const r = await runDecisionArchiveSweep(deps({ ageStore: failing, shards: ['D00'] }));
    expect(r.completed).toBe(false);
    expect(emitted[0]).toMatchObject({ Failures: 1 });
    expect(emitted[0]!.DecisionArchiveSweepRuns).toBeUndefined();
  });
});

describe('decision keys', () => {
  it('decodes exactly the keys processingKeys.decision makes', () => {
    const occ = { sourceId: 'src#1', observationId: 'obs%2', instance: '01JINST' };
    const k = processingKeys.decision(occ);
    expect(decisionOccurrenceOfKey(k.pk, k.sk)).toEqual(occ);
    expect(decisionOccurrenceOfKey('TODO#a#b', 'c')).toBeUndefined();
    expect(decisionOccurrenceOfKey('DECAUTO#a', 'c')).toBeUndefined();
    expect(decisionOccurrenceOfKey('DECAUTO#a#b#c', 'c')).toBeUndefined();
    expect(decisionOccurrenceOfKey('DECAUTO#a#b', undefined)).toBeUndefined();
  });
});
