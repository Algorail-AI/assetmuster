/**
 * The evidence restore's acceptance test (ADR-0018 section 9): process a synthetic deployment with
 * the real pipeline, "lose" every table, and restore from the evidence alone into fresh
 * generations, through the real control copy and the runner's two stages. Then compare every
 * projection, the observations table's hot items, decision items and to-dos, and the control
 * copy. Then each condition that must stop a restore.
 */
import { readFileSync } from 'node:fs';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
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
import { evidenceKeys } from '../src/keys.js';
import { occurrenceArchiveBody } from '../src/occurrence.js';
import { processTodo, type DecideDeps } from '../src/processing/decide.js';
import { decisionObjectKey, reviewKey, type OccurrenceId } from '../src/processing/keys.js';
import type { Decision } from '../src/processing/model.js';
import { compareInventories, type Item } from '../src/rebuild/compare.js';
import { copyControl, type AttrMap, type ControlCopyReport } from '../src/rebuild/control-copy.js';
import type { CallTimes } from '../src/rebuild/timing.js';
import {
  decisionKeyOfOccurrenceObject,
  RESERVE_MS,
  type RebuildDeps,
  type RunSummary,
  type Stage,
} from '../src/rebuild/run.js';
import { DynamoObservationStore } from '../src/store/dynamo.js';
import type { SourceRecord } from '../src/store/types.js';
import { createLogger, type Logger } from '../src/logging.js';
import { silentLog } from './fakes.js';
import { FakeProcessingStore } from './processing-fakes.js';
import {
  CLAIM,
  rebuildStep,
  FakeRestoreStore,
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
const REGISTRY_2 = '01J00000000000000000000001';
/** The restore begins here: ingestion and the worker were frozen before it. */
const CUTOFF = '2026-10-18T09:00:00.000Z';
/** A hot window that ended before the cutoff: the occurrence is archive-only. */
const EXPIRED = Math.floor(Date.parse('2026-10-18T00:00:00Z') / 1000);

const source = (sourceId: string, registryVersion = REGISTRY): SourceRecord => ({
  sourceId,
  displayName: sourceId,
  enabled: true,
  defaultObservationMode: 'snapshot',
  allowedAssetTypes: [],
  allowedFields: [],
  authoritativeFields: [],
  defaultPriority: 100,
  registryVersion,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

let store: FakeProcessingStore;
let compiled: CompiledSchema;
let deps: DecideDeps;
let ids: number;
let seq: number;
let inst: number;
let registry: string;
let revision: string;

beforeEach(() => {
  store = new FakeProcessingStore();
  compiled = store.addSchema(1, SCHEMA);
  registry = REGISTRY;
  revision = '1';
  store.pointers = { schemaRevision: '1', registryVersion: REGISTRY };
  for (const s of ['cmdb', 'hv', 'scan']) store.registrations.set(s, source(s));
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
    source(sourceId, registry),
    {
      sourceId,
      observationId: `obs-${seq}`,
      observedAt: `2026-10-17T10:${String(seq).padStart(2, '0')}:00Z`,
      assetType: 'virtual-system',
      identifiers: { 'vm-id': 'vm-0001' },
      attributes: { deviceName: 'web-01', hypervisor: 'hv-a', cpuCount: 2 },
      ...over,
    },
    { receivedAt: `2026-10-17T11:${String(seq).padStart(2, '0')}:00Z`, schemaRevision: revision },
  );
  if (!v.ok) throw new Error(JSON.stringify(v.problems));
  return v.observation!;
}

/** Ingestion's writes: hot item, to-do and occurrence object (INV-D7). */
function ingest(obs: NormalizedObservation, hotUntil?: number): OccurrenceId {
  return store.ingest(obs, `01JINST${String(++inst).padStart(19, '0')}`, hotUntil);
}

async function process(obs: NormalizedObservation, hotUntil?: number, d: DecideDeps = deps) {
  const occ = ingest(obs, hotUntil);
  expect(await processTodo(d, occ)).toBe('done');
  return occ;
}

const okey = (o: OccurrenceId) => `${o.sourceId}|${o.observationId}|${o.instance}`;
const decisionOf = (o: OccurrenceId) => store.decisions.get(okey(o))!.decision as Decision;

/** "Lose" a decision before it reached S3: its archive is gone, the tables go with the loss. */
function loseDecision(o: OccurrenceId) {
  store.decisionObjects.delete(decisionObjectKey(o));
}

// ----- The control table as DynamoDB holds it, for the real control copy

function marshal(v: unknown): AttributeValue {
  if (typeof v === 'string') return { S: v };
  if (typeof v === 'number') return { N: String(v) };
  if (typeof v === 'boolean') return { BOOL: v };
  if (v === null || v === undefined) return { NULL: true };
  if (v instanceof Set) return { SS: [...(v as Set<string>)] };
  if (Array.isArray(v)) return { L: v.map(marshal) };
  return {
    M: Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, marshal(x)]),
    ),
  };
}
function unmarshal(v: AttributeValue): unknown {
  if (v.S !== undefined) return v.S;
  if (v.N !== undefined) return Number(v.N);
  if (v.BOOL !== undefined) return v.BOOL;
  if (v.SS !== undefined) return new Set(v.SS);
  if (v.L !== undefined) return v.L.map(unmarshal);
  if (v.M !== undefined)
    return Object.fromEntries(Object.entries(v.M).map(([k, x]) => [k, unmarshal(x)]));
  return null;
}
const toItem = (m: AttrMap) =>
  Object.fromEntries(Object.entries(m).map(([k, v]) => [k, unmarshal(v)])) as Item;
const toAttrs = (i: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(i).map(([k, v]) => [k, marshal(v)])) as AttrMap;

/**
 * The control table's items now: reviews as stored, plus the configuration the fake keeps
 * structured, as stand-in items the restore never interprets.
 */
function controlSnapshot(s: FakeProcessingStore): AttrMap[] {
  const items: Record<string, unknown>[] = [];
  for (const [key, r] of s.reviews) {
    const [pk, sk] = key.split('|') as [string, string];
    items.push({ pk, sk, ...structuredClone(r) });
  }
  for (const revision of s.schemas.keys())
    items.push({ pk: 'FAKE#SCHEMA', sk: revision, document: structuredClone(SCHEMA) });
  for (const [sourceId, r] of s.registrations)
    items.push({ pk: 'FAKE#SOURCE', sk: sourceId, record: structuredClone(r) });
  if (s.pointers) items.push({ pk: 'FAKE#POINTERS', sk: '-', ...s.pointers });
  return items.map(toAttrs);
}

/**
 * The fresh tables: an empty processing fake sharing the original's evidence (the bucket
 * survives), and the restore store over it.
 */
