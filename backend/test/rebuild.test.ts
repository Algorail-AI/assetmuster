/**
 * The repair rebuild's acceptance test (ADR-0017 section 13): process a synthetic deployment with
 * the real pipeline, rebuild it into a fresh table, and compare the logical content of every
 * projection. Then each condition that must stop a run, and each that must only be reported.
 */
import { readFileSync } from 'node:fs';
import {
  canonicalJson,
  normalize,
  parseConfigText,
  validateObservation,
  type CompiledSchema,
  type InventorySchemaInput,
  type NormalizedObservation,
} from '@muster/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { evidenceKeys, keyRef } from '../src/keys.js';
import { occurrenceArchiveBody } from '../src/occurrence.js';
import { processTodo, type DecideDeps } from '../src/processing/decide.js';
import { decisionObjectKey, processingKeys, reviewKey } from '../src/processing/keys.js';
import type { Decision } from '../src/processing/model.js';
import { ValidationFailure } from '../src/processing/validate.js';
import { targetKeyOf } from '../src/processing/merge.js';
import { compareInventories } from '../src/rebuild/compare.js';
import {
  decisionKeyOfOccurrenceObject,
  ownerOf,
  RESERVE_MS,
  type RebuildDeps,
  type RunSummary,
} from '../src/rebuild/run.js';
import type { CallTimes } from '../src/rebuild/timing.js';
import type { SourceRecord } from '../src/store/types.js';
import { createLogger, type Logger } from '../src/logging.js';
import { silentLog } from './fakes.js';
import { FakeProcessingStore } from './processing-fakes.js';
import {
  rebuildStep,
  CLAIM,
  FakeRebuildStore,
  inventoryItems,
  tableProblems,
} from './rebuild-fakes.js';

// A small record budget, so one deliberately large asset is published as a blocked envelope.
vi.mock('../src/processing/model.js', async (original) => ({
  ...(await original<typeof import('../src/processing/model.js')>()),
  MAX_CURRENT_RECORD_BYTES: 4000,
}));

const SCHEMA = parseConfigText(
  readFileSync(new URL('../../config/example-schema.yaml', import.meta.url), 'utf8'),
) as InventorySchemaInput;
const REGISTRY = '01J00000000000000000000000';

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

let store: FakeProcessingStore;
let rb: FakeRebuildStore;
let compiled: CompiledSchema;
let deps: DecideDeps;
let ids: number;
let seq: number;
let inst: number;

beforeEach(() => {
  store = new FakeProcessingStore();
  compiled = store.addSchema(1, SCHEMA);
  store.pointers = { schemaRevision: '1', registryVersion: REGISTRY };
  for (const s of ['cmdb', 'hv', 'scan']) store.registrations.set(s, source(s));
  rb = new FakeRebuildStore(store);
  ids = 0;
  seq = 0;
  inst = 0;
  deps = {
    store,
    log: silentLog,
    metrics: {},
    now: () => new Date('2026-10-17T12:00:00.000Z'),
    observationHotDays: 400,
    newAssetId: () => `01JASSET${String(++ids).padStart(18, '0')}`,
    sleep: async () => undefined,
  };
});

function observe(sourceId: string, over: Record<string, unknown> = {}): NormalizedObservation {
  seq++;
  const v = validateObservation(
    compiled,
    source(sourceId),
    {
      sourceId,
      observationId: `obs-${seq}`,
      observedAt: `2026-10-17T10:${String(seq).padStart(2, '0')}:00Z`,
      assetType: 'virtual-system',
      identifiers: { 'vm-id': 'vm-0001' },
      attributes: { deviceName: 'web-01', hypervisor: 'hv-a', cpuCount: 2 },
      ...over,
    },
    { receivedAt: `2026-10-17T11:${String(seq).padStart(2, '0')}:00Z`, schemaRevision: '1' },
  );
  if (!v.ok) throw new Error(JSON.stringify(v.problems));
  return v.observation!;
}

/** Ingestion's writes, including the occurrence's archive object. */
function ingest(obs: NormalizedObservation) {
  const instance = `01JINST${String(++inst).padStart(19, '0')}`;
  const occ = store.ingest(obs, instance);
  const item = store.observations.get(`${obs.sourceId}|${obs.observationId}`)!;
  rb.objects.set(
    evidenceKeys.occurrence(obs.sourceId, obs.receivedAt, obs.observationId, instance),
    occurrenceArchiveBody({
      ...occ,
      receivedAt: obs.receivedAt,
      hotUntil: item.hotUntil as number,
      observation: obs,
    } as never),
  );
  return occ;
}

async function process(obs: NormalizedObservation) {
  const occ = ingest(obs);
  expect(await processTodo(deps, occ)).toBe('done');
  return occ;
}

const decisionOf = (o: { sourceId: string; observationId: string; instance: string }) =>
  store.decisions.get(`${o.sourceId}|${o.observationId}|${o.instance}`)!.decision as Decision;

/**
 * Run the rebuild to the end like scripts/rebuild.sh: start it on shard 0, then invoke every
 * shard, round after round, until the run is done or stopped. `order` picks the shards of each
 * round (all of them, in order, by default), so a test can interleave them. With `until`, it
 * returns as soon as the run reaches that phase.
 */
async function rebuild(
  callsPerInvocation = 1_000_000,
  runId = 'run-1',
  shards = 1,
  order: (round: number) => number[] = () => [...Array(shards).keys()],
  until?: string,
  log: Logger = silentLog,
): Promise<RunSummary> {
  for (let round = 0; round < 5_000; round++) {
    for (const shard of rb.runs.has(runId) ? order(round) : [0]) {
      let calls = 0;
      const d: RebuildDeps = {
        store: rb,
        log,
        now: () => new Date('2026-10-18T09:00:00.000Z'),
        remainingMs: () => (calls++ < callsPerInvocation ? RESERVE_MS + 1 : 0),
        targetTable: 'muster-dev-inventory-g2',
        shards,
      };
      const action = rb.runs.has(runId) ? 'continue' : 'start';
      // Many tests run several rebuilds into one table; each stands for a table of its own.
      if (action === 'start') rb.target.delete('REBUILD#OWNER\u0000RUN');
      let s: RunSummary;
      try {
        s = await rebuildStep(d, { action, runId, shard });
      } catch (err) {
        // A lost response or a transient failure: the script invokes again, and the run resumes.
        if ((err as Error).message !== 'simulated lost response') throw err;
        continue;
      }
      if (s.done || s.stopped || rb.runs.get(runId)?.phase === until) return s;
    }
  }
  throw new Error('rebuild did not finish');
}

/** A synthetic deployment touching every path the acceptance test names. */
async function deployment() {
  // An asset reported by two sources, merged through its vm-id; and one with weak lookups only.
  const a1 = await process(
    observe('cmdb', { identifiers: { 'vm-id': 'vm-0001', hostname: 'web-01' } }),
  );
  await process(
    observe('hv', {
      identifiers: { 'vm-id': 'vm-0001' },
      attributes: { cpuCount: 4, hypervisor: 'hv-a' },
    }),
  );
  await process(
    observe('scan', {
      identifiers: { 'vm-id': 'vm-0002', hostname: 'db-01', 'source-native-id': 'n-1' },
      attributes: { deviceName: 'db-01', hypervisor: 'hv-a' },
    }),
  );
  // A raw spelling that differs: two spellings on one claim.
  await process(
    observe('cmdb', {
      identifiers: { 'vm-id': 'VM-0002' },
      attributes: { deviceName: 'db-01', hypervisor: 'hv-a' },
    }),
  );
  // Reused keys: the same observation id twice. The second occurrence replaces the hot item, so
  // the rebuild reads the first one from its archive.
  const reused = observe('cmdb', {
    observationId: 'obs-reused',
    identifiers: { 'vm-id': 'vm-0003' },
    attributes: { deviceName: 'app-01', hypervisor: 'hv-b' },
  });
  await process(reused);
  await process(
    observe('cmdb', {
      observationId: 'obs-reused',
      identifiers: { 'vm-id': 'vm-0003' },
      attributes: { deviceName: 'app-01', hypervisor: 'hv-b', cpuCount: 8 },
    }),
  );
  // Parked: strong identifiers of two assets on one observation.
  const parked = await process(
    observe('scan', {
      identifiers: { 'vm-id': 'vm-0001', 'source-native-id': 'n-1' },
      attributes: { deviceName: 'x', hypervisor: 'hv-a' },
    }),
  );
  await process(
    observe('scan', {
      identifiers: { 'vm-id': 'vm-0003', 'source-native-id': 'n-1' },
      attributes: { deviceName: 'app-01', hypervisor: 'hv-b' },
    }),
  );
  // A deliberately large asset: published as a blocked envelope.
  const big = 'x'.repeat(250);
  await process(
    observe('cmdb', {
      identifiers: { 'vm-id': 'vm-0009' },
      attributes: {
        deviceName: 'big',
        hypervisor: 'hv-c',
        vendor: big,
        'os.release': big,
        subsystem: big,
        'network.interfaces': [big, `${big}y`, `${big}z`],
      },
    }),
  );
  // More assets, so a type listing spans several pages.
  for (let n = 10; n < 14; n++)
    await process(
      observe('hv', {
        identifiers: { 'vm-id': `vm-00${n}` },
        attributes: { deviceName: `vm-${n}`, hypervisor: 'hv-a' },
      }),
    );
  // Never decided: its to-do stays, and the rebuild leaves it alone.
  ingest(observe('cmdb', { identifiers: { 'vm-id': 'vm-0100' } }));
  // An archive-only occurrence: its hot item expired after its archive was confirmed.
  store.observations.delete(`hv|obs-${2}`);
  return { a1, parked };
}

