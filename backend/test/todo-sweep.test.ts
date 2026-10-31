import { readFileSync } from 'node:fs';
import {
  parseConfigText,
  validateObservation,
  type CompiledSchema,
  type InventorySchemaInput,
  type NormalizedObservation,
} from '@muster/shared';
import type { DynamoDBRecord } from 'aws-lambda';
import { beforeEach, describe, expect, it } from 'vitest';
import { todoShard } from '../src/archive/shard.js';
import { observationKeys } from '../src/keys.js';
import type { Logger } from '../src/logging.js';
import { createHandler } from '../src/processing/handler.js';
import { SweepDeadline, type HardStop } from '../src/processing/hard-stop.js';
import { reviewKey, type OccurrenceId } from '../src/processing/keys.js';
import type { Decision } from '../src/processing/model.js';
import type { ProcessingMetrics } from '../src/processing/metrics.js';
import type { ProcessingStore } from '../src/processing/ports.js';
import {
  DEFAULT_TODO_SWEEP_BUDGET,
  runTodoSweep,
  type TodoIndex,
  type TodoSweepBudget,
  type TodoSweepDeps,
} from '../src/processing/todo-sweep.js';
import type { PendingEntry, SourceRecord } from '../src/store/types.js';
import { FakeCheckpoints } from './archive-fakes.js';
import { FakeProcessingStore } from './processing-fakes.js';

const SCHEMA = parseConfigText(
  readFileSync(new URL('../../config/example-schema.yaml', import.meta.url), 'utf8'),
) as InventorySchemaInput;
const REGISTRY = '01J00000000000000000000000';
const MIN = 60_000;