function freshTables() {
  const fresh = new FakeProcessingStore();
  fresh.objects = store.objects;
  fresh.decisionObjects = store.decisionObjects;
  const rs = new FakeRestoreStore(fresh);
  return { fresh, rs };
}

/** The real control copy from `snapshot` into the fresh control table, then read back. */
async function copy(rs: FakeRestoreStore, snapshot: AttrMap[], runId = 'r-1') {
  const raw = new Map<string, AttrMap>();
  const k = (key: { pk: string; sk: string }) => `${key.pk}|${key.sk}`;
  const keyOf = (m: AttrMap) => ({ pk: m.pk!.S!, sk: m.sk!.S! });
  const pages = (items: AttrMap[], cursor?: AttrMap) => {
    const from = cursor ? Number(cursor.n!.N) : 0;
    const next = from + 2;
    return {
      items: items.slice(from, next),
      ...(next < items.length ? { cursor: { n: { N: String(next) } } } : {}),
    };
  };
  const report = await copyControl(
    {
      scanSource: async (c) => pages(snapshot, c),
      scanFresh: async (c) => pages([...raw.values()], c),
      putFresh: async (item) => {
        if (raw.has(k(keyOf(item)))) return 'exists';
        raw.set(k(keyOf(item)), structuredClone(item));
        return 'written';
      },
      getFresh: async (key) => raw.get(k(key)),
      decisionArchived: async (key) => store.decisionObjects.has(key),
      now: () => new Date(CUTOFF),
    },
    runId,
  );
  for (const m of raw.values()) {
    const item = toItem(m);
    if (item.pk === 'FAKE#SCHEMA') rs.fresh.addSchema(Number(item.sk), item.document as never);
    else if (item.pk === 'FAKE#SOURCE')
      rs.fresh.registrations.set(item.sk, item.record as SourceRecord);
    else if (item.pk === 'FAKE#POINTERS')
      rs.fresh.pointers = {
        schemaRevision: String(item.schemaRevision),
        registryVersion: String(item.registryVersion),
      };
    else {
      rs.controlItems.set(`${item.pk}\u0000${item.sk}`, item);
      if (item.pk.startsWith('REVIEW#')) {
        const { pk, sk, ...review } = item;
        rs.fresh.reviews.set(`${pk}|${sk}`, review);
      }
    }
  }
  return report;
}

const FRESH_OBS = 'muster-dev-observations-g2';
const FRESH_CTL = 'muster-dev-control-g2';

function stepDeps(
  rs: FakeRestoreStore,
  stage: Stage,
  shards: number,
  remaining: () => number,
  log: Logger = silentLog,
) {
  return {
    store: rs,
    log,
    now: () => new Date(CUTOFF),
    remainingMs: remaining,
    targetTable: 'muster-dev-inventory-g2',
    shards,
    sleep: async () => undefined,
    restore: { stage, observationsTable: FRESH_OBS, controlTable: FRESH_CTL, store: rs },
  } satisfies RebuildDeps;
}

/**
 * Run a restore like scripts/restore.sh: the observations stage on every shard, round after round,
 * until the run waits for the inventory stage; then the inventory stage until it is done. Returns
 * the last summary, which may be a stop.
 */
async function restore(
  rs: FakeRestoreStore,
  opts: {
    shards?: number;
    runId?: string;
    callsPerInvocation?: number;
    /** Runs between the stages: what happens while the inventory stage is deployed. */
    between?: () => void;
    log?: Logger;
  } = {},
): Promise<RunSummary> {
  const { shards = 1, runId = 'r-1', callsPerInvocation = 1_000_000 } = opts;
  let last: RunSummary | undefined;
  for (const stage of ['observations', 'inventory'] as const) {
    if (stage === 'inventory') opts.between?.();
    let next = false;
    for (let round = 0; round < 5_000 && !next; round++) {
      for (let shard = 0; shard < (rs.runs.has(runId) ? shards : 1); shard++) {
        let calls = 0;
        const d = stepDeps(
          rs,
          stage,
          shards,
          () => (calls++ < callsPerInvocation ? RESERVE_MS + 1 : 0),
          opts.log,
        );
        const action = rs.runs.has(runId) ? 'continue' : 'start';
        try {
          last = await rebuildStep(d, { action, runId, shard });
        } catch (err) {
          // A lost response: the script invokes again, and the run resumes.
          if ((err as Error).message !== 'simulated lost response') throw err;
          continue;
        }
        if (last.done || last.stopped) return last;
        if (stage === 'observations' && last.awaiting === 'inventory') {
          next = true;
          break;
        }
      }
    }
    if (!next && stage === 'observations') throw new Error('the observations stage did not end');
  }
  throw new Error(`the restore did not finish: ${JSON.stringify(last)}`);
}

/** The items a lost asset left in the original inventory: everything that names it. */
const without = (items: Item[], assetId: string) =>
  items.filter((i) => !i.pk.includes(assetId) && i.assetId !== assetId);