describe('repair rebuild: acceptance', () => {
  it('rebuilds every projection of a synthetic deployment, equal to the original', async () => {
    const { a1, parked } = await deployment();
    const asset = (decisionOf(a1) as { assetId: string }).assetId;
    // A missing review, and an orphaned review older than every decision.
    const rk = reviewKey(decisionOf(parked));
    store.reviews.delete(`${rk.pk}|${rk.sk}`);
    store.reviews.set('REVIEW#2026-09|2026-09-02T00:00:00Z#R0', {
      status: 'open',
      occurrence: {
        sourceId: 'cmdb',
        observationId: 'nope',
        instance: '01JINST0000000000000000000',
      },
    });
    rb.loseNextPublish = true;

    const s = await rebuild();
    expect(s.stopped).toBeUndefined();
    expect(s.done).toBe(true);
    expect(s.counts).toMatchObject({
      decisions: 13,
      tableDecisions: 13,
      parked: 2,
      assigned: 11,
      assets: 9,
      blocked: 1,
    });
    expect(s.counts.published! + s.counts.alreadyPublished!).toBe(8);
    expect(s.counts.todos).toBe(1);
    expect(s.reports.map((r) => r.kind).sort()).toEqual(['missing-review', 'orphaned-review']);

    const cmp = compareInventories(inventoryItems(store), rb.targetItems());
    expect(cmp.differences).toEqual([]);
    expect(cmp).toMatchObject({ equal: true, olderRules: 0 });
    expect(cmp.items.new).toBeGreaterThan(40);
    expect(tableProblems(rb.targetItems(), rb.runs.get('run-1') as never, compiled)).toMatchObject({
      problems: [],
    });

    // The worker would treat every rebuilt asset as current for the active rules.
    const head = rb.target.get(`ASSET#${asset}\u0000HEAD`)!;
    expect(head.mergedState).toEqual({
      viewsVersion: 1,
      foldedGen: head.assignGen,
      targetKey: targetKeyOf('1', REGISTRY),
    });
    expect(head.rebuiltBy).toBe('run-1');
    // Every occurrence ends with exactly one of a decision or a to-do.
    for (const [key] of store.observations) {
      const [src, obs] = key.split('|');
      const hasDecision = [...store.decisions.keys()].some((k) => k.startsWith(`${src}|${obs}|`));
      const hasTodo = [...store.todos.keys()].some((k) => k.startsWith(`${src}|${obs}|`));
      expect(hasDecision !== hasTodo, key).toBe(true);
    }
  });

  it('gives the same result when every invocation runs out of time almost at once', async () => {
    await deployment();
    const s = await rebuild(4);
    expect(s.done).toBe(true);
    expect(compareInventories(inventoryItems(store), rb.targetItems()).equal).toBe(true);
  });

  it('rebuilds a deployment with no decisions, reporting an orphan older than everything', async () => {
    store.reviews.set('REVIEW#2026-09|2026-09-02T00:00:00Z#R0', {
      status: 'open',
      occurrence: { sourceId: 'cmdb', observationId: 'o', instance: 'i' },
    });
    store.reviews.set('REVIEW#2026-10|2026-10-02T00:00:00Z#R1', { status: 'closed' });
    store.reviews.set('REVIEW#2026-10|2026-10-03T00:00:00Z#R2', { status: 'open' });
    const s = await rebuild();
    expect(s.done).toBe(true);
    expect(s.reports).toEqual([
      expect.objectContaining({
        kind: 'orphaned-review',
        detail: expect.stringContaining('decision is absent'),
      }),
      expect.objectContaining({
        kind: 'orphaned-review',
        detail: expect.stringContaining('names no occurrence'),
      }),
    ]);
    // Only the item that says whose table it is.
    expect(rb.targetItems().map((i) => i.pk)).toEqual(['REBUILD#OWNER']);
  });

  it('names an orphaned review by its id only when its whole key is the one its occurrence gives it', async () => {
    const occ = {
      sourceId: 'cmdb',
      observationId: 'CANARY-obs-3Wp',
      instance: '01JINST0000000000000000000',
      receivedAt: '2026-10-02T00:00:00.000Z',
    };
    const real = reviewKey(occ);
    store.reviews.set(`${real.pk}|${real.sk}`, { status: 'open', occurrence: occ });
    // Damaged rows that end in the real review's id: another timestamp, and another month.
    const otherTime = { pk: real.pk, sk: `2026-10-05T00:00:00.000Z#${real.reviewId}` };
    const otherMonth = { pk: 'REVIEW#2026-09', sk: real.sk };
    for (const key of [otherTime, otherMonth])
      store.reviews.set(`${key.pk}|${key.sk}`, { status: 'open', occurrence: occ });
    const s = await rebuild();
    expect(s.done).toBe(true);
    // September is walked first.
    expect(s.reports.map((r) => r.detail)).toEqual([
      expect.stringContaining(`(${keyRef(otherMonth)})`),
      expect.stringContaining(`(review ${real.reviewId})`),
      expect.stringContaining(`(${keyRef(otherTime)})`),
    ]);
    expect(s.reports.filter((r) => r.detail.includes(real.reviewId))).toHaveLength(1);
    expect(JSON.stringify(s)).not.toContain('CANARY');
  });

  it('names a review by reference when its arrival time is not a real time, even if its key agrees', async () => {
    const copied = [
      // Not a time at all; and the form of one, on a day September does not have.
      { observationId: 'obs-9', receivedAt: '2026-10-invalid' },
      { observationId: 'obs-10', receivedAt: '2026-09-31T00:00:00.000Z' },
    ].map(({ observationId, receivedAt }) => {
      const occ = {
        sourceId: 'cmdb',
        observationId,
        instance: '01JKNST0000000000000000009',
        receivedAt,
      };
      const key = reviewKey(occ);
      store.reviews.set(`${key.pk}|${key.sk}`, { status: 'open', occurrence: occ });
      return key;
    });
    const s = await rebuild();
    expect(s.done).toBe(true);
    // September is walked first.
    expect(s.reports.map((r) => r.detail)).toEqual([
      expect.stringContaining(`(${keyRef({ pk: copied[1]!.pk, sk: copied[1]!.sk })})`),
      expect.stringContaining(`(${keyRef({ pk: copied[0]!.pk, sk: copied[0]!.sk })})`),
    ]);
    for (const key of copied) expect(JSON.stringify(s)).not.toContain(key.reviewId);
  });

  it('checks the month before schema revision 1 was activated, and nothing older', async () => {
    // Ingestion stamps receivedAt before it reads the schema, so a request in flight across the
    // first activation (2026-09-01) carries August.
    store.reviews.set('REVIEW#2026-08|2026-08-31T23:59:59.900Z#R0', { status: 'open' });
    store.reviews.set('REVIEW#2026-07|2026-07-31T23:59:59.900Z#R1', { status: 'open' });
    const s = await rebuild();
    expect(s.done).toBe(true);
    expect(s.reports).toEqual([
      expect.objectContaining({
        kind: 'orphaned-review',
        detail: expect.stringContaining('REVIEW#2026-08'),
      }),
    ]);

    // Across a year: a January activation reaches back to December.
    store.reviews.clear();
    rb.activatedAt.set(1, '2026-01-05T00:00:00.000Z');
    store.reviews.set('REVIEW#2025-12|2025-12-31T23:59:59.900Z#R2', { status: 'open' });
    store.reviews.set('REVIEW#2025-11|2025-11-30T23:59:59.900Z#R3', { status: 'open' });
    const y = await rebuild(1_000_000, 'run-2');
    expect(y.done).toBe(true);
    expect(y.reports.map((r) => r.detail)).toEqual([expect.stringContaining('REVIEW#2025-12')]);
  });

  it('reaches the month before the activation on a run checkpointed by the earlier walk', async () => {
    for (const month of ['2026-08', '2026-09', '2026-10'])
      store.reviews.set(`REVIEW#${month}|${month}-02T00:00:00.000Z#R0`, { status: 'open' });
    // Partway through the check, as the walk that started at the activation month left it: it
    // had finished September and was about to page October.
    await rebuild(4, 'run-1', 1, undefined, 'reviews');
    const key = 'run-1|0';
    rb.shardStates.set(key, {
      ...rb.shardStates.get(key)!,
      phase: 'reviews',
      finished: false,
      cursor: { month: '2026-10' },
      counts: {},
      reports: [],
      reportCount: 0,
    });
    const s = await rebuild();
    expect(s.done).toBe(true);
    expect(s.reports.map((r) => r.detail)).toEqual([
      expect.stringContaining('REVIEW#2026-10'),
      expect.stringContaining('REVIEW#2026-08'),
    ]);
  });

  it('reports the month before the activation on a run that finished the earlier check', async () => {
    await rebuild(4, 'run-1', 1, undefined, 'identity');
    const run = rb.runs.get('run-1')!;
    expect(run.reviewsCheckedFrom).toBe('2026-08');
    // As the earlier code left it: past the check, which never looked at August.
    delete run.reviewsCheckedFrom;
    store.reviews.set('REVIEW#2026-08|2026-08-31T23:59:59.900Z#R0', { status: 'open' });
    const s = await rebuild();
    expect(s.done).toBe(true);
    expect(s.reports).toEqual([
      {
        kind: 'unchecked-reviews',
        detail: expect.stringMatching(/^REVIEW#2026-08 was not checked: .*start a new run/),
      },
    ]);
  });

  it('reports an open review whose decision is assigned, and a to-do that already has a decision', async () => {
    const occ = await process(observe('cmdb'));
    const d = decisionOf(occ);
    const rk = reviewKey(d);
    store.reviews.set(`${rk.pk}|${rk.sk}`, { status: 'open', occurrence: occ });
    store.todos.set(`${occ.sourceId}|${occ.observationId}|${occ.instance}`, d.receivedAt);
    const s = await rebuild();
    expect(s.done).toBe(true);
    expect(s.reports.map((r) => r.kind).sort()).toEqual(['orphaned-review', 'todo-with-decision']);
  });

  it('keeps at most 50 reports while counting every one', async () => {
    for (let n = 0; n < 55; n++)
      store.reviews.set(`REVIEW#2026-10|2026-10-02T00:00:00Z#R${n}`, { status: 'open' });
    const s = await rebuild();
    expect(s.reports).toHaveLength(50);
    expect(s.reportCount).toBe(55);
  });
});

describe('repair rebuild: belief history (ADR-0017 sections 8 and 13)', () => {
  const heads = () => [...rb.target.values()].filter((i) => i.sk === 'HEAD');
  const live = (assetId: string) =>
    [...store.changes.values()].filter((c) => c.pk === `CHANGE#${assetId}`);
  const copied = (assetId: string) =>
    [...rb.target.values()].filter((c) => c.pk === `CHANGE#${assetId}`);
  /** Five more reports, each changing a value: a history longer than one page. */
  async function longHistory(a1: { sourceId: string; observationId: string; instance: string }) {
    for (let n = 0; n < 5; n++)
      await process(
        observe('cmdb', {
          identifiers: { 'vm-id': 'vm-0001', hostname: 'web-01' },
          attributes: { deviceName: `web-01-v${n}`, hypervisor: 'hv-a' },
        }),
      );
    return (decisionOf(a1) as { assetId: string }).assetId;
  }

  it('copies every entry unchanged, then appends one rebuild entry per asset above it', async () => {
    const { a1 } = await deployment();
    const asset = await longHistory(a1);
    expect(live(asset).length).toBeGreaterThan(5);
    const s = await rebuild();
    expect(s.done).toBe(true);
    expect(s.counts.historyAssets).toBe(9);
    for (const head of heads()) {
      const id = String(head.assetId);
      const original = live(id);
      const top = Math.max(...original.map((c) => Number(c.mergeGen)));
      const target = copied(id);
      for (const c of original) expect(target, `${c.pk} ${c.sk}`).toContainEqual(c);
      const own = target.filter((c) => !original.some((o) => o.sk === c.sk));
      // The rebuild reproduced every record, so its entry records the run and no change.
      expect(own).toEqual([
        {
          pk: `CHANGE#${id}`,
          sk: `${String(top + 1).padStart(12, '0')}#0`,
          assetId: id,
          mergeGen: top + 1,
          part: 0,
          parts: 1,
          kind: 'rebuild',
          at: '2026-10-18T09:00:00.000Z',
          runId: 'run-1',
          assetType: 'virtual-system',
          rules: expect.any(Object),
          fields: [],
        },
      ]);
      // The worker's next merge appends above the rebuild's entry.
      expect(head.mergeGen, id).toBe(top + 1);
    }
  });

  it('records what the rebuild changed against the live record', async () => {
    const { a1 } = await deployment();
    const asset = (decisionOf(a1) as { assetId: string }).assetId;
    const attrs = store.current.get(asset)!.attributes as Record<string, { value: unknown }>;
    const right = attrs.deviceName!.value;
    attrs.deviceName!.value = 'wrong';
    expect((await rebuild()).done).toBe(true);
    const own = copied(asset).find((c) => c.kind === 'rebuild')!;
    expect(own.fields).toEqual([
      {
        field: 'deviceName',
        before: expect.objectContaining({ value: 'wrong' }),
        after: expect.objectContaining({ value: right }),
      },
    ]);
  });

  it('resumes a long history across invocations that run out of time', async () => {
    const { a1 } = await deployment();
    await longHistory(a1);
    const s = await rebuild(3);
    expect(s.done).toBe(true);
    const cmp = compareInventories(inventoryItems(store), rb.targetItems());
    expect(cmp.differences).toEqual([]);
    expect(cmp.history.copied).toBe(store.changes.size);
    expect(cmp.history.runItems).toBe(9);
  });

  it('never overwrites a target history item that holds something else', async () => {
    const { a1 } = await deployment();
    const asset = (decisionOf(a1) as { assetId: string }).assetId;
    const [first] = live(asset);
    // A stale or forged item already at a live entry's key in the target: the copy must stop.
    rb.target.set(`${first!.pk}\u0000${first!.sk}`, { ...first!, fields: [] });
    const s = await rebuild();
    expect(s.stopped).toMatchObject({ phase: 'history' });
    expect(s.stopped!.reason).toContain('already holds something else');
    expect(rb.target.get(`${first!.pk}\u0000${first!.sk}`)!.fields).toEqual([]);
  });

  it('stops on a malformed history item in the live table', async () => {
    const { a1 } = await deployment();
    const asset = (decisionOf(a1) as { assetId: string }).assetId;
    store.changes.set('x', { pk: `CHANGE#${asset}`, sk: '000000000099#0', mergeGen: 'x' });
    const s = await rebuild();
    expect(s.stopped).toMatchObject({ phase: 'history' });
    expect(s.stopped!.reason).toContain('malformed');
  });
});

describe('repair rebuild in shards (ADR-0018 section 8)', () => {
  it('gives the same result in four shards as in one, with every shard taking a part', async () => {
    await deployment();
    const s = await rebuild(1_000_000, 'run-4', 4);
    expect(s.done).toBe(true);
    expect(compareInventories(inventoryItems(store), rb.targetItems()).equal).toBe(true);
    expect(s.counts).toMatchObject({
      decisions: 13,
      decisionsListed: 13,
      tableDecisions: 13,
      assets: 9,
      undecided: 1,
      todos: 1,
    });
    // Every shard worked on the run and finished it.
    // (The shard that finished last moved the run to done, and its checkpoint with it.)
    const finished = [...rb.shardStates.values()].filter(
      (x) => x.phase === 'publish' || x.phase === 'done',
    );
    expect(finished.map((x) => x.shard).sort()).toEqual([0, 1, 2, 3]);
    // Every phase has its working time, even on a clock that stands still.
    expect(Object.keys(s.activeMs ?? {})).toContain('identity');
    expect(s.activeMs?.identity).toEqual({ total: 0, slowest: 0 });
  });

  it('gives the same result with shards interleaved, out of time almost at once', async () => {
    await deployment();
    // Each round invokes the shards in a different order, each running out of time quickly.
    const s = await rebuild(3, 'run-x', 3, (round) =>
      [0, 1, 2].map((i) => (i + round) % 3).reverse(),
    );
    expect(s.done).toBe(true);
    expect(compareInventories(inventoryItems(store), rb.targetItems()).equal).toBe(true);
  });

  it('merges two shards meeting on one claim, instead of one overwriting the other', async () => {
    await process(observe('cmdb', { identifiers: { 'vm-id': 'vm-0001' } }));
    // Before the first claim write lands, another shard writes the same claim with another
    // spelling: the first write's compare-and-swap fails, and it merges and retries.
    let raced = false;
    rb.beforeHolderWrite = async (key) => {
      if (raced || key.sk !== 'CLAIM') return;
      raced = true;
      const held = await rb.getHolder(key);
      const asset = [...store.heads.keys()][0]!;
      rb.beforeHolderWrite = undefined;
      await rb.putHolder(key, { assetId: asset, raws: ['zz-other'], version: 1 }, held);
    };
    const s = await rebuild(1_000_000, 'run-c', 2);
    expect(s.done).toBe(true);
    expect(rb.holderConflicts).toBeGreaterThan(0);
    const claim = rb.targetItems().find((i) => i.sk === 'CLAIM')!;
    // Both spellings land: the racing shard's, and the one whose first write lost the race.
    expect(claim.raws).toEqual(['vm-0001', 'zz-other']);
  });

  it('binds a run to its number of shards', async () => {
    await process(observe('cmdb'));
    const d = (shards: number): RebuildDeps => ({
      store: rb,
      log: silentLog,
      now: () => new Date('2026-10-18T09:00:00.000Z'),
      remainingMs: () => 0,
      targetTable: 'muster-dev-inventory-g2',
      shards,
    });
    await rebuildStep(d(2), { action: 'start', runId: 'r' });
    await expect(rebuildStep(d(3), { action: 'continue', runId: 'r', shard: 1 })).rejects.toThrow(
      /has 2 shards, but this deployment runs 3/,
    );
    await expect(rebuildStep(d(2), { action: 'continue', runId: 'r', shard: 2 })).rejects.toThrow(
      /shard must be/,
    );
    await expect(rebuildStep(d(0), { action: 'status', runId: 'r' })).rejects.toThrow(
      /shards must be/,
    );
    await expect(rebuildStep(d(2), { action: 'start', runId: 's', shard: 1 })).rejects.toThrow(
      /started by shard 0/,
    );
    // A shard that waits for the others says so.
    const waiting = await rebuildStep(
      { ...d(2), remainingMs: () => RESERVE_MS + 1 },
      { action: 'continue', runId: 'r', shard: 1 },
    );
    expect(waiting).toMatchObject({ phase: 'config', shardFinished: true });
  });

  it('a stop on any shard stops the run for every shard', async () => {
    await process(observe('cmdb', { identifiers: { 'vm-id': 'vm-0001' } }));
    await process(observe('hv', { identifiers: { 'vm-id': 'vm-0002' } }));
    const key = [...store.decisionObjects.keys()].find((x) => x.startsWith('decisions/auto/hv/'))!;
    store.decisions.clear();
    store.decisionObjects.set(key, `${store.decisionObjects.get(key)!}\n`);
    const s = await rebuild(1_000_000, 'run-s', 3);
    expect(s.stopped).toMatchObject({
      phase: 'archive-decisions',
      reason: expect.stringContaining('not canonical JSON'),
    });
    for (const shard of [0, 1, 2]) {
      const again = await rebuildStep(
        {
          store: rb,
          log: silentLog,
          now: () => new Date(),
          remainingMs: () => RESERVE_MS + 1,
          targetTable: 'muster-dev-inventory-g2',
          shards: 3,
        },
        { action: 'continue', runId: 'run-s', shard },
      );
      expect(again.stopped?.phase).toBe('archive-decisions');
    }
    // Only the item that says whose table it is.
    expect(rb.targetItems().map((i) => i.pk)).toEqual(['REBUILD#OWNER']);
  });

  it('runs one invocation per shard at a time: an overlapping one does nothing', async () => {
    await deployment();
    const d = (remainingMs: () => number): RebuildDeps => ({
      store: rb,
      log: silentLog,
      now: () => new Date('2026-10-18T09:00:00.000Z'),
      remainingMs,
      targetTable: 'muster-dev-inventory-g2',
      shards: 1,
    });
    await rebuildStep(
      d(() => 0),
      { action: 'start', runId: 'r' },
    );
    // While an invocation works, a retried or overlapping invocation of the same shard arrives.
    const realList = rb.listUnitKeys.bind(rb);
    let overlapping: RunSummary | undefined;
    const writesBefore = { target: 0 };
    rb.listUnitKeys = async (...args) => {
      if (!overlapping) {
        writesBefore.target = rb.target.size;
        overlapping = await rebuildStep(
          d(() => RESERVE_MS + 1),
          {
            action: 'continue',
            runId: 'r',
            shard: 0,
          },
        );
      }
      return realList(...args);
    };
    const s = await rebuildStep(
      d(() => RESERVE_MS + 1),
      { action: 'continue', runId: 'r' },
    );
    expect(overlapping).toMatchObject({ busy: true });
    expect(s.done).toBe(true);
    expect(compareInventories(inventoryItems(store), rb.targetItems()).equal).toBe(true);
    // Once the first invocation released the shard, the next one may take it.
    const after = await rebuildStep(
      d(() => RESERVE_MS + 1),
      { action: 'status', runId: 'r' },
    );
    expect(after.done).toBe(true);
  });

  it('a claim that read an older checkpoint loses, even after the other invocation released it', async () => {
    await deployment();
    const d = (shards = 1): RebuildDeps => ({
      store: rb,
      log: silentLog,
      now: () => new Date('2026-10-18T09:00:00.000Z'),
      remainingMs: () => RESERVE_MS + 1,
      targetTable: 'muster-dev-inventory-g2',
      shards,
    });
    await rebuildStep({ ...d(), remainingMs: () => 0 }, { action: 'start', runId: 'r' });
    // A slow invocation reads the checkpoint; before it claims the shard, another runs the
    // whole rebuild and releases it. The slow one must not write its stale state back.
    const realGet = rb.getShard.bind(rb);
    rb.getShard = async (runId, shard) => {
      const stale = await realGet(runId, shard);
      rb.getShard = realGet;
      expect((await rebuildStep(d(), { action: 'continue', runId: 'r' })).done).toBe(true);
      return stale;
    };
    const slow = await rebuildStep(d(), { action: 'continue', runId: 'r' });
    expect(slow).toMatchObject({ busy: true });
    expect(compareInventories(inventoryItems(store), rb.targetItems()).equal).toBe(true);
  });

  it('a failed invocation keeps only its saved checkpoint, so a retry counts nothing twice', async () => {
    await deployment();
    const realRead = rb.readObject.bind(rb);
    let reads = 0;
    let clock = 0;
    rb.readObject = async (key) => {
      // Fail once, in the middle of a page of decision reads, after some were counted; the failed
      // attempt works for two minutes first.
      if (key.startsWith('decisions/auto/') && ++reads === 4) {
        clock += 120_000;
        throw new Error('throttled');
      }
      return realRead(key);
    };
    let failures = 0;
    let s: RunSummary | undefined;
    for (let n = 0; n < 20 && !s?.done && !s?.stopped; n++) {
      try {
        s = await rebuildStep(
          {
            store: rb,
            log: silentLog,
            now: () => new Date(Date.UTC(2026, 9, 18) + clock),
            remainingMs: () => RESERVE_MS + 1,
            targetTable: 'muster-dev-inventory-g2',
            shards: 1,
          },
          { action: rb.runs.has('r') ? 'continue' : 'start', runId: 'r' },
        );
      } catch (err) {
        expect((err as Error).message).toBe('throttled');
        failures++;
      }
    }
    expect(failures).toBe(1);
    expect(s?.stopped).toBeUndefined();
    expect(s?.done).toBe(true);
    // Exactly once each, wherever the failure fell.
    expect(s?.counts).toMatchObject({ tableDecisions: 13, decisions: 13, decisionsListed: 13 });
    // The failed attempt's work is lost, but not its time.
    const worked = Object.values(s?.activeMs ?? {}).reduce((a, p) => a + p.total, 0);
    expect(worked).toBe(120_000);
  });

  it('keeps the working time of an attempt whose checkpoint write failed', async () => {
    await deployment();
    let clock = 0;
    const realList = rb.listUnitKeys.bind(rb);
    rb.listUnitKeys = async (...args) => {
      clock += 1_000;
      return realList(...args);
    };
    const realPut = rb.putShard.bind(rb);
    let failed = false;
    rb.putShard = async (runId, shard, state, opts) => {
      // The first checkpoint written after any work: the phase's progress is lost, its time not.
      if (!failed && opts.claimSeq === undefined && (state as { activeMs?: number }).activeMs) {
        failed = true;
        throw new Error('throttled');
      }
      return realPut(runId, shard, state, opts);
    };
    let s: RunSummary | undefined;
    for (let n = 0; n < 20 && !s?.done && !s?.stopped; n++) {
      try {
        s = await rebuildStep(
          {
            store: rb,
            log: silentLog,
            now: () => new Date(Date.UTC(2026, 9, 18) + clock),
            remainingMs: () => RESERVE_MS + 1,
            targetTable: 'muster-dev-inventory-g2',
            shards: 1,
          },
          { action: rb.runs.has('r') ? 'continue' : 'start', runId: 'r' },
        );
      } catch (err) {
        expect((err as Error).message).toBe('throttled');
      }
    }
    expect(failed).toBe(true);
    expect(s?.done).toBe(true);
    // Every listing's second is counted once, the lost attempt's included.
    const worked = Object.values(s?.activeMs ?? {}).reduce((a, p) => a + p.total, 0);
    expect(worked).toBe(clock);
  });

  it('records each phase requests by method, summed over the shards, a failed attempt included', async () => {
    await deployment();
    let clock = 0;
    const realRead = rb.readObject.bind(rb);
    let reads = 0;
    let failed = false;
    rb.readObject = async (key) => {
      reads++;
      clock += 10; // each read takes 10 ms
      if (!failed && key.startsWith('decisions/auto/') && reads > 3) {
        failed = true;
        throw new Error('throttled');
      }
      return realRead(key);
    };
    let s: RunSummary | undefined;
    for (let n = 0; n < 40 && !s?.done && !s?.stopped; n++) {
      for (const shard of rb.runs.has('r') ? [0, 1] : [0]) {
        try {
          s = await rebuildStep(
            {
              store: rb,
              log: silentLog,
              now: () => new Date(Date.UTC(2026, 9, 18) + clock),
              remainingMs: () => RESERVE_MS + 1,
              targetTable: 'muster-dev-inventory-g2',
              shards: 2,
            },
            { action: rb.runs.has('r') ? 'continue' : 'start', runId: 'r', shard },
          );
        } catch (err) {
          expect((err as Error).message).toBe('throttled');
        }
        if (s?.done) break;
      }
    }
    expect(failed).toBe(true);
    expect(s?.done).toBe(true);
    const calls = rb.runs.get('r')?.calls as Record<string, CallTimes>;
    // Every read is counted once in some phase, the failed one's included. Reads in flight together
    // overlap, so each phase's time is at least its own reads' 10 ms each.
    const counted = Object.values(calls).reduce((a, p) => a + (p.readObject?.n ?? 0), 0);
    expect(counted).toBe(reads);
    for (const p of Object.values(calls))
      if (p.readObject) expect(p.readObject.ms).toBeGreaterThanOrEqual(10 * p.readObject.n);
    // Phases that make no reads record their own requests, and nothing outside the runners is counted.
    expect(calls.identity?.listUnitKeys?.n).toBeGreaterThan(0);
    for (const p of Object.values(calls))
      expect(p.putShard ?? p.getRun ?? p.getShard).toBeUndefined();
  });

  it('releases the shard when reading the run fails just after claiming it', async () => {
    await process(observe('cmdb'));
    const d: RebuildDeps = {
      store: rb,
      log: silentLog,
      now: () => new Date('2026-10-18T09:00:00.000Z'),
      remainingMs: () => RESERVE_MS + 1,
      targetTable: 'muster-dev-inventory-g2',
      shards: 1,
    };
    await rebuildStep({ ...d, remainingMs: () => 0 }, { action: 'start', runId: 'r' });
    const realGetRun = rb.getRun.bind(rb);
    let reads = 0;
    rb.getRun = async (runId) => {
      // The first read checks the request; the second, after the claim, fails.
      if (++reads === 2) throw new Error('throttled');
      return realGetRun(runId);
    };
    await expect(rebuildStep(d, { action: 'continue', runId: 'r' })).rejects.toThrow('throttled');
    // The retry is not kept waiting for the failed invocation's lease.
    const s = await rebuildStep(d, { action: 'continue', runId: 'r' });
    expect(s.busy).toBeUndefined();
    expect(s.done).toBe(true);
  });

  it('retries publishes cancelled by other shards publishing at the same moment', async () => {
    await deployment();
    rb.contendNext = 3;
    const s = await rebuild(1_000_000, 'run-p', 2);
    expect(s.done).toBe(true);
    expect(compareInventories(inventoryItems(store), rb.targetItems()).equal).toBe(true);
  });

  it('checkpoints within its time even when every unit is one page and time passes in I/O', async () => {
    // 120 single-page units of undecided occurrences, one per day.
    for (let i = 0; i < 120; i++) {
      const day = new Date(Date.UTC(2026, 5, 1) + i * 86_400_000).toISOString().slice(0, 10);
      rb.objects.set(
        `observations/${day}/cmdb/o${i}/01JINST${String(i).padStart(19, '0')}.json`,
        '{}',
      );
    }
    let clock = 0;
    const realList = rb.listUnitKeys.bind(rb);
    let lists = 0;
    rb.listUnitKeys = async (...args) => {
      lists++;
      clock += 1_000; // each listing takes a second
      return realList(...args);
    };
    let invocations = 0;
    for (let n = 0; n < 200; n++) {
      invocations++;
      const deadline = clock + RESERVE_MS + 10_500; // about ten listings per invocation
      const s = await rebuildStep(
        {
          store: rb,
          log: silentLog,
          now: () => new Date(Date.UTC(2026, 9, 18) + clock),
          remainingMs: () => deadline - clock,
          targetTable: 'muster-dev-inventory-g2',
          shards: 1,
        },
        { action: n === 0 ? 'start' : 'continue', runId: 'r' },
      );
      if (s.done || s.stopped) {
        expect(s.stopped).toBeUndefined();
        expect(s.counts.undecided).toBe(120);
        // Working time, by phase: at least the two passes' listings, at most the clock's time.
        const phases = Object.values(s.activeMs ?? {});
        const total = phases.reduce((a, p) => a + p.total, 0);
        expect(total).toBeGreaterThanOrEqual(240_000);
        expect(total).toBeLessThanOrEqual(clock);
        for (const p of phases) expect(p.slowest).toBe(p.total);
        break;
      }
    }
    // Two passes (verification and identity) over 120 units, never repeating finished ones.
    expect(invocations).toBeGreaterThan(20);
    expect(lists).toBeLessThanOrEqual(240 + invocations);
  });

  it('decides which shard owns a unit by hash, the same way every time', () => {
    expect(ownerOf('observations/2026-10-17/cmdb/', 32)).toBe(
      ownerOf('observations/2026-10-17/cmdb/', 32),
    );
    const owners = new Set(
      Array.from({ length: 200 }, (_, i) => ownerOf(`observations/2026-10-17/s${i}/`, 8)),
    );
    expect(owners.size).toBe(8);
    expect(decisionKeyOfOccurrenceObject('observations/2026-10-17/a%2Fb/o%23/01J.json')).toBe(
      'decisions/auto/a%2Fb/o%23/01J.json',
    );
    expect(decisionKeyOfOccurrenceObject('observations/2026-10-17/a/b.json')).toBeUndefined();
  });
});

describe('repair rebuild: conditions that stop the run', () => {
  async function oneAsset() {
    const occ = await process(
      observe('cmdb', { identifiers: { 'vm-id': 'vm-0001', hostname: 'web-01' } }),
    );
    return { occ, d: decisionOf(occ), key: decisionObjectKey(occ) };
  }

  it('a table decision that differs from its archive copy, before anything is written', async () => {
    const { key } = await oneAsset();
    store.decisionObjects.set(
      key,
      store.decisionObjects.get(key)!.replace('"rule":"new"', '"rule":"other"'),
    );
    const s = await rebuild();
    expect(s.stopped).toMatchObject({
      phase: 'table-decisions',
      reason: expect.stringContaining('differs from its archive copy'),
    });
    // Only the item that says whose table it is.
    expect(rb.targetItems().map((i) => i.pk)).toEqual(['REBUILD#OWNER']);
    // A stopped run stays stopped, continued or started again.
    expect((await rebuild(1_000_000, 'run-1')).stopped?.phase).toBe('table-decisions');
    const again = await rebuildStep(
      {
        store: rb,
        log: silentLog,
        now: () => new Date(),
        remainingMs: () => RESERVE_MS + 1,
        targetTable: 'muster-dev-inventory-g2',
        shards: 1,
      },
      { action: 'start', runId: 'run-1' },
    );
    expect(again.stopped?.phase).toBe('table-decisions');
  });

  it('a table decision with no archive copy', async () => {
    const { key } = await oneAsset();
    store.decisionObjects.delete(key);
    const s = await rebuild();
    expect(s.stopped?.reason).toMatch(/has no archive copy/);
  });

  it('a table decision that is invalid or under the wrong key', async () => {
    const { occ } = await oneAsset();
    const k = `${occ.sourceId}|${occ.observationId}|${occ.instance}`;
    store.decisions.get(k)!.decision = { ...decisionOf(occ), instance: 'other' };
    expect((await rebuild()).stopped?.reason).toMatch(/names a different occurrence/);
    store.decisions.get(k)!.decision = { nonsense: true };
    expect((await rebuild(1_000_000, 'run-2')).stopped?.reason).toMatch(/is invalid/);
  });

  it('evidence that does not match its decision', async () => {
    const { occ } = await oneAsset();
    const item = store.observations.get(`${occ.sourceId}|${occ.observationId}`)!;
    (item.observation as NormalizedObservation).attributes.cpuCount = 3;
    const s = await rebuild();
    expect(s.stopped).toMatchObject({
      phase: 'archive-decisions',
      reason: expect.stringContaining("does not match its decision's digest"),
    });
  });

  it('evidence that is gone, unreadable or malformed in the archive', async () => {
    const { occ, d } = await oneAsset();
    store.observations.delete(`${occ.sourceId}|${occ.observationId}`);
    const archive = evidenceKeys.occurrence(
      occ.sourceId,
      d.receivedAt,
      occ.observationId,
      occ.instance,
    );
    const body = rb.objects.get(archive)!;
    rb.objects.set(archive, body.replace('"format":2', '"format":3'));
    expect((await rebuild(1_000_000, 'a')).stopped?.reason).toMatch(/is not format 2/);
    rb.objects.set(archive, ` ${body}`);
    expect((await rebuild(1_000_000, 'b')).stopped?.reason).toMatch(/not canonical JSON/);
    rb.objects.set(archive, '[]');
    expect((await rebuild(1_000_000, 'c')).stopped?.reason).toMatch(/not an object/);
    rb.invalidObjects.add(archive);
    expect((await rebuild(1_000_000, 'd')).stopped?.reason).toMatch(/is not UTF-8/);
    rb.invalidObjects.clear();
    rb.objects.delete(archive);
    store.objects.delete(archive);
    // With its archive gone the occurrence is not enumerated, and the listing finds its decision.
    expect((await rebuild(1_000_000, 'e')).stopped?.reason).toMatch(
      /1 decision archives are listed but 0 were found/,
    );
  });

  it('evidence that expires between verification and folding, replaced by an altered archive', async () => {
    const { occ, d } = await oneAsset();
    const archive = evidenceKeys.occurrence(
      occ.sourceId,
      d.receivedAt,
      occ.observationId,
      occ.instance,
    );
    // Structurally valid, but not what the worker decided on.
    rb.objects.set(archive, rb.objects.get(archive)!.replace('"cpuCount":2', '"cpuCount":64'));
    const realHot = rb.getObservationItem.bind(rb);
    let folding = false;
    const realList = rb.listTypeAssets.bind(rb);
    rb.listTypeAssets = async (t, c) => {
      folding = true;
      return realList(t, c);
    };
    rb.getObservationItem = async (o) => (folding ? undefined : realHot(o));
    const s = await rebuild();
    expect(s.stopped).toMatchObject({
      phase: 'views',
      reason: expect.stringContaining("does not match its decision's digest"),
    });
  });

  it('a decision archive rewritten after identity, onto another asset', async () => {
    const { occ, d, key } = await oneAsset();
    const realList = rb.listTypeAssets.bind(rb);
    rb.listTypeAssets = async (t, c) => {
      store.decisionObjects.set(
        key,
        canonicalJson({ ...d, assetId: '01JASSET999999999999999999' }),
      );
      return realList(t, c);
    };
    const s = await rebuild();
    expect(s.stopped?.reason).toMatch(/has no decision assigning it there/);
    expect(occ.instance).toBeTruthy();
  });

  it('a type listing entry that does not name a valid asset id, before it is used or saved', async () => {
    const CANARY = 'CANARY-asset-5Rk';
    const VALID = '01JASSET999999999999999999';
    for (const [n, entry] of [
      { sk: `ASSET#${CANARY}`, assetId: CANARY },
      { sk: `ASSET#${CANARY}`, assetId: 7 },
      { sk: `ASSET#${CANARY}` },
      // A valid id, filed under a key that names another one.
      { sk: `ASSET#${CANARY}`, assetId: VALID },
    ].entries()) {
      store = new FakeProcessingStore();
      compiled = store.addSchema(1, SCHEMA);
      store.pointers = { schemaRevision: '1', registryVersion: REGISTRY };
      for (const s of ['cmdb', 'hv', 'scan']) store.registrations.set(s, source(s));
      rb = new FakeRebuildStore(store);
      deps.store = store;
      await oneAsset();
      const damaged = { pk: 'TYPE#virtual-system', ...entry };
      const at = `${damaged.pk}\u0000${damaged.sk}`;
      const realList = rb.listTypeAssets.bind(rb);
      rb.listTypeAssets = async (t, c) => {
        rb.target.set(at, structuredClone(damaged));
        return realList(t, c);
      };
      const lines: string[] = [];
      const s = await rebuild(
        1_000_000,
        'run-1',
        1,
        undefined,
        undefined,
        createLogger({ service: 'rebuild' }, (l) => lines.push(l)),
      );
      expect(s.stopped, `${n}`).toMatchObject({
        phase: 'views',
        reason: `a type listing entry (${keyRef(damaged)}) does not name a valid asset id`,
      });
      // Named by reference only: not in the summary, the saved run or the log.
      expect(JSON.stringify(s), `${n}`).not.toContain(CANARY);
      expect(JSON.stringify(rb.runs.get('run-1')), `${n}`).not.toContain(CANARY);
      expect(lines.join('\n'), `${n}`).not.toContain(CANARY);
      // Nothing was written under it.
      expect(
        [...rb.target.keys()].filter((key) => key.includes(CANARY) && key !== at),
        `${n}`,
      ).toEqual([]);
    }
  });

  it('an oversized archive object', async () => {
    const { occ, d } = await oneAsset();
    store.observations.delete(`${occ.sourceId}|${occ.observationId}`);
    const archive = evidenceKeys.occurrence(
      occ.sourceId,
      d.receivedAt,
      occ.observationId,
      occ.instance,
    );
    const realRead = rb.readObject.bind(rb);
    rb.readObject = async (k) => (k === archive ? { kind: 'oversized' as const } : realRead(k));
    expect((await rebuild()).stopped?.reason).toMatch(/is oversized/);
  });

  it('saves and logs a fixed reason for damaged stored evidence, never its content', async () => {
    // Stored text can hold anything a collector sent: a parser's message quotes it, and a name
    // read from a damaged item is part of it.
    const CANARY = 'CANARY-stored-text-2Wn';
    const lines: string[] = [];
    const log = createLogger({ service: 'rebuild' }, (l) => lines.push(l));
    const { occ, d, key } = await oneAsset();
    const archive = evidenceKeys.occurrence(
      occ.sourceId,
      d.receivedAt,
      occ.observationId,
      occ.instance,
    );
    const evidence = rb.objects.get(archive)!;
    const decision = store.decisionObjects.get(key)!;
    const reasons: string[] = [];
    const stopped = async (runId: string) => {
      const reason = String(
        (await rebuild(1_000_000, runId, 1, undefined, undefined, log)).stopped?.reason,
      );
      reasons.push(reason);
      return reason;
    };
    // A decision archive that is not JSON, and one with a field its format does not have. Only
    // the archive listing reads them: the table copy is removed.
    store.decisions.clear();
    store.decisionObjects.set(key, `{"note":${CANARY}}`);
    expect(await stopped('a')).toMatch(/decision archive .* is invalid: .*not valid JSON$/);
    // A capital letter sorts first, so the body is still canonical.
    store.decisionObjects.set(key, decision.replace('{', `{"${CANARY}":1,`));
    expect(await stopped('b')).toMatch(/unexpected field$/);
    store.decisionObjects.set(key, decision);
    // Evidence that is not JSON, and evidence whose schema revision is not a revision.
    store.observations.delete(`${occ.sourceId}|${occ.observationId}`);
    rb.objects.set(archive, `{"note":${CANARY}}`);
    expect(await stopped('c')).toMatch(/unusable: .*not valid JSON$/);
    rb.objects.set(
      archive,
      evidence.replace('"schemaRevision":"1"', `"schemaRevision":"${CANARY}"`),
    );
    expect(await stopped('d')).toMatch(/unusable: .*invalid schema revision$/);
    expect(reasons.join('\n')).not.toContain(CANARY);
    expect(lines.join('\n')).not.toContain(CANARY);
  });

  it('saves and logs evidence that fails its frozen rules by field and identifier type only, never a value', async () => {
    const VALUE = 'CANARY-stored-value-6Tb';
    const IDENT = 'canary_ident_2vx!';
    const lines: string[] = [];
    const log = createLogger({ service: 'rebuild' }, (l) => lines.push(l));
    const { occ, d } = await oneAsset();
    const archive = evidenceKeys.occurrence(
      occ.sourceId,
      d.receivedAt,
      occ.observationId,
      occ.instance,
    );
    const evidence = rb.objects.get(archive)!;
    // Only the archive is read: the hot item is gone.
    store.observations.delete(`${occ.sourceId}|${occ.observationId}`);
    type Stored = {
      attributes: Record<string, unknown>;
      identifiers: Record<string, unknown>[];
    };
    const damaged = (change: (o: Stored) => void) => {
      const body = JSON.parse(evidence) as { observation: Stored };
      change(body.observation);
      return canonicalJson(body);
    };
    rb.objects.set(
      archive,
      damaged((o) => {
        o.attributes.environment = VALUE;
      }),
    );
    const valued = await rebuild(1_000_000, 'v', 1, undefined, undefined, log);
    expect(valued.stopped?.reason).toMatch(
      /unusable: attribute environment holds a value its field does not allow$/,
    );
    rb.objects.set(
      archive,
      damaged((o) => {
        const host = o.identifiers.find((i) => i.type === 'hostname')!;
        host.value = IDENT;
        host.normalized = normalize('hostname', IDENT);
      }),
    );
    const named = await rebuild(1_000_000, 'w', 1, undefined, undefined, log);
    expect(named.stopped?.reason).toMatch(/unusable: identifier hostname fails its type's checks$/);
    // Not in the status, the saved run, or the log.
    const everything = JSON.stringify([valued, named, [...rb.runs.values()], lines]);
    for (const secret of [VALUE, 'canary_ident', 'staging', 'production'])
      expect(everything).not.toContain(secret);
  });

  it('names a claimed identifier and a key that is not an occurrence archive key only by an opaque reference', async () => {
    const lines: string[] = [];
    const log = createLogger({ service: 'rebuild' }, (l) => lines.push(l));
    const IDENT = 'vm-marker-ident-3x';
    const NAMESPACE = 'hv-marker-ns-4y';
    // Two decisions claiming one strong identifier, as in the test above, with markers in the
    // identifier's value and in the attribute that namespaces it.
    const marked = {
      identifiers: { 'vm-id': IDENT },
      attributes: { deviceName: 'w', hypervisor: NAMESPACE, cpuCount: 2 },
    };
    const first = await process(observe('cmdb', marked));
    const other = await process(
      observe('cmdb', { ...marked, identifiers: { 'vm-id': 'vm-0002' } }),
    );
    const d1 = decisionOf(first) as Decision & { assetId: string };
    const forged = { ...d1, assetId: (decisionOf(other) as { assetId: string }).assetId };
    store.decisions.get(`${first.sourceId}|${first.observationId}|${first.instance}`)!.decision =
      forged;
    store.decisionObjects.set(decisionObjectKey(first), canonicalJson(forged));
    await process(observe('hv', marked));
    const claimed = await rebuild(1_000_000, 'c', 1, undefined, undefined, log);
    expect(claimed.stopped).toMatchObject({ phase: 'identity' });
    expect(claimed.stopped?.reason).toMatch(
      /^an identifier claim \(ref [0-9a-f]{16}\) is held by 01JASSET\d+ and claimed by 01JASSET\d+$/,
    );
    // An object listed among the occurrence archives at a key that is not one.
    const KEY = 'MARKER-archive-key-5z';
    rb.objects.set(`observations/2026-10-17/cmdb/${KEY}.json`, '{}');
    const listed = await rebuild(1_000_000, 'k', 1, undefined, undefined, log);
    expect(listed.stopped?.reason).toMatch(
      /^an object listed with the occurrence archives \(ref [0-9a-f]{16}\) is not at an occurrence archive key$/,
    );
    const everything = JSON.stringify([claimed, listed, [...rb.runs.values()], lines]);
    for (const secret of [IDENT, NAMESPACE, KEY]) expect(everything).not.toContain(secret);
  });

  it('stops for an operator, with a fixed reason, when a frozen schema revision cannot be used', async () => {
    await oneAsset();
    rb.getSchemaRevision = async (revision: string) => {
      throw new ValidationFailure(`schema revision ${revision} does not compile`);
    };
    const s = await rebuild();
    expect(s.stopped).toMatchObject({
      phase: 'config',
      reason: 'the active schema revision 1 is unusable: schema revision 1 does not compile',
    });
  });

  it('a decision archive that is not canonical, unreadable, or holds another occurrence', async () => {
    const { key } = await oneAsset();
    // Only the archive listing is affected: remove the table copy so phase 2a passes.
    store.decisions.clear();
    const body = store.decisionObjects.get(key)!;
    store.decisionObjects.set(key, `${body}\n`);
    expect((await rebuild(1_000_000, 'a')).stopped?.reason).toMatch(/not canonical JSON/);
    store.decisionObjects.delete(key);
    // At another key, no occurrence leads to it, and the listing finds it.
    store.decisionObjects.set(`${key.slice(0, -5)}x.json`, body);
    expect((await rebuild(1_000_000, 'b')).stopped?.reason).toMatch(
      /1 decision archives are listed but 0 were found/,
    );
  });

  it('two decisions claiming one strong identifier for different assets', async () => {
    await oneAsset();
    const other = await process(observe('cmdb', { identifiers: { 'vm-id': 'vm-0002' } }));
    // Rewrite the second decision, consistently in the table and the archive, onto vm-0001's
    // evidence, so it claims the same identifier for another asset.
    const first = [...store.decisions.values()][0]!.decision as Decision & { assetId: string };
    const firstOcc = {
      sourceId: first.sourceId,
      observationId: first.observationId,
      instance: first.instance,
    };
    const forged = { ...first, assetId: (decisionOf(other) as { assetId: string }).assetId };
    store.decisions.get(
      `${firstOcc.sourceId}|${firstOcc.observationId}|${firstOcc.instance}`,
    )!.decision = forged;
    store.decisionObjects.set(decisionObjectKey(firstOcc), canonicalJson(forged));
    // vm-0002's decision is untouched; add a third, again on vm-0001, for the original asset.
    await process(observe('hv', { identifiers: { 'vm-id': 'vm-0001' } }));
    const s = await rebuild();
    expect(s.stopped).toMatchObject({
      phase: 'identity',
      reason: expect.stringContaining('and claimed by'),
    });
  });

  it('an asset assigned observations of two asset types', async () => {
    const { occ } = await oneAsset();
    const c = await process(
      observe('cmdb', {
        assetType: 'physical-system',
        identifiers: { 'serial-number': 'S1' },
        attributes: { deviceName: 'p', vendor: 'v' },
      }),
    );
    const forged = { ...decisionOf(c), assetId: (decisionOf(occ) as { assetId: string }).assetId };
    store.decisions.get(`${c.sourceId}|${c.observationId}|${c.instance}`)!.decision = forged;
    store.decisionObjects.set(decisionObjectKey(c), canonicalJson(forged));
    const s = await rebuild();
    expect(s.stopped?.reason).toMatch(/observations of two asset types/);
  });

  it('missing or inconsistent configuration', async () => {
    await oneAsset();
    rb.activatedAt.clear();
    expect((await rebuild(1_000_000, 'a')).stopped?.reason).toMatch(/schema revision 1 is missing/);
    rb.activatedAt.set(1, 'not a date');
    expect((await rebuild(1_000_000, 'a2')).stopped?.reason).toMatch(/is not a timestamp/);
    rb.activatedAt.set(1, '2026-09-01T00:00:00.000Z');
    store.pointers = { schemaRevision: '7', registryVersion: REGISTRY };
    expect((await rebuild(1_000_000, 'b')).stopped?.reason).toMatch(
      /active schema revision 7 is missing/,
    );
    store.pointers = undefined;
    expect((await rebuild(1_000_000, 'c')).stopped?.reason).toMatch(/pointer is missing/);
    store.pointers = { schemaRevision: '1', registryVersion: '01H00000000000000000000000' };
    expect((await rebuild(1_000_000, 'd')).stopped).toMatchObject({
      phase: 'archive-decisions',
      reason: expect.stringContaining('before version'),
    });
  });

  it('a registry or schema change during the publish', async () => {
    await oneAsset();
    const realPublish = rb.publish.bind(rb);
    rb.publish = async (p) => {
      store.pointers = { schemaRevision: '1', registryVersion: '01J99999999999999999999999' };
      return realPublish(p);
    };
    const s = await rebuild();
    expect(s.stopped).toMatchObject({
      phase: 'publish',
      reason: expect.stringContaining('changed during the rebuild'),
    });
  });

  it('a publish refused for any other reason, and a source with no registration', async () => {
    const { d } = await oneAsset();
    rb.publish = async () => 'conflict';
    expect((await rebuild(1_000_000, 'a')).stopped?.reason).toMatch(/refused its publish/);
    rb.target.clear();
    store.registrations.delete(d.sourceId);
    const s = await rebuild(1_000_000, 'b');
    // Without its registration the evidence itself is refused first.
    expect(s.stopped?.reason).toMatch(/no registration/);
  });
});

describe('repair rebuild: a long ledger, folded a page at a time', () => {
  const contents = () => structuredClone([...rb.target.entries()].sort());

  /** One asset with more ledger entries than the test store's pages of two, from two sources. */
  async function longLedger() {
    for (let n = 0; n < 9; n++)
      await process(
        observe(n % 3 === 0 ? 'hv' : 'cmdb', {
          attributes: { deviceName: `d-${n}`, hypervisor: 'hv-a', cpuCount: n + 1 },
        }),
      );
    await rebuild();
    const whole = contents();
    rb.target.clear();
    rb.runs.clear();
    rb.shardStates.clear();
    return whole;
  }

  it('gives the same table wherever a crash cuts the saving of a view', async () => {
    const whole = await longLedger();
    let crashes = 0;
    for (let at = 1; ; at++) {
      rb.target.clear();
      rb.runs.clear();
      rb.shardStates.clear();
      let n = 0;
      rb.beforeViewWrite = () => {
        if (++n === at) throw new Error('simulated lost response');
      };
      await rebuild(4);
      expect(contents()).toEqual(whole);
      if (n < at) break;
      crashes++;
    }
    expect(crashes).toBeGreaterThan(4);
  });

  it('gives the same table when the crash falls between the views and the checkpoint, or after the head', async () => {
    const whole = await longLedger();
    const putShard = rb.putShard.bind(rb);
    const putHead = rb.putHead.bind(rb);
    let views = 0;
    let lost = 0;
    rb.beforeViewWrite = () => void views++;
    rb.putShard = async (...a) => {
      if (views > 0 && lost < 3) {
        views = 0;
        lost++;
        throw new Error('simulated lost response');
      }
      return putShard(...a);
    };
    let heads = 0;
    rb.putHead = async (h) => {
      await putHead(h);
      if (heads++ === 0) throw new Error('simulated lost response');
    };
    await rebuild(4);
    expect(lost).toBe(3);
    expect(heads).toBeGreaterThan(1);
    expect(contents()).toEqual(whole);
  });

  it('gives the same table and counts when a long attempt is lost and shorter ones follow', async () => {
    const whole = await longLedger();
    await rebuild();
    const counts = (rb.runs.get('run-1') as { counts: object }).counts;
    // Each attempt's own time: how many page reads it may make in the views phase.
    let left = 0;
    const deps: RebuildDeps = {
      store: rb,
      log: silentLog,
      now: () => new Date('2026-10-18T09:00:00.000Z'),
      remainingMs: () => (left > 0 ? RESERVE_MS + 1 : 0),
      targetTable: 'muster-dev-inventory-g2',
      shards: 1,
    };
    const queryLedger = rb.queryLedger.bind(rb);
    // Lost after 1 to every view of the last writes, from the start and from a later cursor.
    for (const checkpoints of [0, 1, 2])
      for (const lostAt of [1, 2]) {
        rb.target.clear();
        rb.runs.clear();
        rb.shardStates.clear();
        delete rb.beforeViewWrite;
        left = 1000;
        rb.queryLedger = async (...a) => {
          left--;
          return queryLedger(...a);
        };
        // Up to the views phase, without starting it.
        const realList = rb.listTypeAssets.bind(rb);
        rb.listTypeAssets = async (...a) => {
          rb.listTypeAssets = realList;
          left = 0;
          return realList(...a);
        };
        await rebuildStep(deps, { action: 'start', runId: 'run-1' });
        expect(rb.runs.get('run-1')!.phase).toBe('views');
        const go = (pages: number) => {
          left = pages;
          return rebuildStep(deps, { action: 'continue', runId: 'run-1' });
        };
        for (let n = 0; n < checkpoints; n++) await go(1);
        // A long attempt folds the whole ledger and is lost while it saves the last views.
        let written = 0;
        rb.beforeViewWrite = () => {
          if (++written > lostAt - 1) throw new Error('simulated lost response');
        };
        await expect(go(1000)).rejects.toThrow('simulated');
        delete rb.beforeViewWrite;
        let s = await go(1);
        for (let n = 0; !s.done && n < 50; n++) s = await go(n < 6 ? 1 : 1000);
        expect(s).toMatchObject({ done: true, counts });
        expect(contents()).toEqual(whole);
      }
  });
});

describe('repair rebuild: requests and checkpoints', () => {
  const d = (): RebuildDeps => ({
    store: rb,
    log: silentLog,
    now: () => new Date('2026-10-18T09:00:00.000Z'),
    remainingMs: () => RESERVE_MS + 1,
    targetTable: 'muster-dev-inventory-g2',
    shards: 1,
  });

  it('refuses bad run ids, a second start, and continuing an unknown run', async () => {
    await expect(rebuildStep(d(), { action: 'start', runId: '../x' })).rejects.toThrow(/runId/);
    await expect(rebuildStep(d(), { action: 'continue', runId: 'none' })).rejects.toThrow(
      /does not exist/,
    );
    await rebuildStep(d(), { action: 'start', runId: 'r' });
    // Another caller's start is refused; this caller's own, after a lost answer, goes on.
    const other = { ...CLAIM, token: 'f'.repeat(32) };
    await expect(rebuildStep(d(), { action: 'start', runId: 'r', claim: other })).rejects.toThrow(
      /already exists, and another caller/,
    );
    await expect(
      rebuildStep(d(), { action: 'continue', runId: 'r', claim: other }),
    ).rejects.toThrow(/started by another caller/);
    expect((await rebuildStep(d(), { action: 'start', runId: 'r' })).done).toBe(true);
    const status = await rebuildStep(d(), { action: 'status', runId: 'r' });
    expect(status.done).toBe(true);
  });

  it('binds a run to its target table and refuses a malformed checkpoint', async () => {
    await rebuildStep({ ...d(), remainingMs: () => 0 }, { action: 'start', runId: 'r' });
    await expect(
      rebuildStep(
        { ...d(), targetTable: 'muster-dev-inventory-g3' },
        { action: 'continue', runId: 'r' },
      ),
    ).rejects.toThrow(/fills muster-dev-inventory-g2/);
    rb.runs.set('old', { runId: 'old', phase: 'config', targetTable: 'x' });
    await expect(rebuildStep(d(), { action: 'continue', runId: 'old' })).rejects.toThrow(
      /another version of the rebuild/,
    );
    for (const broken of [{ token: 'x' }, { targetTableId: undefined }, { claimed: 'yes' }]) {
      rb.runs.set('bad', { ...rb.runs.get('r'), runId: 'bad', ...broken });
      await expect(rebuildStep(d(), { action: 'continue', runId: 'bad' })).rejects.toThrow(
        /malformed/,
      );
    }
    rb.runs.set('bad', { runId: 'bad', version: 2, phase: 'nowhere' });
    await expect(rebuildStep(d(), { action: 'continue', runId: 'bad' })).rejects.toThrow(
      /malformed/,
    );
  });

  const owner = () => rb.target.get('REBUILD#OWNER\u0000RUN');

  it('lets one run fill a table: a second run, under another ID, writes nothing', async () => {
    await process(observe('cmdb'));
    await rebuildStep({ ...d(), remainingMs: () => 0 }, { action: 'start', runId: 'r' });
    expect(owner()).toMatchObject({ runId: 'r', ...CLAIM });
    for (const claim of [CLAIM, { ...CLAIM, token: 'f'.repeat(32) }])
      await expect(rebuildStep(d(), { action: 'start', runId: 's', claim })).rejects.toThrow(
        /belongs to another run/,
      );
    expect(rb.runs.has('s')).toBe(false);
    expect(owner()).toMatchObject({ runId: 'r', ...CLAIM });
    expect((await rebuildStep(d(), { action: 'continue', runId: 'r' })).done).toBe(true);
  });

  it('settles a start whose answer was lost, or that a competing start beat, by what is stored', async () => {
    rb.loseNextClaim = true;
    const s = await rebuildStep(d(), { action: 'start', runId: 'r' });
    expect(s.stopped ?? s.done).toBeTruthy();
    // The other caller's start lands between this one's look and its write.
    const other = { ...CLAIM, token: 'f'.repeat(32) };
    rb.target.clear();
    rb.beforeClaim = () => {
      delete rb.beforeClaim;
      rb.runs.set('q', { ...rb.runs.get('r'), runId: 'q', token: other.token });
    };
    await expect(rebuildStep(d(), { action: 'start', runId: 'q' })).rejects.toThrow(
      /already exists, and another caller/,
    );
    // Nothing was stored: the failure itself is reported.
    rb.beforeClaim = () => {
      throw new Error('denied');
    };
    await expect(rebuildStep(d(), { action: 'start', runId: 'n' })).rejects.toThrow('denied');
  });

  it('stops working once the table is not the one it claimed', async () => {
    await process(observe('cmdb'));
    await rebuildStep({ ...d(), remainingMs: () => 0 }, { action: 'start', runId: 'r' });
    const go = (claim = CLAIM) => rebuildStep(d(), { action: 'continue', runId: 'r', claim });
    // Made again: the caller reads its new id.
    await expect(go({ ...CLAIM, targetTableId: 'another-table-id' })).rejects.toThrow(
      /deleted and made again/,
    );
    const mine = owner()!;
    for (const now of [
      undefined,
      { ...mine, runId: 's' },
      { ...mine, token: 'f'.repeat(32) },
      { ...mine, targetTableId: 'another-table-id' },
    ]) {
      if (now) rb.target.set('REBUILD#OWNER\u0000RUN', now);
      else rb.target.clear();
      const before = structuredClone([...rb.target]);
      await expect(go()).rejects.toThrow(/does not name run r as its owner/);
      expect([...rb.target]).toEqual(before);
    }
    rb.target.set('REBUILD#OWNER\u0000RUN', mine);
    expect((await go()).done).toBe(true);
  });

  it('claims nothing with a table id read before the table was made again', async () => {
    await process(observe('cmdb'));
    for (const now of ['another-table-id', undefined]) {
      rb.tableId = now;
      await expect(rebuildStep(d(), { action: 'start', runId: 'r' })).rejects.toThrow(
        /is not the table run r is for: it was deleted and made again/,
      );
      expect(rb.runs.size).toBe(0);
      expect(rb.target.size).toBe(0);
    }
    // The caller that read the new id can still have the table.
    const claim = { ...CLAIM, targetTableId: 'another-table-id' };
    rb.tableId = claim.targetTableId;
    expect((await rebuildStep(d(), { action: 'start', runId: 's', claim })).done).toBe(true);
  });

  it('answers for a finished or stopped run only from the table it claimed', async () => {
    await process(observe('cmdb'));
    expect((await rebuildStep(d(), { action: 'start', runId: 'r' })).done).toBe(true);
    const ask = (action: 'start' | 'continue' | 'status') =>
      rebuildStep(d(), { action, runId: 'r' });
    const mine = owner()!;
    for (const stopped of [undefined, { phase: 'views', reason: 'x' }]) {
      if (stopped) rb.runs.set('r', { ...rb.runs.get('r'), stopped });
      for (const action of ['start', 'continue', 'status'] as const) {
        expect((await ask(action)).stopped).toEqual(stopped);
        rb.tableId = 'another-table-id';
        await expect(ask(action)).rejects.toThrow(/deleted and made again/);
        rb.tableId = CLAIM.targetTableId;
        rb.target.delete('REBUILD#OWNER\u0000RUN');
        await expect(ask(action)).rejects.toThrow(/does not name run r as its owner/);
        expect(owner()).toBeUndefined();
        rb.target.set('REBUILD#OWNER\u0000RUN', mine);
      }
    }
  });

  it('stops before it publishes under other rules than the run began with', async () => {
    await process(observe('cmdb'));
    // Cut short as the publish begins; the next invocation is of a runner deployed since.
    const getHead = rb.getHead.bind(rb);
    rb.getHead = async () => Promise.reject(new Error('cut short'));
    await expect(rebuildStep(d(), { action: 'start', runId: 'r' })).rejects.toThrow('cut short');
    rb.getHead = getHead;
    const begun = rb.runs.get('r')!;
    rb.runs.set('r', { ...begun, targetKey: '1|x|merge-1' });
    const s = await rebuildStep(d(), { action: 'continue', runId: 'r' });
    // A damaged record's own text, which could be an inventory value, is not repeated.
    for (const field of ['registryVersion', 'schemaRevision']) {
      rb.runs.set('r', { ...begun, [field]: 'web-01.example.com' });
      const damaged = await rebuildStep(d(), { action: 'continue', runId: 'r' });
      expect(damaged.stopped).toMatchObject({ phase: 'publish' });
      expect(JSON.stringify(damaged)).not.toContain('example.com');
    }
    expect(s.stopped).toMatchObject({
      phase: 'publish',
      reason: expect.stringContaining('did not begin under the rules this deployment merges under'),
    });
    expect(rb.publishes).toBe(0);
  });

  it('keeps going from a checkpoint after a failure mid-phase', async () => {
    await process(observe('cmdb'));
    const realScan = rb.scanObservations.bind(rb);
    let fail = true;
    rb.scanObservations = async (c) => {
      if (c && fail) {
        fail = false;
        throw new Error('throttled');
      }
      return realScan(c);
    };
    rb.pageSize = 1;
    await expect(rebuildStep(d(), { action: 'start', runId: 'r' })).rejects.toThrow('throttled');
    const s = await rebuildStep(d(), { action: 'continue', runId: 'r' });
    expect(s.done).toBe(true);
    expect(processingKeys.head('x').sk).toBe('HEAD');
  });
});