const source = (sourceId: string): SourceRecord => ({
  sourceId,
  displayName: sourceId,
  enabled: true,
  defaultObservationMode: 'snapshot',
  allowedAssetTypes: [],
  allowedFields: [],
  authoritativeFields: [],
  defaultPriority: 100,
  registryVersion: REGISTRY,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const occKey = (o: OccurrenceId) => `${o.sourceId}|${o.observationId}|${o.instance}`;

/**
 * The `T` shards of `byArchivePending`, read from the fake store's to-dos as they stand, so a
 * decided to-do leaves the index at once. `shardOf` defaults to the real shard hash.
 */
class FakeTodoIndex implements TodoIndex {
  /** Extra entries, such as a key that is not a to-do's. */
  extra: (PendingEntry & { shard: string })[] = [];
  failQueryOf?: string;
  failOldest = false;
  constructor(
    private readonly store: FakeProcessingStore,
    private readonly shardOf: (o: OccurrenceId) => string = (o) =>
      todoShard(o.sourceId, o.observationId, o.instance),
  ) {}

  private entries(shard: string): PendingEntry[] {
    const out: PendingEntry[] = [...this.extra.filter((e) => e.shard === shard)];
    for (const [k, receivedAt] of this.store.todos) {
      const [sourceId, observationId, instance] = k.split('|') as [string, string, string];
      if (this.shardOf({ sourceId, observationId, instance }) !== shard) continue;
      out.push({ key: observationKeys.todo(sourceId, observationId, instance), receivedAt });
    }
    const order = (e: PendingEntry) => `${e.receivedAt}\u0000${e.key.pk}\u0000${e.key.sk}`;
    return out.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
  }

  async listPending(shard: string, cutoff: string, limit: number, start?: Record<string, unknown>) {
    if (shard === this.failQueryOf) throw new Error('index query refused');
    let all = this.entries(shard).filter((e) => e.receivedAt < cutoff);
    if (start) {
      const after = `${String(start.receivedAt)}\u0000${String(start.pk)}\u0000${String(start.sk)}`;
      all = all.filter((e) => `${e.receivedAt}\u0000${e.key.pk}\u0000${e.key.sk}` > after);
    }
    const entries = all.slice(0, limit);
    const last = entries.at(-1);
    return {
      entries,
      ...(all.length > limit && last ? { next: this.resumeAfter(shard, last) } : {}),
    };
  }

  resumeAfter(shard: string, e: PendingEntry) {
    return { archivePending: shard, receivedAt: e.receivedAt, pk: e.key.pk, sk: e.key.sk };
  }

  async oldestPending(shard: string) {
    if (this.failOldest) throw new Error('oldest read refused');
    return this.entries(shard)[0]?.receivedAt;
  }
}

/** A logger that keeps what it is given. */
function recordingLog() {
  const lines: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
  const make = (bound: Record<string, unknown>): Logger => ({
    child: (f) => make({ ...bound, ...f }),
    debug: (msg, f) => void lines.push({ level: 'debug', msg, fields: { ...bound, ...f } }),
    info: (msg, f) => void lines.push({ level: 'info', msg, fields: { ...bound, ...f } }),
    warn: (msg, f) => void lines.push({ level: 'warn', msg, fields: { ...bound, ...f } }),
    error: (msg, f) => void lines.push({ level: 'error', msg, fields: { ...bound, ...f } }),
  });
  return { log: make({}), lines };
}

let store: FakeProcessingStore;
let compiled: CompiledSchema;
let index: FakeTodoIndex;
let checkpoints: FakeCheckpoints;
let clock: number;
let emitted: ProcessingMetrics[];
let hardStop: HardStop;
let seq: number;
let rec: ReturnType<typeof recordingLog>;

/** All to-dos in one shard, so per-shard budgets are easy to reason about. */
const ONE_SHARD = ['T00'];

beforeEach(() => {
  store = new FakeProcessingStore();
  compiled = store.addSchema(1, SCHEMA);
  store.pointers = { schemaRevision: '1', registryVersion: REGISTRY };
  for (const s of ['cmdb', 'hv']) store.registrations.set(s, source(s));
  index = new FakeTodoIndex(store);
  checkpoints = new FakeCheckpoints();
  clock = Date.parse('2026-10-17T12:00:00.000Z');
  emitted = [];
  hardStop = { at: Number.POSITIVE_INFINITY };
  seq = 0;
  rec = recordingLog();
});

/** Ingest one report for its own new asset, received `ageMs` before the clock. */
function ingest(ageMs: number, sourceId = 'cmdb', vm = `vm-${++seq}`): OccurrenceId {
  const receivedAt = new Date(clock - ageMs).toISOString();
  const v = validateObservation(
    compiled,
    source(sourceId),
    {
      sourceId,
      observationId: `obs-${seq}-${sourceId}`,
      observedAt: receivedAt,
      assetType: 'virtual-system',
      identifiers: { 'vm-id': vm },
      attributes: { deviceName: `web-${seq}`, hypervisor: 'hv-a', cpuCount: 2 },
    },
    { receivedAt, schemaRevision: '1' },
  );
  if (!v.ok) throw new Error(JSON.stringify(v.problems));
  return store.ingest(
    v.observation as NormalizedObservation,
    `01JINST${String(seq).padStart(19, '0')}`,
  );
}

function deps(
  over: Omit<Partial<TodoSweepDeps>, 'budget'> & { budget?: Partial<TodoSweepBudget> } = {},
) {
  const { budget, ...rest } = over;
  return {
    index,
    checkpoints,
    store,
    hardStop,
    metrics: (m: ProcessingMetrics) => void emitted.push(m),
    log: rec.log,
    now: () => new Date(clock),
    observationHotDays: 400,
    sleep: async () => undefined,
    ...rest,
    budget: { ...DEFAULT_TODO_SWEEP_BUDGET, ...budget },
  } satisfies TodoSweepDeps;
}

const decisionOf = (o: OccurrenceId) =>
  store.decisions.get(occKey(o))?.decision as Decision | undefined;

/** Make the store's evidence read for one occurrence fail `times` times. */
function failReads(o: OccurrenceId, times: number) {
  const real = store.getObservationItem.bind(store);
  let left = times;
  store.getObservationItem = async (x: OccurrenceId) => {
    if (x.observationId === o.observationId && left > 0) {
      left--;
      throw new Error('throttled');
    }
    return real(x);
  };
}

describe('the to-do sweep (ADR-0017 section 12)', () => {
  it('decides a to-do the stream never delivered; the late stream record then changes nothing', async () => {
    const occ = ingest(20 * MIN);
    const report = await runTodoSweep(deps());
    expect(report.outcomes).toEqual({ done: 1 });
    expect(decisionOf(occ)).toMatchObject({ kind: 'assigned', created: true });
    expect(store.todos.size).toBe(0);
    expect(store.current.size).toBe(1);
    expect(emitted).toEqual([{ ResolvedNew: 1, OldestTodoAgeSeconds: 0, TodoSweepRuns: 1 }]);
    expect(rec.lines).toContainEqual(
      expect.objectContaining({
        msg: 'to-do handled',
        fields: expect.objectContaining({ trigger: 'sweep', ...occ, outcome: 'done' }),
      }),
    );

    // The stream delivers the old record after all: it continues from the decision.
    const decidedAt = decisionOf(occ)!.decidedAt;
    const stream = recordingLog();
    const handler = createHandler({
      store,
      metrics: () => undefined,
      observationHotDays: 400,
      now: () => new Date(clock),
      log: stream.log,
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
    expect(decisionOf(occ)!.decidedAt).toBe(decidedAt);
    expect(store.todos.size).toBe(0);
    expect(store.commits).toBe(1);
    expect(stream.lines).toContainEqual(
      expect.objectContaining({
        msg: 'to-do handled',
        fields: expect.objectContaining({ trigger: 'stream', ...occ, outcome: 'done' }),
      }),
    );
  });

  it("leaves to-dos newer than the run's cutoff to the stream, even in a shard whose turn starts later", async () => {
    const shardOf = (o: OccurrenceId) => (o.observationId.startsWith('obs-1-') ? 'T00' : 'T01');
    index = new FakeTodoIndex(store, shardOf);
    const old = ingest(20 * MIN); // T00
    const young = ingest(14 * MIN); // T01: 14 minutes old when the run starts
    // T00's work takes three minutes, so T01's turn starts when `young` is 17 minutes old.
    store.beforeCommit = () => {
      clock += 3 * MIN;
    };
    await runTodoSweep(deps({ shards: ['T00', 'T01'], budget: { shardsInParallel: 1 } }));
    expect(decisionOf(old)).toBeDefined();
    expect(decisionOf(young)).toBeUndefined();
    expect(store.todos.has(occKey(young))).toBe(true);
  });

  it('retries a failure with no decision first on the next run, even part-way through a long pass', async () => {
    index = new FakeTodoIndex(store, () => 'T00');
    const first = ingest(40 * MIN);
    const others = [ingest(39 * MIN), ingest(38 * MIN), ingest(37 * MIN)];
    failReads(first, 1);
    const budget = { maxItems: 2, pageSize: 2 };
    const r1 = await runTodoSweep(deps({ shards: ONE_SHARD, budget }));
    expect(r1.outcomes).toEqual({ retry: 1, done: 1 });
    expect((await checkpoints.getCheckpoint('T00'))!.retry).toEqual([
      observationKeys.todo(first.sourceId, first.observationId, first.instance),
    ]);
    expect(emitted[0]).toMatchObject({ Failures: 1, TodoSweepRuns: 1 });

    // The pass is not finished, but the failure is tried first, by key.
    const r2 = await runTodoSweep(deps({ shards: ONE_SHARD, budget }));
    expect(r2.outcomes).toEqual({ done: 2 });
    expect(decisionOf(first)).toBeDefined();
    expect(decisionOf(others[1]!)).toBeDefined();
    expect(decisionOf(others[2]!)).toBeUndefined();
    expect((await checkpoints.getCheckpoint('T00'))!.retry).toBeUndefined();
  });

  it('never works on an entry twice in one run, and keeps it listed while it keeps failing', async () => {
    index = new FakeTodoIndex(store, () => 'T00');
    const stuck = ingest(30 * MIN);
    failReads(stuck, 2);
    await runTodoSweep(deps({ shards: ONE_SHARD })); // fails; the pass completes
    const tries: string[] = [];
    const real = store.snapshot.bind(store);
    store.snapshot = async (o: OccurrenceId) => {
      tries.push(o.observationId);
      return real(o);
    };
    // Next run: tried first from the retry list (fails again), then met in the new pass: skipped.
    const r2 = await runTodoSweep(deps({ shards: ONE_SHARD }));
    expect(r2.attempted).toBe(1);
    expect(tries).toEqual([stuck.observationId]);
    expect((await checkpoints.getCheckpoint('T00'))!.retry).toHaveLength(1);
    // Third run: it succeeds.
    await runTodoSweep(deps({ shards: ONE_SHARD }));
    expect(decisionOf(stuck)).toBeDefined();
  });

  it('a slow retry that keeps failing cannot stop the shard reaching new to-dos, run after run', async () => {
    index = new FakeTodoIndex(store, () => 'T00');
    const stuck = ingest(40 * MIN);
    // Every attempt at it fails, and takes three minutes: longer than a shard's two-minute slice
    // (an eight-minute budget over four shards, one at a time).
    const real = store.getObservationItem.bind(store);
    store.getObservationItem = async (x: OccurrenceId) => {
      if (x.observationId === stuck.observationId) {
        clock += 3 * MIN;
        throw new Error('throttled, slowly');
      }
      return real(x);
    };
    const budget = { timeBudgetMs: 8 * MIN, shardsInParallel: 1, perShardInFlight: 1 };
    const shards = ['T00', 'T01', 'T02', 'T03'];
    await runTodoSweep(deps({ shards, budget }));
    expect((await checkpoints.getCheckpoint('T00'))!.retry).toHaveLength(1);
    for (let run = 0; run < 3; run++) {
      clock += 15 * MIN;
      const fresh = ingest(16 * MIN);
      const r = await runTodoSweep(deps({ shards, budget }));
      expect(r.outcomes, `run ${run}`).toMatchObject({ retry: 1, done: 1 });
      expect(decisionOf(fresh), `run ${run}`).toBeDefined();
    }
  });

  it('keeps at most the configured number of keys on a retry list', async () => {
    index = new FakeTodoIndex(store, () => 'T00');
    const failing = [ingest(30 * MIN), ingest(29 * MIN), ingest(28 * MIN)];
    for (const o of failing) failReads(o, 1);
    await runTodoSweep(deps({ shards: ONE_SHARD, budget: { retryListMax: 2 } }));
    expect((await checkpoints.getCheckpoint('T00'))!.retry).toHaveLength(2);
  });

  it('counts a failure after the decision, does not retry it, and leaves no to-do', async () => {
    index = new FakeTodoIndex(store, () => 'T00');
    const occ = ingest(20 * MIN);
    store.pointers = undefined; // projection cannot merge
    const r = await runTodoSweep(deps({ shards: ONE_SHARD }));
    expect(r.outcomes).toEqual({ unfinished: 1 });
    expect(decisionOf(occ)).toBeDefined();
    expect(store.todos.size).toBe(0);
    expect((await checkpoints.getCheckpoint('T00'))!.retry).toBeUndefined();
    expect(emitted[0]).toMatchObject({ Failures: 1, TodoSweepRuns: 1 });
  });

  it('retries a commit whose response was lost, and the retry finishes it from the decision', async () => {
    index = new FakeTodoIndex(store, () => 'T00');
    const occ = ingest(20 * MIN);
    store.loseNextResponse = true;
    const r1 = await runTodoSweep(deps({ shards: ONE_SHARD }));
    expect(r1.outcomes).toEqual({ retry: 1 });
    expect(store.todos.size).toBe(0); // it did commit
    expect((await checkpoints.getCheckpoint('T00'))!.retry).toHaveLength(1);
    const r2 = await runTodoSweep(deps({ shards: ONE_SHARD }));
    expect(r2.outcomes).toEqual({ done: 1 });
    expect(store.commits).toBe(1);
    expect(store.current.size).toBe(1);
    expect(decisionOf(occ)).toBeDefined();
  });

  it('counts a to-do stopped for an operator on every pass, and it never blocks the shard', async () => {
    index = new FakeTodoIndex(store, () => 'T00');
    const orphan = ingest(30 * MIN);
    const receivedAt = String(store.observations.get(`cmdb|${orphan.observationId}`)!.receivedAt);
    const review = reviewKey({ ...orphan, receivedAt });
    store.reviews.set(`${review.pk}|${review.sk}`, { status: 'open' });
    const good = ingest(29 * MIN);
    const r1 = await runTodoSweep(deps({ shards: ONE_SHARD }));
    expect(r1.outcomes).toEqual({ stopped: 1, done: 1 });
    expect(decisionOf(good)).toBeDefined();
    const r2 = await runTodoSweep(deps({ shards: ONE_SHARD }));
    expect(r2.outcomes).toEqual({ stopped: 1 });
    expect(emitted.map((m) => m.Corruption)).toEqual([1, 1]);
    expect((await checkpoints.getCheckpoint('T00'))!.retry).toBeUndefined();
    expect(store.commits).toBe(1);
  });

  it('counts an entry in a to-do shard whose key is not a to-do as corruption, and skips it', async () => {
    index.extra.push({
      shard: 'T00',
      key: { pk: 'TODO#only-one-part', sk: 'x' },
      receivedAt: new Date(clock - 30 * MIN).toISOString(),
    });
    const r = await runTodoSweep(deps({ shards: ONE_SHARD }));
    expect(r.outcomes).toEqual({ malformed: 1 });
    expect(emitted[0]).toMatchObject({ Corruption: 1, TodoSweepRuns: 1 });
  });

  it('counts a failed index query once in Failures and withholds the heartbeat', async () => {
    index.failQueryOf = 'T03';
    const r = await runTodoSweep(deps());
    expect(r.walkFailures).toBe(1);
    expect(r.completed).toBe(false);
    expect(emitted).toEqual([{ Failures: 1, OldestTodoAgeSeconds: 0 }]);
  });

  it('counts a failed checkpoint write once in Failures and withholds the heartbeat', async () => {
    checkpoints.putCheckpoint = async (shard: string) => {
      if (shard === 'T05') throw new Error('checkpoint write refused');
    };
    const r = await runTodoSweep(deps());
    expect(r.walkFailures).toBe(1);
    expect(emitted).toEqual([{ Failures: 1, OldestTodoAgeSeconds: 0 }]);
  });

  it('counts a failed rotation or oldest-to-do read, and withholds the heartbeat', async () => {
    checkpoints.getStartShard = async () => {
      throw new Error('rotation read refused');
    };
    index.failOldest = true;
    const r = await runTodoSweep(deps());
    expect(r.completed).toBe(false);
    expect(r.oldestTodoAgeSeconds).toBeUndefined();
    expect(emitted).toEqual([{ Failures: 2 }]);
  });

  it('emits the heartbeat and a zero age when nothing is pending, and covers every shard', async () => {
    const r = await runTodoSweep(deps());
    expect(r.completed).toBe(true);
    expect(r.shards).toHaveLength(16);
    expect(r.shardsCompleted).toBe(16);
    expect(emitted).toEqual([{ OldestTodoAgeSeconds: 0, TodoSweepRuns: 1 }]);
    const saved = await checkpoints.getCheckpoint('T15');
    expect(saved?.lastRunAt).toBe(new Date(clock).toISOString());
  });

  it("measures the oldest to-do's age, counting ones newer than the cutoff and stuck ones", async () => {
    ingest(2 * MIN);
    await runTodoSweep(deps());
    expect(emitted[0]).toEqual({ OldestTodoAgeSeconds: 120, TodoSweepRuns: 1 });
    emitted = [];
    const orphan = ingest(3 * 60 * MIN);
    const receivedAt = String(store.observations.get(`cmdb|${orphan.observationId}`)!.receivedAt);
    const review = reviewKey({ ...orphan, receivedAt });
    store.reviews.set(`${review.pk}|${review.sk}`, { status: 'open' });
    await runTodoSweep(deps());
    expect(emitted[0]).toMatchObject({ OldestTodoAgeSeconds: 3 * 60 * 60 });
  });

  it('stops starting work at its time budget, and the next run resumes after the last entry tried', async () => {
    index = new FakeTodoIndex(store, () => 'T00');
    const all = [ingest(40 * MIN), ingest(39 * MIN), ingest(38 * MIN)];
    // Each decision takes four minutes; the budget to start work is seven.
    store.beforeCommit = () => {
      clock += 4 * MIN;
    };
    const budget = { perShardInFlight: 1 };
    const r1 = await runTodoSweep(deps({ shards: ONE_SHARD, budget }));
    expect(r1.attempted).toBe(2);
    expect(r1.shardsCompleted).toBe(0);
    expect(decisionOf(all[2]!)).toBeUndefined();
    const r2 = await runTodoSweep(deps({ shards: ONE_SHARD, budget }));
    expect(r2.attempted).toBe(1);
    expect(decisionOf(all[2]!)).toBeDefined();
  });

  it('a projection that reaches the hard stop stops there, and the run still checkpoints and reports', async () => {
    index = new FakeTodoIndex(store, () => 'T00');
    const occ = ingest(20 * MIN);
    // The decision itself takes until just past the hard stop; projection must not start.
    store.beforeCommit = () => {
      clock += 10 * MIN + 1;
    };
    const r = await runTodoSweep(deps({ shards: ONE_SHARD }));
    expect(r.outcomes).toEqual({ unfinished: 1 });
    expect(decisionOf(occ)).toBeDefined();
    expect(store.current.size).toBe(0);
    expect((await checkpoints.getCheckpoint('T00'))!.lastRunAt).toBe(new Date(clock).toISOString());
    expect(emitted[0]).toMatchObject({ Failures: 1, TodoSweepRuns: 1 });
  });

  it('slow final fold writes cut by the hard stop leave the run able to report, and the asset folds correctly later', async () => {
    index = new FakeTodoIndex(store, () => 'T00');
    const occ = ingest(20 * MIN);
    // The work's clients refuse every request after the hard stop, as hard-stop.ts makes them.
    const guarded = new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (clock >= hardStop.at) throw new SweepDeadline('request not sent');
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as ProcessingStore;
    // The source view's write is slow: it ends past the hard stop, before advanceFolded.
    const writeView = store.writeView.bind(store);
    store.writeView = async (...args: Parameters<typeof writeView>) => {
      const r = await writeView(...args);
      clock += 10 * MIN + 1;
      return r;
    };
    const r = await runTodoSweep(deps({ shards: ONE_SHARD, store: guarded }));
    expect(r.outcomes).toEqual({ unfinished: 1 });
    expect(emitted[0]).toMatchObject({ Failures: 1, TodoSweepRuns: 1 });
    expect((await checkpoints.getCheckpoint('T00'))!.lastRunAt).toBe(new Date(clock).toISOString());
    const assetId = (decisionOf(occ) as { assetId: string }).assetId;
    expect(store.heads.get(assetId)!.foldedGen).toBe(0); // the view is written, the fold is not

    // A later attempt (a stream redelivery here; the projection sweep in time) finishes it.
    store.writeView = writeView;
    const handler = createHandler({
      store,
      metrics: () => undefined,
      observationHotDays: 400,
      now: () => new Date(clock),
    });
    const key = observationKeys.todo(occ.sourceId, occ.observationId, occ.instance);
    await handler({
      Records: [
        {
          eventName: 'INSERT',
          dynamodb: { Keys: { pk: { S: key.pk }, sk: { S: key.sk } }, SequenceNumber: '1' },
        } as DynamoDBRecord,
      ],
    });
    const head = store.heads.get(assetId)!;
    expect(head.foldedGen).toBe(head.assignGen);
    expect(store.current.get(assetId)).toMatchObject({ assetId });
  });

  it('the stream consumer reports work left unfinished after its decision for retry, as it does retry', async () => {
    const occ = ingest(1 * MIN);
    store.pointers = undefined; // the decision commits; projection cannot merge
    const stream = recordingLog();
    const handler = createHandler({
      store,
      metrics: () => undefined,
      observationHotDays: 400,
      now: () => new Date(clock),
      log: stream.log,
    });
    const key = observationKeys.todo(occ.sourceId, occ.observationId, occ.instance);
    const r = await handler({
      Records: [
        {
          eventName: 'INSERT',
          dynamodb: { Keys: { pk: { S: key.pk }, sk: { S: key.sk } }, SequenceNumber: '7' },
        } as DynamoDBRecord,
      ],
    });
    expect(r.batchItemFailures).toEqual([{ itemIdentifier: '7' }]);
    expect(store.todos.size).toBe(0);
    expect(stream.lines).toContainEqual(
      expect.objectContaining({
        msg: 'to-do handled',
        fields: expect.objectContaining({ trigger: 'stream', ...occ, outcome: 'unfinished' }),
      }),
    );
  });

  it('sets the hard stop for its work clients at the start of each run', async () => {
    await runTodoSweep(deps());
    expect(hardStop.at).toBe(clock + DEFAULT_TODO_SWEEP_BUDGET.hardStopMs);
  });
});

describe('the default to-do sweep budget', () => {
  it('starts work for 7 minutes, stops at 10, and keeps 25 retries a shard', () => {
    expect(DEFAULT_TODO_SWEEP_BUDGET).toMatchObject({
      timeBudgetMs: 7 * MIN,
      hardStopMs: 10 * MIN,
      minAgeMs: 15 * MIN,
      retryListMax: 25,
      shardsInParallel: 4,
      perShardInFlight: 2,
    });
  });
});