/** A synthetic deployment touching every path the acceptance test names. */
async function deployment() {
  // An asset reported by two sources, merged through its vm-id, with two raw spellings.
  const a1 = await process(
    observe('cmdb', { identifiers: { 'vm-id': 'vm-0001', hostname: 'web-01' } }),
  );
  await process(
    observe('hv', {
      identifiers: { 'vm-id': 'VM-0001' },
      attributes: { cpuCount: 4, hypervisor: 'hv-a' },
    }),
  );
  await process(
    observe('scan', {
      identifiers: { 'vm-id': 'vm-0002', hostname: 'db-01', 'source-native-id': 'n-1' },
      attributes: { deviceName: 'db-01', hypervisor: 'hv-a' },
    }),
  );
  // A reused key: the earlier occurrence is undecided and archive-only (its hot window ended
  // before the key was reused), the later one holds the hot slot and was decided.
  const reusedEarly = ingest(
    observe('cmdb', {
      observationId: 'obs-reused',
      identifiers: { 'vm-id': 'vm-0003' },
      attributes: { deviceName: 'app-01', hypervisor: 'hv-b' },
    }),
    EXPIRED,
  );
  const reusedLate = await process(
    observe('cmdb', {
      observationId: 'obs-reused',
      identifiers: { 'vm-id': 'vm-0003' },
      attributes: { deviceName: 'app-01', hypervisor: 'hv-b', cpuCount: 8 },
    }),
  );
  // An archive-only decided occurrence: its hot item expired after its archive was confirmed.
  const archived = await process(
    observe('hv', {
      identifiers: { 'vm-id': 'vm-0003' },
      attributes: { cpuCount: 8, hypervisor: 'hv-b' },
    }),
    EXPIRED,
  );
  store.observations.delete(`${archived.sourceId}|${archived.observationId}`);
  // A decision whose own hot window is over: no decision item comes back, only its archive.
  const coldDecision = await process(
    observe('scan', {
      identifiers: { 'vm-id': 'vm-0003' },
      attributes: { deviceName: 'app-01', hypervisor: 'hv-b' },
    }),
    undefined,
    { ...deps, observationHotDays: 0 },
  );
  // Parked: strong identifiers of two assets on one observation; its review intact.
  const parked = await process(
    observe('scan', {
      identifiers: { 'vm-id': 'vm-0001', 'source-native-id': 'n-1' },
      attributes: { deviceName: 'x', hypervisor: 'hv-a' },
    }),
  );
  // Parked, with its review missing from the control table: the restore writes it.
  const unreviewed = await process(
    observe('scan', {
      identifiers: { 'vm-id': 'vm-0003', 'source-native-id': 'n-1' },
      attributes: { deviceName: 'app-01', hypervisor: 'hv-b' },
    }),
  );
  const rk = reviewKey(decisionOf(unreviewed));
  store.reviews.delete(`${rk.pk}|${rk.sk}`);
  // A blocked asset: published as a blocked envelope.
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
  for (let n = 10; n < 13; n++)
    await process(
      observe('hv', {
        identifiers: { 'vm-id': `vm-00${n}` },
        attributes: { deviceName: `vm-${n}`, hypervisor: 'hv-a' },
      }),
    );
  // Never decided.
  const undecided = ingest(observe('cmdb', { identifiers: { 'vm-id': 'vm-0100' } }));
  // Decided but lost before reaching S3: a parked one whose open review is left behind, and one
  // that created an asset nothing else refers to.
  const lostParked = await process(
    observe('scan', {
      identifiers: { 'vm-id': 'vm-0009', 'source-native-id': 'n-1' },
      attributes: { deviceName: 'y', hypervisor: 'hv-c' },
    }),
  );
  const lostNew = await process(
    observe('hv', {
      identifiers: { 'vm-id': 'vm-0200' },
      attributes: { deviceName: 'lost', hypervisor: 'hv-d' },
    }),
  );
  const lostAsset = (decisionOf(lostNew) as { assetId: string }).assetId;
  expect(decisionOf(lostParked).kind).toBe('parked');
  expect(decisionOf(parked).kind).toBe('parked');
  expect(decisionOf(unreviewed).kind).toBe('parked');
  return {
    a1,
    reusedEarly,
    reusedLate,
    archived,
    coldDecision,
    parked,
    unreviewed,
    undecided,
    lostParked,
    lostNew,
    lostAsset,
  };
}

describe('evidence restore: acceptance', () => {
  it('restores every table of a synthetic deployment from the evidence alone', async () => {
    const d = await deployment();
    // What the original held before the loss, to compare with.
    const original = {
      inventory: without(inventoryItems(store), d.lostAsset),
      observations: structuredClone([...store.observations]),
      todos: new Set(store.todos.keys()),
      decisions: new Map(store.decisions),
      reviews: new Map(store.reviews),
    };
    loseDecision(d.lostParked);
    loseDecision(d.lostNew);
    const snapshot = controlSnapshot(store);

    const { fresh, rs } = freshTables();
    const copied = await copy(rs, snapshot);
    rs.loseNextWrite = true;
    const s = await restore(rs, { shards: 4 });
    expect(s.stopped).toBeUndefined();
    expect(s.done).toBe(true);
    expect(s.mode).toBe('restore');

    // ----- Projections: equal to the original's, without the asset only a lost decision made.
    const cmp = compareInventories(original.inventory, rs.targetItems(), { restore: true });
    expect(cmp.differences).toEqual([]);
    expect(cmp.equal).toBe(true);
    expect(
      tableProblems(rs.targetItems(), [...rs.runs.values()][0] as never, compiled),
    ).toMatchObject({
      problems: [],
    });
    // History is not evidence: none is carried over, and each asset's history starts at the
    // restore, with what it holds now.
    expect(cmp.history.notCarried).toBeGreaterThan(0);
    expect(cmp.history.copied).toBe(0);
    const own = rs.targetItems().filter((i) => i.pk.startsWith('CHANGE#'));
    expect(own.every((i) => i.kind === 'restore' && i.mergeGen === 1 && !i.created)).toBe(true);
    expect(own.some((i) => (i.fields as unknown[]).length > 0)).toBe(true);
    expect(cmp.items.new).toBeGreaterThan(40);

    // ----- Hot items: exactly the original's, each written as ingestion wrote it, archived.
    expect(structuredClone([...fresh.observations]).sort()).toEqual(original.observations.sort());
    const hot = rs.observationItems.get(`SRC#${d.a1.sourceId}\u0000OBS#${d.a1.observationId}`)!;
    expect(hot).toMatchObject({
      sourceId: d.a1.sourceId,
      observationId: d.a1.observationId,
      instance: d.a1.instance,
      archivedAt: CUTOFF,
      ttl: hot.hotUntil,
    });
    expect(hot.archivePending).toBeUndefined();

    // ----- To-dos: the original's, plus the lost decisions' occurrences, decided again later.
    expect(new Set(fresh.todos.keys())).toEqual(
      new Set([...original.todos, okey(d.lostParked), okey(d.lostNew)]),
    );
    expect(fresh.todos.has(okey(d.reusedEarly))).toBe(true);
    expect(fresh.todos.has(okey(d.undecided))).toBe(true);

    // ----- Decision items: every decision still hot, exactly as committed; none lost or cold.
    const expected = new Map(original.decisions);
    for (const o of [d.lostParked, d.lostNew, d.coldDecision]) expected.delete(okey(o));
    expect(new Set(fresh.decisions.keys())).toEqual(new Set(expected.keys()));
    for (const [key, item] of expected)
      expect(fresh.decisions.get(key)!.decision, key).toEqual(item.decision);

    // ----- Control: copied unchanged, the lost decision's open review set aside, the missing
    // review written in the worker's own item shape.
    expect(copied).toMatchObject({ setAsideCount: 1 });
    const lostReview = reviewKey({
      ...d.lostParked,
      receivedAt: decisionOf(d.lostParked).receivedAt,
    });
    expect(copied.setAside).toEqual([
      expect.objectContaining({ pk: lostReview.pk, sk: lostReview.sk }),
    ]);
    expect(fresh.reviews.has(`${lostReview.pk}|${lostReview.sk}`)).toBe(false);
    const written = decisionOf(d.unreviewed);
    const wk = reviewKey(written);
    expect(rs.controlItems.get(`${wk.pk}\u0000${wk.sk}`)).toEqual({
      pk: wk.pk,
      sk: wk.sk,
      kind: 'review',
      reviewId: wk.reviewId,
      status: 'open',
      createdAt: written.decidedAt,
      updatedAt: written.decidedAt,
      occurrence: { ...d.unreviewed, receivedAt: written.receivedAt },
      parked: written.kind === 'parked' ? written.parked : undefined,
    });
    for (const [key, r] of original.reviews)
      if (key !== `${lostReview.pk}|${lostReview.sk}`) expect(fresh.reviews.get(key)).toEqual(r);

    expect(s.counts).toMatchObject({
      occurrences: 16,
      decisions: 12,
      undecided: 4,
      parked: 2,
      reviewsWritten: 1,
      blocked: 1,
    });
    // The lost response's page was done again; each repeated write found its own item.
    expect(s.counts.alreadyWritten).toBeGreaterThanOrEqual(1);
    expect(s.counts.decisionsListed).toBe(12);
    // Every occurrence ends with exactly one of a decision or a to-do.
    expect(s.counts.decisions! + s.counts.undecided!).toBe(s.counts.occurrences);
  });

  it('gives the same result when every invocation runs out of time almost at once', async () => {
    const d = await deployment();
    const inventory = without(inventoryItems(store), d.lostAsset);
    loseDecision(d.lostParked);
    loseDecision(d.lostNew);
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const s = await restore(rs, { shards: 3, callsPerInvocation: 4 });
    expect(s.done).toBe(true);
    expect(compareInventories(inventory, rs.targetItems(), { restore: true }).equal).toBe(true);
  });

  it('decides a lost decision again after the restore; an asset only it made gets a new id', async () => {
    const d = await deployment();
    const lostId = d.lostAsset;
    loseDecision(d.lostNew);
    const { fresh, rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    expect((await restore(rs)).done).toBe(true);
    // After the switch the worker runs on the fresh tables. The fake keeps the inventory beside
    // the other tables, so it takes the original's inventory without the lost asset, which the
    // restored inventory was just shown to equal.
    expect(
      compareInventories(without(inventoryItems(store), lostId), rs.targetItems(), {
        restore: true,
      }).equal,
    ).toBe(true);
    for (const name of [
      'heads',
      'ledger',
      'claims',
      'guards',
      'lookups',
      'typeListings',
      'views',
      'current',
      'fieldIndex',
      'pending',
    ] as const)
      (fresh as unknown as Record<string, unknown>)[name] = structuredClone(store[name]);
    fresh.heads.delete(lostId);
    fresh.current.delete(lostId);
    fresh.views.delete(lostId);
    fresh.pending.delete(lostId);
    for (const [key] of fresh.ledger) if (key.startsWith(`${lostId}|`)) fresh.ledger.delete(key);
    for (const [key, c] of fresh.claims) if (c.assetId === lostId) fresh.claims.delete(key);
    for (const ids of fresh.typeListings.values()) ids.delete(lostId);
    for (const [key, i] of fresh.fieldIndex) if (i.assetId === lostId) fresh.fieldIndex.delete(key);

    expect(
      await processTodo({ ...deps, store: fresh, now: () => new Date(CUTOFF) }, d.lostNew),
    ).toBe('done');
    const again = fresh.decisions.get(okey(d.lostNew))!.decision as Decision;
    expect(again.kind).toBe('assigned');
    expect((again as { assetId: string }).assetId).not.toBe(lostId);
    expect(fresh.todos.has(okey(d.lostNew))).toBe(false);
  });

  it('copies from a recovery point: reviews made since are written from their decisions', async () => {
    await process(observe('cmdb', { identifiers: { 'vm-id': 'vm-0001' } }));
    await process(
      observe('scan', { identifiers: { 'vm-id': 'vm-0002', 'source-native-id': 'n-1' } }),
    );
    // An open review left by a decision that was later lost, in both the recovered and the
    // intact control table.
    const lost = await process(
      observe('scan', { identifiers: { 'vm-id': 'vm-0001', 'source-native-id': 'n-1' } }),
    );
    const recovered = controlSnapshot(store);
    // Parked after the recovery point: its review is not in the recovered copy.
    const later = await process(
      observe('scan', {
        observationId: 'later',
        identifiers: { 'vm-id': 'vm-0001', 'source-native-id': 'n-1' },
      }),
    );
    expect(decisionOf(later).kind).toBe('parked');
    loseDecision(lost);
    const lostKey = reviewKey(decisionOf(lost));
    const laterKey = reviewKey(decisionOf(later));

    for (const [name, snapshot] of [
      ['recovered', recovered],
      ['intact', controlSnapshot(store)],
    ] as const) {
      const { fresh, rs } = freshTables();
      const report = await copy(rs, snapshot);
      const s = await restore(rs);
      expect(s.done, name).toBe(true);
      expect(
        report.setAside.map((x) => x.sk),
        name,
      ).toEqual([lostKey.sk]);
      expect(fresh.reviews.has(`${lostKey.pk}|${lostKey.sk}`), name).toBe(false);
      expect(fresh.reviews.has(`${laterKey.pk}|${laterKey.sk}`), name).toBe(true);
      expect(s.counts.reviewsWritten ?? 0, name).toBe(name === 'recovered' ? 1 : 0);
      expect(fresh.todos.has(okey(lost)), name).toBe(true);
    }
  });

  it('refuses a resubmitted observation after the restore as a duplicate', async () => {
    const obs = observe('cmdb');
    await process(obs);
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    expect((await restore(rs)).done).toBe(true);
    // Ingestion's own DynamoDB store, over the restored items: its key is the restored item's.
    const doc = {
      async send(cmd: { input: { TransactItems: { Put: { Item: Item } }[] } }) {
        const item = cmd.input.TransactItems[0]!.Put.Item;
        if (await rs.getObservationsItem(item))
          throw Object.assign(new Error('cancelled'), {
            name: 'TransactionCanceledException',
            CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
          });
        return {};
      },
    };
    const ingestion = new DynamoObservationStore(
      doc as unknown as DynamoDBDocumentClient,
      FRESH_OBS,
    );
    const housekeeping = {
      instance: '01JINSTNEW0000000000000000',
      archivePending: 'A0',
      hotUntil: 1,
    };
    expect(await ingestion.putObservation(obs, housekeeping)).toBe('duplicate');
    expect(await ingestion.putObservation({ ...obs, observationId: 'new' }, housekeeping)).toBe(
      'created',
    );
  });
});

describe('evidence restore: stops', () => {
  async function stopsWith(rs: FakeRestoreStore, pattern: RegExp, shards = 1) {
    const s = await restore(rs, { shards });
    expect(s.stopped?.reason).toMatch(pattern);
    return s;
  }

  it('stops when the control copy is behind the evidence', async () => {
    await process(observe('cmdb'));
    const old = controlSnapshot(store);
    // The registry moves on and new evidence names the new version.
    registry = REGISTRY_2;
    for (const s of ['cmdb', 'hv', 'scan']) store.registrations.set(s, source(s, REGISTRY_2));
    store.pointers = { schemaRevision: '1', registryVersion: REGISTRY_2 };
    await process(observe('hv', { identifiers: { 'vm-id': 'vm-0007' } }));
    const { rs } = freshTables();
    await copy(rs, old);
    await stopsWith(rs, /choose a later recovery point/);
  });

  it('stops when the active schema in the control copy is behind the evidence', async () => {
    await process(observe('cmdb'));
    // Revision 2 is active and evidence names it, but the copy's pointer still names revision 1.
    store.addSchema(2, SCHEMA);
    store.pointers = { schemaRevision: '2', registryVersion: REGISTRY };
    revision = '2';
    ingest(observe('hv', { identifiers: { 'vm-id': 'vm-0007' } }));
    store.pointers = { schemaRevision: '1', registryVersion: REGISTRY };
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    await stopsWith(
      rs,
      /active schema is revision 1, before revision 2 .* choose a later recovery point/,
    );
  });

  it('stops on a tampered occurrence object, and on one at the wrong key', async () => {
    const occ = await process(observe('cmdb'));
    const key = [...store.objects.keys()][0]!;
    const body = store.objects.get(key)!;
    store.objects.set(key, body.replace('web-01', 'web-99'));
    let fresh = freshTables();
    await copy(fresh.rs, controlSnapshot(store));
    await stopsWith(fresh.rs, /does not match its decision's digest/);

    store.objects.delete(key);
    store.objects.set(
      evidenceKeys.occurrence(
        occ.sourceId,
        '2026-10-16T11:59:00.000000000Z',
        occ.observationId,
        occ.instance,
      ),
      body,
    );
    fresh = freshTables();
    await copy(fresh.rs, controlSnapshot(store));
    await stopsWith(fresh.rs, /holds an occurrence of another key/);
  });

  it('stops on an occurrence object that fails validation', async () => {
    const obs = observe('cmdb');
    const occ = ingest(obs);
    const key = evidenceKeys.occurrence(
      occ.sourceId,
      obs.receivedAt,
      occ.observationId,
      occ.instance,
    );
    store.objects.set(
      key,
      occurrenceArchiveBody({
        observation: { ...obs, schemaRevision: '7' },
        instance: occ.instance,
        receivedAt: obs.receivedAt,
        hotUntil: 1_900_000_000,
      }),
    );
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    await stopsWith(rs, /unusable: schema revision 7 does not exist/);
  });

  it('saves and logs a fixed reason for an occurrence object that is not JSON or names no real schema revision', async () => {
    const CANARY = 'CANARY-stored-text-9Kp';
    const lines: string[] = [];
    const log = createLogger({ service: 'rebuild' }, (l) => lines.push(l));
    const obs = observe('cmdb');
    const occ = ingest(obs);
    const key = evidenceKeys.occurrence(
      occ.sourceId,
      obs.receivedAt,
      occ.observationId,
      occ.instance,
    );
    const body = store.objects.get(key)!;
    const reasons: string[] = [];
    for (const [damaged, reason] of [
      [`{"note":${CANARY}}`, /unusable: .*not valid JSON\./],
      [
        body.replace('"schemaRevision":"1"', `"schemaRevision":"${CANARY}"`),
        /unusable: .*invalid schema revision\./,
      ],
    ] as const) {
      store.objects.set(key, damaged);
      const { rs } = freshTables();
      await copy(rs, controlSnapshot(store));
      const s = await restore(rs, { log });
      expect(s.stopped?.reason).toMatch(reason);
      reasons.push(String(s.stopped?.reason));
    }
    expect(reasons.join('\n')).not.toContain(CANARY);
    expect(lines.join('\n')).not.toContain(CANARY);
  });

  it('stops on an occurrence object that names no occurrence, or a malformed receivedAt', async () => {
    const obs = observe('cmdb');
    const occ = ingest(obs);
    const key = evidenceKeys.occurrence(
      occ.sourceId,
      obs.receivedAt,
      occ.observationId,
      occ.instance,
    );
    for (const [body, pattern] of [
      [
        { format: 2, observation: obs, receivedAt: obs.receivedAt, hotUntil: 1 },
        /does not name its occurrence/,
      ],
      [
        {
          format: 2,
          observation: obs,
          instance: occ.instance,
          receivedAt: '2026-10-17',
          hotUntil: 1,
        },
        /receivedAt that is not canonical/,
      ],
    ] as const) {
      store.objects.set(key, canonicalJson(body));
      const { rs } = freshTables();
      await copy(rs, controlSnapshot(store));
      await stopsWith(rs, pattern);
    }
  });

  it('stops on a decision object without its occurrence', async () => {
    const occ = await process(observe('cmdb'));
    store.objects.clear();
    expect(store.decisionObjects.has(decisionObjectKey(occ))).toBe(true);
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    await stopsWith(rs, /1 decision archives are listed but 0 were found/, 2);
  });

  it('saves and logs an occurrence object that fails its frozen rules by field, identifier type and reference only', async () => {
    const VALUE = 'CANARY-stored-value-8Ru';
    const IDENT = 'canary_ident_5mw!';
    const lines: string[] = [];
    const log = createLogger({ service: 'rebuild' }, (l) => lines.push(l));
    const obs = observe('cmdb', { identifiers: { 'vm-id': 'vm-0001', hostname: 'web-01' } });
    const occ = ingest(obs);
    const key = evidenceKeys.occurrence(
      occ.sourceId,
      obs.receivedAt,
      occ.observationId,
      occ.instance,
    );
    const archived = (observation: NormalizedObservation) =>
      occurrenceArchiveBody({
        observation,
        instance: occ.instance,
        receivedAt: obs.receivedAt,
        hotUntil: 1_900_000_000,
      });
    const summaries: unknown[] = [];
    for (const [observation, reason] of [
      [
        { ...obs, attributes: { ...obs.attributes, environment: VALUE } },
        /^an occurrence archive \(ref [0-9a-f]{16}\) is unusable: attribute environment holds a value its field does not allow\./,
      ],
      [
        {
          ...obs,
          identifiers: obs.identifiers.map((i) =>
            i.type === 'hostname'
              ? { ...i, value: IDENT, normalized: normalize('hostname', IDENT) }
              : i,
          ),
        },
        /^an occurrence archive \(ref [0-9a-f]{16}\) is unusable: identifier hostname fails its type's checks\./,
      ],
    ] as const) {
      store.objects.set(key, archived(observation as NormalizedObservation));
      const { rs } = freshTables();
      await copy(rs, controlSnapshot(store));
      const s = await restore(rs, { log });
      expect(s.stopped?.reason).toMatch(reason);
      summaries.push(s, [...rs.runs.values()]);
    }
    const everything = JSON.stringify([summaries, lines]);
    for (const secret of [VALUE, 'canary_ident', 'staging', occ.observationId])
      expect(everything).not.toContain(secret);
  });

  it('stops when a key already holds different content, and when two occurrences claim one hot slot', async () => {
    const obs = observe('cmdb');
    const occ = await process(obs);
    let t = freshTables();
    await copy(t.rs, controlSnapshot(store));
    await t.rs.putObservationsItem(
      { pk: `TODO#cmdb#${occ.observationId}`, sk: occ.instance, receivedAt: 'x' },
      occ,
    );
    await t.rs.putObservationsItem(
      { pk: `SRC#cmdb`, sk: `OBS#${occ.observationId}`, other: true },
      occ,
    );
    // Named by reference only: the key holds the source and observation ids.
    await stopsWith(t.rs, /^an item \(ref [0-9a-f]{16}\) already holds different content$/);
    expect(JSON.stringify([...t.rs.runs.values()])).not.toContain(`OBS#${occ.observationId}`);

    // The same key reused while the earlier occurrence was still hot: impossible in operation.
    ingest({ ...obs, receivedAt: '2026-10-17T11:58:00.000000000Z' });
    t = freshTables();
    await copy(t.rs, controlSnapshot(store));
    await stopsWith(t.rs, /already holds different content/);
  });

  it('stops when the evidence holds an occurrence received after the restore began', async () => {
    ingest(observe('cmdb', {}), undefined);
    const late = observe('hv');
    store.ingest(
      { ...late, receivedAt: '2026-10-18T10:00:00.000000000Z' },
      '01JINSTLATE000000000000000',
    );
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    await stopsWith(rs, /received after the restore began/);
  });

  it('verifies by membership: a missing restored to-do is not hidden by one ingested since', async () => {
    const occ = ingest(observe('cmdb'));
    await process(observe('hv', { identifiers: { 'vm-id': 'vm-0007' } }));
    const { fresh, rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const s = await restore(rs, {
      between: () => {
        // The restored to-do goes missing; ingestion, back on, adds another occurrence's.
        fresh.todos.delete(okey(occ));
        fresh.todos.set('cmdb|new|01JINSTNEW0000000000000000', '2026-10-18T10:00:00.000000000Z');
      },
    });
    expect(s.stopped?.reason).toMatch(
      /1 to-dos were written but 0 received before the restore are there/,
    );
  });

  it('checks each restored to-do against the evidence, so a planted one does not count', async () => {
    const occ = ingest(observe('cmdb'));
    const { fresh, rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const s = await restore(rs, {
      between: () => {
        fresh.todos.delete(okey(occ));
        fresh.todos.set(
          'cmdb|planted|01JINSTPLANT00000000000000',
          '2026-10-17T11:59:00.000000000Z',
        );
      },
    });
    expect(s.stopped?.reason).toMatch(
      /^a to-do \(ref [0-9a-f]{16}\) has an occurrence archive \(ref [0-9a-f]{16}\) that is missing$/,
    );
    expect(s.stopped?.reason).not.toContain('planted');
  });

  it('refuses a to-do moved back past the cutoff in place of a restored one', async () => {
    const occ = ingest(observe('cmdb'));
    const { fresh, rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const s = await restore(rs, {
      between: () => {
        // Ingested after the cutoff on the same day, its to-do's receivedAt then backdated.
        fresh.todos.delete(okey(occ));
        const late = { ...observe('hv'), receivedAt: '2026-10-18T10:00:00.000000000Z' };
        const o = fresh.ingest(late, '01JINSTLATE000000000000000');
        fresh.todos.set(okey(o), '2026-10-18T08:00:00.000000000Z');
      },
    });
    expect(s.stopped?.reason).toMatch(/receivedAt differs from its occurrence archive/);
  });

  it('accepts a decision item that expired between the stages, and to-dos ingested since', async () => {
    const decided = await process(observe('cmdb'));
    const { fresh, rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const s = await restore(rs, {
      between: () => {
        // TTL removed the decision item; its decision is in S3.
        fresh.decisions.delete(okey(decided));
        fresh.todos.set('cmdb|new|01JINSTNEW0000000000000000', '2026-10-18T10:00:00.000000000Z');
      },
    });
    expect(s.done).toBe(true);
    expect(s.counts).toMatchObject({ decisionItems: 1, newTodos: 1 });
    expect(s.counts.verifiedTodos ?? 0).toBe(0);
    expect(s.counts.verifiedDecisionItems ?? 0).toBe(0);
  });

  it('reads each occurrence and its decision at once, and still checks the occurrence first', async () => {
    await deployment();
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const events: string[] = [];
    const realRead = rs.readObject.bind(rs);
    rs.readObject = async (key) => {
      events.push(`start ${key}`);
      await new Promise((r) => setTimeout(r, 0));
      const r = await realRead(key);
      events.push(`end ${key}`);
      return r;
    };
    const s = await restore(rs);
    expect(s.done).toBe(true);
    let paired = 0;
    for (const e of events) {
      if (!e.startsWith('start observations/')) continue;
      const objectKey = e.slice('start '.length);
      const decisionKey = decisionKeyOfOccurrenceObject(objectKey)!;
      const decisionStart = events.indexOf(`start ${decisionKey}`);
      // The evidence pass's own read of the pair; later phases read them apart.
      if (decisionStart >= 0 && decisionStart < events.indexOf(`end ${objectKey}`)) paired++;
    }
    expect(paired).toBeGreaterThan(0);
  });

  it('stops on an unusable occurrence even when its decision read fails meanwhile', async () => {
    const occ = await process(observe('cmdb'));
    const key = [...store.objects.keys()].find((k) => k.startsWith('observations/'))!;
    store.objects.set(key, store.objects.get(key)!.replace('"instance"', '"instancx"'));
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const realRead = rs.readObject.bind(rs);
    rs.readObject = async (k) => {
      if (k === decisionObjectKey(occ)) throw new Error('throttled');
      return realRead(k);
    };
    // The occurrence's stop is reported; the decision's failure is neither thrown nor left unhandled.
    await stopsWith(rs, /occurrence archive .* is unusable/);
  });

  it('keeps the decision read of a failed attempt in the profile, with the occurrence read', async () => {
    await deployment();
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const realRead = rs.readObject.bind(rs);
    let reads = 0;
    let failed = false;
    let slow: string | undefined;
    rs.readObject = async (key) => {
      reads++;
      if (!slow && key.startsWith('decisions/auto/')) {
        // The first decision read is still out, the last to end, when its occurrence read fails.
        slow = key;
        await new Promise((r) => setTimeout(r, 50));
      } else if (!failed && decisionKeyOfOccurrenceObject(key) === slow) {
        failed = true;
        throw new Error('simulated lost response');
      }
      return realRead(key);
    };
    const s = await restore(rs);
    expect(failed).toBe(true);
    expect(s.done).toBe(true);
    const calls = rs.runs.get('r-1')?.calls as Record<string, CallTimes>;
    const counted = Object.values(calls).reduce((a, p) => a + (p.readObject?.n ?? 0), 0);
    expect(counted).toBe(reads);
  });

  it('stops before anything is written when the control table was not copied', async () => {
    await process(observe('cmdb'));
    const { fresh, rs } = freshTables();
    const start = () =>
      rebuildStep(
        stepDeps(rs, 'observations', 1, () => RESERVE_MS + 1),
        { action: 'start', runId: 'r-1' },
      );
    await expect(start()).rejects.toThrow(/holds no finished control copy for run r-1/);
    expect(rs.writes).toBe(0);
    expect(rs.runs.size).toBe(0);
    expect(rs.shardStates.size).toBe(0);
    expect(fresh.todos.size).toBe(0);
    // Nothing is in the copy's way: it is made, and the same run then starts.
    await copy(rs, controlSnapshot(store));
    expect(await start()).toMatchObject({ phase: 'identity', awaiting: 'inventory' });
  });
});

describe('evidence restore: stages and binding', () => {
  it('runs each stage only in its own deployment', async () => {
    await process(observe('cmdb'));
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const d = (stage: Stage, remaining = RESERVE_MS + 1) => stepDeps(rs, stage, 1, () => remaining);
    await expect(rebuildStep(d('inventory'), { action: 'start', runId: 'r-1' })).rejects.toThrow(
      /started by a runner deployed in its observations stage/,
    );
    // Started, then an inventory-stage runner deployed too early does nothing.
    await rebuildStep(d('observations', 0), { action: 'start', runId: 'r-1' });
    const early = await rebuildStep(d('inventory'), { action: 'continue', runId: 'r-1' });
    expect(early).toMatchObject({ phase: 'config', awaiting: 'observations' });
    expect(rs.writes).toBe(0);
    // The observations stage ends by waiting for the inventory stage, writing no inventory.
    const done = await rebuildStep(d('observations'), { action: 'continue', runId: 'r-1' });
    expect(done).toMatchObject({ phase: 'identity', awaiting: 'inventory' });
    expect(done.shardFinished).toBeUndefined();
    expect(rs.targetItems()).toEqual([]);
    const again = await rebuildStep(d('observations'), { action: 'continue', runId: 'r-1' });
    expect(again).toMatchObject({ phase: 'identity', awaiting: 'inventory' });
    const status = await rebuildStep(d('observations'), { action: 'status', runId: 'r-1' });
    expect(status.awaiting).toBe('inventory');
    const fin = await rebuildStep(d('inventory'), { action: 'continue', runId: 'r-1' });
    expect(fin).toMatchObject({ done: true, phase: 'done' });
    expect(fin.awaiting).toBeUndefined();
  });

  it('claims the target in the inventory stage only, once, whichever shard comes first', async () => {
    await process(observe('cmdb'));
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const d = (stage: Stage, remaining = RESERVE_MS + 1) => ({
      ...stepDeps(rs, stage, 1, () => remaining),
      sleep: async () => undefined,
    });
    await rebuildStep(d('observations'), { action: 'start', runId: 'r-1' });
    expect(rs.runs.get('r-1')).toMatchObject({ claimed: false, phase: 'identity' });
    expect(await rs.getOwner()).toBeUndefined();
    const go = (action: 'continue' | 'status' = 'continue') =>
      rebuildStep(d('inventory'), { action, runId: 'r-1' });
    // A status changes nothing.
    await go('status');
    expect(rs.runs.get('r-1')).toMatchObject({ claimed: false });
    // Another run holds the table.
    const theirs = { pk: 'REBUILD#OWNER', sk: 'RUN', runId: 'other', ...CLAIM };
    rs.target.set('REBUILD#OWNER\u0000RUN', theirs);
    await expect(go()).rejects.toThrow(/cannot claim .* belongs to another run/);
    expect(rs.targetItems()).toEqual([theirs]);
    rs.target.clear();
    // Nor is a table made again since the run began.
    rs.tableId = 'another-table-id';
    await expect(go()).rejects.toThrow(/deleted and made again/);
    expect(rs.runs.get('r-1')).toMatchObject({ claimed: false });
    expect(rs.targetItems()).toEqual([]);
    rs.tableId = CLAIM.targetTableId;
    // Two shards at once: the loser finds the table claimed for its own run, and goes on.
    const claimRun = rs.claimRun.bind(rs);
    let contended = 0;
    rs.claimRun = async (...a) => {
      if (contended++ < 2) return 'contended';
      await claimRun(...a);
      return 'conflict';
    };
    const s = await go();
    expect(contended).toBe(3);
    expect(s.done).toBe(true);
    expect(await rs.getOwner()).toMatchObject({ runId: 'r-1', ...CLAIM });
  });

  it('settles a claim whose answer was lost, and gives up on one that never lands', async () => {
    await process(observe('cmdb'));
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const d = (stage: Stage) => ({
      ...stepDeps(rs, stage, 1, () => RESERVE_MS + 1),
      sleep: async () => undefined,
    });
    await rebuildStep(d('observations'), { action: 'start', runId: 'r-1' });
    const go = () => rebuildStep(d('inventory'), { action: 'continue', runId: 'r-1' });
    const claimRun = rs.claimRun.bind(rs);
    let tries = 0;
    rs.claimRun = async () => (tries++, 'contended');
    await expect(go()).rejects.toThrow(/kept meeting other claims/);
    expect(tries).toBe(6);
    // Made again between two attempts: the next one claims nothing.
    tries = 0;
    rs.claimRun = async () => {
      tries++;
      rs.tableId = 'another-table-id';
      return 'contended';
    };
    await expect(go()).rejects.toThrow(/deleted and made again/);
    expect(tries).toBe(1);
    expect(rs.targetItems()).toEqual([]);
    rs.tableId = CLAIM.targetTableId;
    rs.claimRun = async () => Promise.reject(new Error('denied'));
    await expect(go()).rejects.toThrow('denied');
    rs.claimRun = claimRun;
    rs.loseNextClaim = true;
    expect((await go()).done).toBe(true);
  });

  it('binds a run to its mode and to its fresh tables', async () => {
    await process(observe('cmdb'));
    const { rs } = freshTables();
    await copy(rs, controlSnapshot(store));
    const d = stepDeps(rs, 'observations', 1, () => 0);
    await rebuildStep(d, { action: 'start', runId: 'r-1' });
    const repair: RebuildDeps = { ...d };
    delete repair.restore;
    await expect(rebuildStep(repair, { action: 'continue', runId: 'r-1' })).rejects.toThrow(
      /is a restore, but this runner is a repair/,
    );
    await expect(
      rebuildStep(
        { ...d, restore: { ...d.restore, controlTable: 'muster-dev-control-g3' } },
        { action: 'continue', runId: 'r-1' },
      ),
    ).rejects.toThrow(/restores into .* but this deployment's are/);
    // A repair run cannot be continued by a restore runner.
    await rebuildStep(repair, { action: 'start', runId: 'r-2' });
    await expect(rebuildStep(d, { action: 'continue', runId: 'r-2' })).rejects.toThrow(
      /is a repair, but this runner is a restore/,
    );
  });
});

describe('control copy', () => {
  const item = (pk: string, sk: string, extra: Record<string, unknown> = {}) =>
    toAttrs({ pk, sk, ...extra });

  function ports(
    source: AttrMap[],
    fresh = new Map<string, AttrMap>(),
    archived = new Set<string>(),
  ) {
    const k = (m: { pk: string; sk: string }) => `${m.pk}|${m.sk}`;
    const keyOf = (m: AttrMap) => ({ pk: m.pk!.S!, sk: m.sk!.S! });
    return {
      fresh,
      ports: {
        scanSource: async () => ({ items: source }),
        scanFresh: async () => ({ items: [...fresh.values()] }),
        putFresh: async (m: AttrMap) => {
          if (fresh.has(k(keyOf(m)))) return 'exists' as const;
          fresh.set(k(keyOf(m)), m);
          return 'written' as const;
        },
        getFresh: async (key: { pk: string; sk: string }) => fresh.get(k(key)),
        decisionArchived: async (key: string) => archived.has(key),
        now: () => new Date(CUTOFF),
      },
    };
  }

  it('copies every type of attribute unchanged, and repeats nothing once done', async () => {
    const odd: AttrMap = {
      pk: { S: 'SOURCE#a' },
      sk: { S: 'V' },
      n: { N: '1.50' },
      b: { B: new Uint8Array([1, 2]) },
      ss: { SS: ['b', 'a'] },
      ns: { NS: ['2', '1'] },
      bs: { BS: [new Uint8Array([2]), new Uint8Array([1])] },
      nul: { NULL: true },
      l: { L: [{ BOOL: false }] },
    };
    const { fresh, ports: p } = ports([odd, item('REVIEW#2026-10', 'x', { status: 'closed' })]);
    const r = await copyControl(p, 'r-1');
    expect(r).toMatchObject({ copied: 2, alreadyCopied: 0, setAsideCount: 0 });
    expect(fresh.get('SOURCE#a|V')).toBe(odd);
    const again: ControlCopyReport = await copyControl(p, 'r-1');
    expect(again).toEqual(r);
  });

  it('writes nothing into a table that is not empty, such as a live or retained one', async () => {
    const a = item('SOURCE#a', 'V', { x: 1 });
    const live = ports([a, item('SOURCE#b', 'V')]);
    live.fresh.set('SCHEMA|ACTIVE', item('SCHEMA', 'ACTIVE'));
    await expect(copyControl(live.ports, 'r-1')).rejects.toThrow(/fresh table is not empty/);
    expect([...live.fresh.keys()]).toEqual(['SCHEMA|ACTIVE']);
  });

  it('resumes after a partial copy, and refuses anything it did not copy itself', async () => {
    const a = item('SOURCE#a', 'V', { x: 1 });
    // An interrupted copy of this run: its started marker and some items are there.
    const started = (m: Map<string, AttrMap>) =>
      m.set('REBUILD#r-1|CONTROLCOPY-STARTED', item('REBUILD#r-1', 'CONTROLCOPY-STARTED'));
    const t = ports([a, item('SOURCE#b', 'V')]);
    started(t.fresh).set('SOURCE#a|V', a);
    expect(await copyControl(t.ports, 'r-1')).toMatchObject({ copied: 2, alreadyCopied: 1 });

    const changed = ports([a]);
    started(changed.fresh).set('SOURCE#a|V', item('SOURCE#a', 'V', { x: 2 }));
    await expect(copyControl(changed.ports, 'r-1')).rejects.toThrow(/with other content/);

    const extra = ports([a]);
    started(extra.fresh).set('SOURCE#z|V', item('SOURCE#z', 'V'));
    await expect(copyControl(extra.ports, 'r-1')).rejects.toThrow(/not in the source/);

    const own = ports([item('REBUILD#r-1', 'RUN')]);
    await expect(copyControl(own.ports, 'r-1')).rejects.toThrow(/already holds items of run r-1/);

    await expect(copyControl(ports([toAttrs({ pk: 'x' } as never)]).ports, 'r-1')).rejects.toThrow(
      /no string key/,
    );
  });

  it("leaves an earlier restore's copy markers behind, and keeps its run record", async () => {
    const t = ports([
      item('REBUILD#old', 'RUN', { phase: 'done' }),
      item('REBUILD#old', 'CONTROLCOPY', { report: '{}' }),
      item('REBUILD#old', 'CONTROLCOPY-STARTED'),
    ]);
    expect(await copyControl(t.ports, 'r-1')).toMatchObject({ copied: 1, setAsideCount: 0 });
    expect([...t.fresh.keys()].sort()).toEqual([
      'REBUILD#old|RUN',
      'REBUILD#r-1|CONTROLCOPY',
      'REBUILD#r-1|CONTROLCOPY-STARTED',
    ]);
  });

  it('sets aside open reviews without a decision archive, or naming no occurrence', async () => {
    const occurrence = { sourceId: 's', observationId: 'o', instance: 'i' };
    const kept = { sourceId: 's', observationId: 'k', instance: 'i' };
    const t = ports(
      [
        item('REVIEW#2026-10', 'lost', { status: 'open', occurrence }),
        item('REVIEW#2026-10', 'kept', { status: 'open', occurrence: kept }),
        item('REVIEW#2026-10', 'none', { status: 'open' }),
        item('REVIEW#2026-10', 'closed', { status: 'closed', occurrence }),
      ],
      new Map(),
      new Set([decisionObjectKey(kept)]),
    );
    const r = await copyControl(t.ports, 'r-1');
    expect(r).toMatchObject({ copied: 2, setAsideCount: 2 });
    expect(r.setAside.map((x) => [x.sk, x.reason])).toEqual([
      ['lost', expect.stringContaining('decided again')],
      ['none', 'an open review that names no occurrence'],
    ]);
    expect([...t.fresh.keys()].sort()).toEqual([
      'REBUILD#r-1|CONTROLCOPY',
      'REBUILD#r-1|CONTROLCOPY-STARTED',
      'REVIEW#2026-10|closed',
      'REVIEW#2026-10|kept',
    ]);
  });
});
