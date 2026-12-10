import { readdirSync, readFileSync } from 'node:fs';
import {
  canonicalJson,
  normalize,
  parseConfigText,
  validateObservation,
  type CompiledSchema,
  type InventorySchemaInput,
  type NormalizedObservation,
} from '@muster/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  archiveDecision,
  evidenceDigestOf,
  processTodo,
  type DecideDeps,
} from '../src/processing/decide.js';
import { indexItems } from '../src/field-index.js';
import { decisionObjectKey, HEAD_SHARDS, identifierPk, reviewKey } from '../src/processing/keys.js';
import { targetKeyOf } from '../src/processing/merge.js';
import type { ProcessingMetrics } from '../src/processing/metrics.js';
import type { Decision, Occurrence } from '../src/processing/model.js';
import type { MergeCommit } from '../src/processing/ports.js';
import {
  DEFAULT_REMERGE_BUDGET,
  needsRemerge,
  parseCheckpoint,
  parseCursor,
  runRemerge,
  type HeadCursor,
  type RemergeCheckpoint,
  type RemergeDeps,
  type RemergeStore,
} from '../src/processing/remerge.js';
import { mergeRaws } from '../src/processing/resolve.js';
import { recordedDecision } from '../src/processing/load.js';
import { ValidationFailure } from '../src/processing/validate.js';
import { createLogger } from '../src/logging.js';
import type { SourceRecord } from '../src/store/types.js';
import { silentLog } from './fakes.js';
import { FakeProcessingStore } from './processing-fakes.js';

const SCHEMA = parseConfigText(
  readFileSync(new URL('../../config/example-schema.yaml', import.meta.url), 'utf8'),
) as InventorySchemaInput;

const source = (sourceId: string, over: Partial<SourceRecord> = {}): SourceRecord => ({
  sourceId,
  displayName: sourceId,
  enabled: true,
  defaultObservationMode: 'snapshot',
  allowedAssetTypes: [],
  allowedFields: [],
  authoritativeFields: [],
  defaultPriority: 100,
  registryVersion: '01J00000000000000000000000',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

let store: FakeProcessingStore;
let compiled: CompiledSchema;
let deps: DecideDeps;
let ids: number;
let seq: number;

beforeEach(() => {
  store = new FakeProcessingStore();
  compiled = store.addSchema(1, SCHEMA);
  store.pointers = { schemaRevision: '1', registryVersion: '01J00000000000000000000000' };
  for (const s of ['cmdb', 'hv', 'scan']) store.registrations.set(s, source(s));
  ids = 0;
  seq = 0;
  deps = {
    store,
    log: process.env.DEBUG_PROC
      ? ({
          ...silentLog,
          error: (m: string, f?: unknown) => console.log(m, JSON.stringify(f)),
          child() {
            return this;
          },
        } as never)
      : silentLog,
    metrics: {},
    now: () => new Date('2026-10-17T12:00:00.000Z'),
    observationHotDays: 400,
    newAssetId: () => `01JASSET${String(++ids).padStart(18, '0')}`,
    sleep: async () => undefined,
  };
});

/** A real, validated observation from the example schema. */
function observe(
  sourceId: string,
  over: Record<string, unknown> = {},
  reg: Partial<SourceRecord> = {},
): NormalizedObservation {
  seq++;
  // A minute per observation, from the given hour on.
  const at = (hour: number) =>
    `2026-10-17T${String(hour + Math.floor(seq / 60)).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}:00Z`;
  const env = {
    sourceId,
    observationId: `obs-${seq}`,
    observedAt: at(10),
    assetType: 'virtual-system',
    identifiers: { 'vm-id': 'vm-0001' },
    attributes: { deviceName: 'web-01', hypervisor: 'hv-a', cpuCount: 2, environment: 'test' },
    ...over,
  };
  const v = validateObservation(compiled, source(sourceId, reg), env, {
    receivedAt: at(11),
    schemaRevision: '1',
  });
  if (!v.ok) throw new Error(JSON.stringify(v.problems));
  return v.observation!;
}

const instanceOf = (n: number) => `01JINST${String(n).padStart(19, '0')}`;
let inst = 0;
function ingest(obs: NormalizedObservation) {
  return store.ingest(obs, instanceOf(++inst));
}

const decisionOf = (o: { sourceId: string; observationId: string; instance: string }) =>
  store.decisions.get(`${o.sourceId}|${o.observationId}|${o.instance}`)?.decision as Decision;

describe('resolution and the decision transaction', () => {
  it('creates a new asset, claims its strong identifier, writes its lookups, and projects it', async () => {
    const occ = ingest(
      observe('cmdb', { identifiers: { 'vm-id': 'vm-0001', hostname: 'web-01' } }),
    );
    expect(await processTodo(deps, occ)).toBe('done');
    const d = decisionOf(occ);
    expect(d).toMatchObject({ kind: 'assigned', created: true, rule: 'new' });
    const assetId = (d as { assetId: string }).assetId;
    expect(store.todos.size).toBe(0);
    expect([...store.claims.values()]).toEqual([{ assetId, version: 1, raws: ['vm-0001'] }]);
    // The weak hostname got a lookup and its guard went from 0 to 1.
    const hostPk = [...store.lookups.keys()][0]!;
    expect(store.lookups.get(hostPk)!.get(assetId)).toEqual({ assetId, raws: ['web-01'] });
    expect(store.guards.get(hostPk)).toBe(1);
    expect([...store.typeListings.get('virtual-system')!]).toEqual([assetId]);
    const head = (await store.getHead(assetId))!;
    expect(head).toMatchObject({ assignGen: 1, foldedGen: 1, mergeGen: 1, sources: ['cmdb'] });
    // Folded and merged: the current record has the values with provenance.
    const cur = store.current.get(assetId)!;
    expect(cur).toMatchObject({
      assetId,
      assetType: 'virtual-system',
      curationState: 'discovered',
    });
    const attrs = cur.attributes as Record<
      string,
      { value: unknown; provenance: Record<string, unknown> }
    >;
    expect(attrs.deviceName!.value).toBe('web-01');
    expect(attrs.deviceName!.provenance).toMatchObject({
      sourceId: 'cmdb',
      observationId: occ.observationId,
      instance: occ.instance,
      rule: 'manual_then_precedence:deviceName',
      schemaRevision: '1',
      mergeEngineVersion: 'merge-2',
    });
    // Markers are cleaned up once folded; the decision is archived with ttl = its hotUntil.
    expect(store.pending.get(assetId)!.size).toBe(0);
    const item = store.decisions.get(`cmdb|${occ.observationId}|${occ.instance}`)!;
    expect(item.archivedAt).toBeDefined();
    expect(item.ttl).toBe(d.hotUntil);
    expect(JSON.parse(store.decisionObjects.get(decisionObjectKey(occ))!)).toEqual(d);
    expect(deps.metrics).toMatchObject({ ResolvedNew: 1 });
  });

  it('matches the same vm-id from another source and merges both views', async () => {
    const a = ingest(observe('cmdb'));
    await processTodo(deps, a);
    const b = ingest(
      observe('hv', { attributes: { deviceName: 'web-01-hv', hypervisor: 'hv-a', cpuCount: 4 } }),
    );
    expect(await processTodo(deps, b)).toBe('done');
    const assetId = (decisionOf(a) as { assetId: string }).assetId;
    expect(decisionOf(b)).toMatchObject({
      kind: 'assigned',
      created: false,
      assetId,
      rule: 'hypervisor-vm',
    });
    const head = (await store.getHead(assetId))!;
    expect(head).toMatchObject({ assignGen: 2, foldedGen: 2, sources: ['cmdb', 'hv'] });
    const attrs = store.current.get(assetId)!.attributes as Record<
      string,
      { value: unknown; provenance: { sourceId: string } }
    >;
    // Equal priority: the later observation (hv's) wins under precedence's order-key tie-break.
    expect(attrs.cpuCount!.value).toBe(4);
    expect(attrs.cpuCount!.provenance.sourceId).toBe('hv');
    expect(
      (store.current.get(assetId)!.sources as { sourceId: string }[]).map((s) => s.sourceId),
    ).toEqual(['cmdb', 'hv']);
    expect(deps.metrics).toMatchObject({ ResolvedNew: 1, ResolvedMatched: 1 });
  });

  it('parks an observation whose strong identifiers point at two assets, with a review item', async () => {
    const a = ingest(observe('cmdb', { identifiers: { 'vm-id': 'vm-A' } }));
    const b = ingest(observe('cmdb', { identifiers: { 'vm-id': 'vm-B' } }));
    await processTodo(deps, a);
    await processTodo(deps, b);
    const both = ingest(
      observe('hv', { identifiers: { 'vm-id': 'vm-A', 'source-native-id': 'x' } }),
    );
    // Give vm-B's asset the native id too, then point a new observation at both.
    const assetB = (decisionOf(b) as { assetId: string }).assetId;
    const nativePk = identifierPk({
      type: 'source-native-id',
      namespace: 'src:hv',
      normalized: 'x',
    });
    store.claims.set(nativePk, { assetId: assetB, version: 1, raws: ['x'] });
    expect(await processTodo(deps, both)).toBe('done');
    const d = decisionOf(both);
    expect(d.kind).toBe('parked');
    if (d.kind !== 'parked') throw new Error();
    expect(d.parked.reason).toBe('ambiguous');
    expect(d.parked.candidates).toHaveLength(2);
    expect(d.parked.total).toBe(2);
    expect(d.parked.candidatesHash).toMatch(/^[0-9a-f]{64}$/);
    const review = reviewKey({ ...both, receivedAt: d.receivedAt });
    expect(store.reviews.get(`${review.pk}|${review.sk}`)).toMatchObject({ status: 'open' });
    // Never merged, never moved a claim: the parked observation touched no asset.
    expect(store.heads.size).toBe(2);
    expect(store.claims.get(nativePk)!.assetId).toBe(assetB);
    expect(deps.metrics).toMatchObject({ ResolvedParked: 1 });
  });

  it('matches on a weak-only rule, guarded, and parks when the weak value is shared', async () => {
    const weak = { hostname: 'shared-host', ipv4: '192.0.2.10' };
    const first = ingest(observe('scan', { identifiers: weak }));
    await processTodo(deps, first);
    const assetId = (decisionOf(first) as { assetId: string }).assetId;
    const again = ingest(observe('cmdb', { identifiers: weak }));
    await processTodo(deps, again);
    expect(decisionOf(again)).toMatchObject({ kind: 'assigned', assetId, rule: 'hostname-and-ip' });
    // A second asset holding the same pair makes the pair ambiguous from then on.
    const other = ingest(observe('scan', { identifiers: { ...weak, 'vm-id': 'vm-other' } }));
    store.lookups.forEach((m, pk) => {
      if (pk.includes('hostname') || pk.includes('ipv4'))
        m.set('01JZZZZZZZZZZZZZZZZZZZZZZZ', { assetId: '01JZZZZZZZZZZZZZZZZZZZZZZZ', raws: [] });
    });
    store.heads.set('01JZZZZZZZZZZZZZZZZZZZZZZZ', {
      assetId: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
      assetType: 'virtual-system',
      headShard: 'H00',
      sources: ['scan'],
      assignGen: 1,
      foldedGen: 1,
      viewsVersion: 1,
      mergeGen: 1,
    });
    await processTodo(deps, other);
    expect(decisionOf(other)).toMatchObject({ kind: 'parked' });
  });

  it('parks unconditionally when a weak value has more than 25 holders', async () => {
    const obs = observe('scan', { identifiers: { hostname: 'common', ipv4: '192.0.2.1' } });
    const pk = identifierPk(obs.identifiers.find((i) => i.type === 'hostname')!);
    const m = new Map();
    for (let i = 0; i < 26; i++) {
      const id = `01JH${String(i).padStart(22, '0')}`;
      m.set(id, { assetId: id, raws: ['common'] });
    }
    store.lookups.set(pk, m);
    const occ = ingest(obs);
    await processTodo(deps, occ);
    const d = decisionOf(occ);
    expect(d.kind === 'parked' && d.parked).toMatchObject({
      reason: 'holder-overflow',
      truncated: true,
      countAtLeast: 26,
    });
  });

  it('parks a match whose asset is of another type, and one that would add a 21st source', async () => {
    const a = ingest(
      observe('cmdb', {
        identifiers: { 'source-native-id': 'n1' },
        assetType: 'container',
        attributes: {},
      }),
    );
    await processTodo(deps, a);
    expect(decisionOf(a)).toMatchObject({ kind: 'assigned' });
    const b = ingest(observe('cmdb', { identifiers: { 'source-native-id': 'n1' } }));
    await processTodo(deps, b);
    expect(decisionOf(b)).toMatchObject({ kind: 'parked', parked: { reason: 'other-asset-type' } });

    const c = ingest(observe('cmdb', { identifiers: { 'vm-id': 'vm-full' } }));
    await processTodo(deps, c);
    const assetId = (decisionOf(c) as { assetId: string }).assetId;
    store.heads.get(assetId)!.sources = Array.from({ length: 20 }, (_, i) => `s${i}`);
    store.registrations.set('newcomer', source('newcomer'));
    const d = ingest(observe('newcomer', { identifiers: { 'vm-id': 'vm-full' } }));
    await processTodo(deps, d);
    expect(decisionOf(d)).toMatchObject({ kind: 'parked', parked: { reason: 'source-limit' } });
    expect(deps.metrics).toMatchObject({ ParkedSourceLimit: 1 });
  });

  it('keeps the byte-smallest 8 raw spellings, order-independent, and flags overflow', () => {
    let a: { raws: string[]; rawOverflow?: true } | undefined;
    let b: { raws: string[]; rawOverflow?: true } | undefined;
    const spellings = Array.from({ length: 10 }, (_, i) => `H${9 - i}`);
    for (const s of spellings) a = mergeRaws(a, s, 8);
    for (const s of [...spellings].reverse()) b = mergeRaws(b, s, 8);
    expect({ raws: a!.raws, rawOverflow: a!.rawOverflow }).toEqual({
      raws: b!.raws,
      rawOverflow: b!.rawOverflow,
    });
    expect(a!.raws).toEqual(['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7']);
    expect(a!.rawOverflow).toBe(true);
    expect(mergeRaws(a, 'H0', 8).changed).toBe(false);
  });
});

describe('the field index (data-model 6.5)', () => {
  const entries = (assetId: string) =>
    [...store.fieldIndex.values()]
      .filter((i) => i.assetId === assetId)
      .map((i) => `${i.pk} ${i.sk}`)
      .sort();
  const expected = (assetId: string, schema = compiled) =>
    indexItems(store.current.get(assetId)!, schema)
      .map((i) => `${i.pk} ${i.sk}`)
      .sort();
  /** Record every merge commit's index changes from here on. */
  function watch() {
    const seen: MergeCommit['index'][] = [];
    const commit = store.commitMerge.bind(store);
    store.commitMerge = async (m) => {
      seen.push(structuredClone(m.index));
      return commit(m);
    };
    return seen;
  }
  async function first() {
    const occ = ingest(observe('cmdb'));
    expect(await processTodo(deps, occ)).toBe('done');
    return (decisionOf(occ) as { assetId: string }).assetId;
  }
  const report = (attributes: Record<string, unknown>) =>
    processTodo(deps, ingest(observe('cmdb', { attributes })));
  const base = { deviceName: 'web-01', hypervisor: 'hv-a', cpuCount: 2, environment: 'test' };

  it("writes the record's entries in the transaction that publishes it", async () => {
    const assetId = await first();
    expect(entries(assetId)).toEqual(expected(assetId));
    expect(entries(assetId)).toContain(`IDX#virtual-system#deviceName =web-01#ASSET#${assetId}`);
  });

  it('replaces only a changed entry, and changes none when no indexed value changed', async () => {
    const assetId = await first();
    const seen = watch();
    // A new report with the same values: the record is merged again (new provenance), the index not.
    expect(await report(base)).toBe('done');
    expect(seen.at(-1)).toEqual({ put: [], delete: [] });
    expect(await report({ ...base, deviceName: 'Web-02' })).toBe('done');
    expect(seen.at(-1)).toEqual({
      put: [
        {
          pk: 'IDX#virtual-system#deviceName',
          sk: `=web-02#ASSET#${assetId}`,
          assetId,
        },
      ],
      delete: [{ pk: 'IDX#virtual-system#deviceName', sk: `=web-01#ASSET#${assetId}` }],
    });
    expect(entries(assetId)).toEqual(expected(assetId));
  });

  it('puts every entry, deleting none, when the published record came from merge-1', async () => {
    const assetId = await first();
    // As a deployment from before the index left it: a merge-1 record and no entries.
    store.current.get(assetId)!.mergeEngineVersion = 'merge-1';
    store.fieldIndex.clear();
    const seen = watch();
    expect(await report({ ...base, deviceName: 'web-03' })).toBe('done');
    expect(seen.at(-1)!.delete).toEqual([]);
    expect(entries(assetId)).toEqual(expected(assetId));
  });

  it("removes a field's entries when a new schema revision stops indexing it", async () => {
    const assetId = await first();
    const doc = structuredClone(SCHEMA) as { fields: Record<string, unknown>[] };
    const device = doc.fields.find((f) => f.name === 'deviceName')!;
    device.searchable = false;
    device.sortable = false;
    const second = store.addSchema(2, doc as InventorySchemaInput);
    store.pointers = { ...store.pointers!, schemaRevision: '2' };
    const seen = watch();
    expect(await report(base)).toBe('done');
    // The old entry is found under the revision the record was merged with, and deleted.
    expect(seen.at(-1)!.delete).toEqual([
      { pk: 'IDX#virtual-system#deviceName', sk: `=web-01#ASSET#${assetId}` },
    ]);
    expect(entries(assetId)).toEqual(expected(assetId, second));
    expect(entries(assetId).some((e) => e.includes('#deviceName '))).toBe(false);
  });
});

describe('the change log (ADR-0017 section 8)', () => {
  const history = (assetId: string) =>
    [...store.changes.values()]
      .filter((c) => c.pk === `CHANGE#${assetId}`)
      .sort((a, b) => (a.sk < b.sk ? -1 : 1));
  const base = { deviceName: 'web-01', hypervisor: 'hv-a', cpuCount: 2, environment: 'test' };
  const report = (sourceId: string, attributes: Record<string, unknown>) =>
    processTodo(deps, ingest(observe(sourceId, { attributes })));

  it('appends an entry when belief changes, in the merge that publishes it, and none for a repeat', async () => {
    const occ = ingest(observe('cmdb'));
    expect(await processTodo(deps, occ)).toBe('done');
    const assetId = (decisionOf(occ) as { assetId: string }).assetId;
    const [created] = history(assetId);
    expect(created).toMatchObject({
      sk: '000000000001#0',
      mergeGen: 1,
      kind: 'merge',
      created: true,
      at: '2026-10-17T12:00:00.000Z',
    });
    expect((created!.fields as { field: string }[]).map((f) => f.field)).toEqual(
      Object.keys(base).sort(),
    );

    // The same values again: the record is merged (it now cites the newer report), no entry.
    expect(await report('cmdb', base)).toBe('done');
    expect((await store.getHead(assetId))!.mergeGen).toBe(2);
    expect(history(assetId)).toHaveLength(1);

    // One value changes: one entry at the generation that published it, naming the report.
    const changed = ingest(observe('cmdb', { attributes: { ...base, cpuCount: 4 } }));
    expect(await processTodo(deps, changed)).toBe('done');
    const last = history(assetId).at(-1)!;
    expect(last).toMatchObject({ sk: '000000000003#0', mergeGen: 3 });
    expect(last.fields).toEqual([
      {
        field: 'cpuCount',
        before: expect.objectContaining({ value: 2 }),
        after: {
          value: 4,
          provenance: expect.objectContaining({
            sourceId: 'cmdb',
            observationId: changed.observationId,
            rule: 'manual_then_precedence:cpuCount',
          }),
        },
      },
    ]);
  });

  it('records a second source starting to report, and the values it now supplies', async () => {
    const occ = ingest(observe('cmdb'));
    await processTodo(deps, occ);
    const assetId = (decisionOf(occ) as { assetId: string }).assetId;
    expect(await report('hv', { ...base, cpuCount: 4 })).toBe('done');
    const last = history(assetId).at(-1)!;
    expect(last.sources).toEqual({ added: ['hv'], removed: [] });
    // Equal priority, so the later report wins every field: the basis of each belief changed.
    expect((last.fields as { field: string }[]).map((f) => f.field)).toEqual(
      Object.keys(base).sort(),
    );
  });

  it('S1: an entry already at the generation a merge commits is corruption, alarmed, not retried', async () => {
    const occ = ingest(observe('cmdb'));
    await processTodo(deps, occ);
    const assetId = (decisionOf(occ) as { assetId: string }).assetId;
    const sk = '000000000002#0';
    store.changes.set(`CHANGE#${assetId}|${sk}`, { pk: `CHANGE#${assetId}`, sk, forged: true });
    const merges = store.merges;
    expect(await report('cmdb', { ...base, cpuCount: 16 })).not.toBe('done');
    expect(deps.metrics).toMatchObject({ Corruption: 1 });
    expect(store.merges).toBe(merges);
    // The forged entry is left as it was: history is never overwritten.
    expect(store.changes.get(`CHANGE#${assetId}|${sk}`)).toMatchObject({ forged: true });
  });

  it('a merge that loses its race writes no entry; the winner writes the one for that generation', async () => {
    const occ = ingest(observe('cmdb'));
    await processTodo(deps, occ);
    const assetId = (decisionOf(occ) as { assetId: string }).assetId;
    const commit = store.commitMerge.bind(store);
    let lost = false;
    store.commitMerge = async (m) => {
      if (!lost) {
        lost = true;
        return 'conflict';
      }
      return commit(m);
    };
    expect(await report('cmdb', { ...base, cpuCount: 8 })).toBe('done');
    expect(lost).toBe(true);
    expect(history(assetId).map((c) => c.sk)).toEqual(['000000000001#0', '000000000002#0']);
  });
});

describe('cancellations, redelivery and corruption', () => {
  it('a redelivered to-do finds its decision and changes nothing', async () => {
    const occ = ingest(observe('cmdb'));
    await processTodo(deps, occ);
    const commits = store.commits;
    const merges = store.merges;
    expect(await processTodo(deps, occ)).toBe('done');
    expect(store.commits).toBe(commits);
    expect(store.merges).toBe(merges);
  });

  it('a lost response is recovered from the atomic snapshot, never re-decided', async () => {
    const occ = ingest(observe('cmdb'));
    store.loseNextResponse = true;
    expect(await processTodo(deps, occ)).toBe('retry');
    expect(store.commits).toBe(1);
    expect(await processTodo(deps, occ)).toBe('done');
    expect(store.commits).toBe(1);
    expect(store.current.size).toBe(1);
  });

  it('two workers creating the same asset: one creates it, the other re-resolves to a match', async () => {
    const first = ingest(observe('cmdb'));
    const second = ingest(observe('hv'));
    let raced = false;
    store.beforeCommit = async (c) => {
      if (raced || c.occurrence.observationId !== second.observationId) return;
      raced = true;
      // The other worker commits first, between our reads and our commit.
      store.beforeCommit = undefined;
      await processTodo({ ...deps, metrics: {} }, first);
    };
    expect(await processTodo(deps, second)).toBe('done');
    expect(store.cancellations).toBe(1);
    const a = decisionOf(first) as { assetId: string };
    expect(decisionOf(second)).toMatchObject({
      kind: 'assigned',
      created: false,
      assetId: a.assetId,
    });
    expect(store.heads.size).toBe(1);
    // Contention is retried, never parked.
    expect(store.reviews.size).toBe(0);
    expect(deps.metrics).toMatchObject({ Retries: 1 });
  });

  it('stops for an operator when both the decision and the to-do exist, after deleting the to-do', async () => {
    const occ = ingest(observe('cmdb'));
    await processTodo(deps, occ);
    store.todos.set(`cmdb|${occ.observationId}|${occ.instance}`, decisionOf(occ).receivedAt);
    expect(await processTodo(deps, occ)).toBe('done');
    expect(store.todos.size).toBe(0);
    expect(deps.metrics).toMatchObject({ Corruption: 1 });
  });

  it('stops when neither a decision nor a to-do exists', async () => {
    const occ = ingest(observe('cmdb'));
    store.todos.clear();
    expect(await processTodo(deps, occ)).toBe('stopped');
    expect(deps.metrics).toMatchObject({ Corruption: 1 });
  });

  it('stops on an orphaned review instead of re-resolving', async () => {
    const occ = ingest(observe('cmdb'));
    const receivedAt = String(store.observations.get(`cmdb|${occ.observationId}`)!.receivedAt);
    const review = reviewKey({ ...occ, receivedAt });
    // An outside write creates the review, and the commit is cancelled (its new head's key is
    // taken), so the next attempt finds a review without its decision.
    store.beforeCommit = (c) => {
      store.beforeCommit = undefined;
      store.reviews.set(`${review.pk}|${review.sk}`, { status: 'open' });
      if (c.assigned) store.heads.set(c.assigned.assetId, { assetId: c.assigned.assetId } as never);
    };
    expect(await processTodo(deps, occ)).toBe('stopped');
    expect(deps.metrics).toMatchObject({ Corruption: 1 });
    expect(store.todos.has(`cmdb|${occ.observationId}|${occ.instance}`)).toBe(true);
  });

  it('decides an occurrence whose hot item a later occurrence replaced, from its archive object', async () => {
    const occ = ingest(observe('cmdb'));
    store.observations.get(`cmdb|${occ.observationId}`)!.instance = 'someone-else';
    expect(await processTodo(deps, occ)).toBe('done');
    expect(store.todos.size).toBe(0);
    expect(decisionOf(occ)).toMatchObject({ kind: 'assigned', instance: occ.instance });
  });

  it('decides an occurrence whose hot item expired, from its archive object', async () => {
    const occ = ingest(observe('cmdb'));
    store.observations.delete(`cmdb|${occ.observationId}`);
    expect(await processTodo(deps, occ)).toBe('done');
    expect(decisionOf(occ)).toMatchObject({ kind: 'assigned' });
  });

  it('refuses an occurrence in neither the hot table nor the archive, and leaves the to-do', async () => {
    const occ = ingest(observe('cmdb'));
    store.observations.delete(`cmdb|${occ.observationId}`);
    store.objects.clear();
    expect(await processTodo(deps, occ)).toBe('stopped');
    expect(store.todos.size).toBe(1);
    expect(deps.metrics).toMatchObject({ ValidationFailures: 1 });
  });

  it('refuses an archive object that is not canonical, names another occurrence or another day', async () => {
    for (const tamper of [
      (body: string) => ` ${body}`,
      (body: string) => body.replace('"format":2', '"format":3'),
      (body: string) =>
        body.replace(/"instance":"[^"]*"/, '"instance":"01J00000000000000000000000"'),
      (body: string) => body.replace(/"receivedAt":"2026-/, '"receivedAt":"2025-'),
    ]) {
      const occ = ingest(observe('cmdb'));
      store.observations.delete(`cmdb|${occ.observationId}`);
      const [key, body] = [...store.objects].find(([k]) => k.includes(occ.observationId))!;
      store.objects.set(key, tamper(body));
      expect(await processTodo(deps, occ)).toBe('stopped');
      expect(store.todos.has(`cmdb|${occ.observationId}|${occ.instance}`)).toBe(true);
    }
  });

  it('refuses a stored observation that does not match its occurrence', async () => {
    const occ = ingest(observe('cmdb'));
    (
      store.observations.get(`cmdb|${occ.observationId}`)!.observation as { sourceId: string }
    ).sourceId = 'evil';
    expect(await processTodo(deps, occ)).toBe('stopped');
    expect(store.decisions.size).toBe(0);
  });
});

describe('damaged stored evidence is logged by a fixed reason, never by its content', () => {
  // Stored text can hold anything a collector sent: a parser's message quotes it, and a name
  // read from a damaged item is part of it.
  const CANARY = 'CANARY-stored-text-7Hd';
  const recorded = () => {
    const lines: string[] = [];
    deps = { ...deps, log: createLogger({ service: 'processing' }, (l) => lines.push(l)) };
    return lines;
  };

  it('a stored observation that is not JSON, names no real schema revision, or has an attribute no schema has', async () => {
    const lines = recorded();
    // From the archive: not JSON, then JSON whose schema revision is not a revision.
    for (const tamper of [
      () => `{"note":${CANARY}}`,
      (body: string) => body.replace('"schemaRevision":"1"', `"schemaRevision":"${CANARY}"`),
    ]) {
      const occ = ingest(observe('cmdb'));
      store.observations.delete(`cmdb|${occ.observationId}`);
      const [key, body] = [...store.objects].find(([k]) => k.includes(`/${occ.observationId}/`))!;
      store.objects.set(key, tamper(body));
      expect(await processTodo(deps, occ)).toBe('stopped');
    }
    // In the hot table: the same revision, and an attribute named by the damage.
    const revision = ingest(observe('cmdb'));
    const hot = store.observations.get(`cmdb|${revision.observationId}`)!;
    (hot.observation as Record<string, unknown>).schemaRevision = CANARY;
    expect(await processTodo(deps, revision)).toBe('stopped');
    const named = ingest(observe('cmdb'));
    const obs = store.observations.get(`cmdb|${named.observationId}`)!.observation as {
      attributes: Record<string, unknown>;
    };
    obs.attributes[CANARY] = 'x';
    expect(await processTodo(deps, named)).toBe('stopped');
    expect(deps.metrics).toMatchObject({ ValidationFailures: 4 });
    expect(lines).toHaveLength(4);
    expect(lines.join('\n')).not.toContain(CANARY);
  });

  it('a decision with a field its format does not have', async () => {
    const lines = recorded();
    const occ = ingest(observe('cmdb'));
    expect(await processTodo(deps, occ)).toBe('done');
    const item = store.decisions.get(`cmdb|${occ.observationId}|${occ.instance}`)!;
    item.decision = { ...(item.decision as object), [CANARY]: true };
    expect(await processTodo(deps, occ)).toBe('stopped');
    expect(lines.join('\n')).toMatch(/unexpected field/);
    expect(lines.join('\n')).not.toContain(CANARY);
  });

  it('a decision archive that is not JSON, or not canonical JSON, is a validation failure with a fixed reason', async () => {
    const occ = ingest(observe('cmdb'));
    expect(await processTodo(deps, occ)).toBe('done');
    store.decisions.clear();
    for (const [body, reason] of [
      [`{"note":${CANARY}}`, /decision archive is not valid JSON$/],
      // Parses, but the canonical form refuses a number that is not finite, naming its property.
      [`{"${CANARY}":1e400}`, /decision archive is not canonical JSON$/],
    ] as const) {
      store.decisionObjects.set(decisionObjectKey(occ), body);
      const err = await recordedDecision(store, occ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationFailure);
      expect((err as Error).message).toMatch(reason);
      expect((err as Error).message).not.toContain(CANARY);
    }
  });
});

describe('decision archive', () => {
  it('a different existing archive copy is never overwritten and the decision never expires', async () => {
    const occ = ingest(observe('cmdb'));
    store.decisionObjects.set(decisionObjectKey(occ), '{"forged":true}');
    expect(await processTodo(deps, occ)).toBe('done');
    expect(store.decisionObjects.get(decisionObjectKey(occ))).toBe('{"forged":true}');
    const item = store.decisions.get(`cmdb|${occ.observationId}|${occ.instance}`)!;
    expect(item.archivedAt).toBeUndefined();
    expect(item.archivePending).toMatch(/^D\d\d$/);
    expect(deps.metrics).toMatchObject({ ArchiveMismatches: 1 });
  });

  it('archiving twice is a no-op', async () => {
    const occ = ingest(observe('cmdb'));
    await processTodo(deps, occ);
    await archiveDecision(deps, decisionOf(occ), silentLog);
    expect(store.decisionObjects.size).toBe(1);
  });

  it('records the evidence digest of the canonical occurrence', async () => {
    const obs = observe('cmdb');
    const occ = ingest(obs);
    await processTodo(deps, occ);
    const o: Occurrence = {
      ...occ,
      observation: obs,
      receivedAt: obs.receivedAt,
      hotUntil: 1_900_000_000,
    };
    expect(decisionOf(occ).evidenceDigest).toBe(evidenceDigestOf(o));
  });
});

describe('projection failures are loud', () => {
  it('stops on a missing pending marker and counts it', async () => {
    const occ = ingest(observe('cmdb'));
    store.beforeCommit = () => undefined;
    await processTodo(deps, occ);
    const assetId = (decisionOf(occ) as { assetId: string }).assetId;
    // Pretend a second decision committed but its marker vanished.
    store.heads.get(assetId)!.assignGen = 2;
    const again = ingest(observe('cmdb'));
    // Decided, then projection failed: the to-do is gone, so the outcome is unfinished.
    expect(await processTodo(deps, again)).toBe('unfinished');
    expect(store.todos.size).toBe(0);
    expect(deps.metrics).toMatchObject({ MissingMarkers: expect.any(Number) });
  });

  it('retries while the registry or schema pointer is missing, then projects', async () => {
    const occ = ingest(observe('cmdb'));
    store.pointers = undefined;
    expect(await processTodo(deps, occ)).toBe('unfinished');
    store.pointers = { schemaRevision: '1', registryVersion: '01J00000000000000000000000' };
    // A redelivery continues from the decision it finds.
    expect(await processTodo(deps, occ)).toBe('done');
    expect(store.current.size).toBe(1);
  });

  it("stops when the source has no registration at the observation's frozen version", async () => {
    const occ = ingest(observe('cmdb'));
    store.registrations.delete('cmdb');
    expect(await processTodo(deps, occ)).toBe('stopped');
    expect(deps.metrics).toMatchObject({ ValidationFailures: 1 });
    expect(store.decisions.size).toBe(0);
  });

  it('a second projection of an unchanged asset publishes nothing', async () => {
    const occ = ingest(observe('cmdb'));
    await processTodo(deps, occ);
    const { project } = await import('../src/processing/project.js');
    const assetId = (decisionOf(occ) as { assetId: string }).assetId;
    const merges = store.merges;
    expect(
      await project({ store, log: silentLog, metrics: {}, now: () => new Date() }, assetId),
    ).toBe('current');
    expect(store.merges).toBe(merges);
  });

  it('folds an occurrence that left the hot table from its archive object', async () => {
    const occ = ingest(observe('cmdb'));
    // The decision commits, then the hot item is gone before the fold reads it.
    store.beforeCommit = () => {
      store.beforeCommit = undefined;
      store.observations.delete(`cmdb|${occ.observationId}`);
    };
    expect(await processTodo(deps, occ)).toBe('done');
    expect(store.current.size).toBe(1);
  });

  it('refuses to fold an archived occurrence that differs from what its decision was made from', async () => {
    // A commits, but its projection fails before folding; later its hot item expires and its
    // archive is altered (still valid). Processing B for the same asset must not fold the change.
    const a = ingest(
      observe('cmdb', { attributes: { deviceName: 'web-01', hypervisor: 'hv-a', cpuCount: 2 } }),
    );
    const realWrite = store.writeView.bind(store);
    store.writeView = async () => {
      throw new Error('throttled');
    };
    expect(await processTodo(deps, a)).not.toBe('done');
    store.writeView = realWrite;
    store.observations.delete(`cmdb|${a.observationId}`);
    const [key, body] = [...store.objects].find(([k]) => k.includes(a.observationId))!;
    store.objects.set(key, body.replace('"cpuCount":2', '"cpuCount":64'));
    const b = ingest(observe('hv', { attributes: { hypervisor: 'hv-a', cpuCount: 2 } }));
    expect(await processTodo(deps, b)).toBe('stopped');
    for (const record of store.current.values()) expect(JSON.stringify(record)).not.toContain('64');
    expect(deps.metrics).toMatchObject({ ValidationFailures: 1 });
  });

  it('refuses to fold an occurrence in neither the hot table nor the archive', async () => {
    const occ = ingest(observe('cmdb'));
    store.beforeCommit = () => {
      store.beforeCommit = undefined;
      store.observations.delete(`cmdb|${occ.observationId}`);
      store.objects.clear();
    };
    expect(await processTodo(deps, occ)).toBe('stopped');
    expect(store.decisions.size).toBe(1);
    expect(store.current.size).toBe(0);
    expect(deps.metrics).toMatchObject({ ValidationFailures: 1 });
  });
});

describe('processing: races, probe limits, orphaned reviews and stored-value checks', () => {
  it('a fold that loses a race to another fold never drops a field origin', async () => {
    const a = ingest(observe('cmdb', { attributes: { deviceName: 'one', hypervisor: 'hv-a' } }));
    await processTodo(deps, a);
    const assetId = (decisionOf(a) as { assetId: string }).assetId;
    const b = ingest(
      observe('cmdb', { attributes: { deviceName: 'two', hypervisor: 'hv-a', cpuCount: 8 } }),
    );
    // While this worker folds b, another fold of the same asset lands first.
    const realWrite = store.writeView.bind(store);
    let raced = false;
    store.writeView = async (id, view, folded) => {
      if (!raced) {
        raced = true;
        const { fold } = await import('../src/processing/project.js');
        const inner = Object.assign(Object.create(store) as typeof store, { writeView: realWrite });
        await fold({ store: inner, log: silentLog, metrics: {}, now: () => new Date() }, id);
      }
      return realWrite(id, view, folded);
    };
    expect(await processTodo(deps, b)).toBe('done');
    const attrs = store.current.get(assetId)!.attributes as Record<string, { value: unknown }>;
    expect(attrs.deviceName!.value).toBe('two');
    expect(attrs.cpuCount!.value).toBe(8);
    const view = await store.getView(assetId, 'cmdb');
    for (const reg of Object.values(view.values)) expect(view.origins[reg.i]).toBeDefined();
  });

  it('a match never loops on a weak value whose probe was cut at 25 holders', async () => {
    // 26 older assets share a MAC that no applicable rule consults (no fqdn on the observation).
    const mac = observe('cmdb', { identifiers: { 'vm-id': 'vm-mac', mac: '02:00:5e:00:00:01' } });
    const macId = mac.identifiers.find((i) => i.type === 'mac')!;
    const pk = identifierPk(macId);
    const holders = new Map();
    for (let i = 0; i < 26; i++) {
      const id = `01J0${String(i).padStart(22, '0')}`;
      holders.set(id, { assetId: id, raws: ['02:00:5e:00:00:01'] });
    }
    store.lookups.set(pk, holders);
    const first = ingest(mac);
    await processTodo(deps, first);
    const assetId = (decisionOf(first) as { assetId: string }).assetId;
    expect(store.lookups.get(pk)!.has(assetId)).toBe(true);
    const again = ingest(
      observe('hv', { identifiers: { 'vm-id': 'vm-mac', mac: '02:00:5e:00:00:01' } }),
    );
    expect(await processTodo(deps, again)).toBe('done');
    expect(decisionOf(again)).toMatchObject({ kind: 'assigned', assetId });
    expect(store.cancellations).toBe(0);
  });

  it('S1: commits cancelled every time with nothing committed count as an alarmed failure', async () => {
    const occ = ingest(observe('cmdb'));
    store.commitDecision = async () => 'cancelled';
    expect(await processTodo(deps, occ)).toBe('retry');
    expect(deps.metrics).toMatchObject({ Failures: 1 });
  });

  it('an orphaned review stops the very first attempt, before anything commits', async () => {
    const occ = ingest(observe('cmdb'));
    const receivedAt = String(store.observations.get(`cmdb|${occ.observationId}`)!.receivedAt);
    const review = reviewKey({ ...occ, receivedAt });
    store.reviews.set(`${review.pk}|${review.sk}`, { status: 'open' });
    expect(await processTodo(deps, occ)).toBe('stopped');
    expect(store.commits).toBe(0);
    expect(deps.metrics).toMatchObject({ Corruption: 1 });
  });

  it('a stored value of the wrong type, or a field the source may not report, is refused', async () => {
    const occ = ingest(observe('cmdb'));
    const item = store.observations.get(`cmdb|${occ.observationId}`)!;
    (item.observation as { attributes: Record<string, unknown> }).attributes.cpuCount = 'lots';
    expect(await processTodo(deps, occ)).toBe('stopped');
    const other = ingest(observe('scan'));
    store.registrations.set('scan', source('scan', { allowedFields: ['deviceName'] }));
    expect(await processTodo(deps, other)).toBe('stopped');
    expect(store.decisions.size).toBe(0);
    expect(deps.metrics).toMatchObject({ ValidationFailures: 2 });
  });

  it('a stored identifier that ingestion would not have produced is refused, hot or archived', async () => {
    type Ident = { type: string; value: string; normalized: string; namespace: string };
    const tampers: [string, Record<string, unknown>, (ids: Ident[]) => void][] = [
      // A field-derived namespace that the observation's own hypervisor does not give.
      ['vm-id namespace', {}, (ids) => (ids[0]!.namespace = 'attr:hypervisor#hv-z')],
      // A source namespace naming another source.
      [
        'source namespace',
        { identifiers: { 'source-native-id': 'n1' } },
        (ids) => (ids[0]!.namespace = 'src:other'),
      ],
      // A normalized form that is not the value normalized.
      [
        'normalized form',
        { identifiers: { hostname: 'Web-01' } },
        (ids) => (ids[0]!.normalized = 'web-02'),
      ],
      // A value that fails its type's pattern, normalized consistently.
      [
        'pattern',
        { identifiers: { 'cloud-resource-id': 'arn:aws:ec2:us-east-1:123456789012:instance/i-1' } },
        (ids) => {
          ids[0]!.value = 'not-an-arn';
          ids[0]!.normalized = 'not-an-arn';
        },
      ],
      // A normalized form without the shape its rule implies.
      [
        'format',
        { identifiers: { ipv4: '192.0.2.1' } },
        (ids) => {
          ids[0]!.value = 'nope';
          ids[0]!.normalized = 'nope';
        },
      ],
    ];
    for (const fromArchive of [false, true])
      for (const [what, over, tamper] of tampers) {
        const occ = ingest(observe('cmdb', over));
        const item = store.observations.get(`cmdb|${occ.observationId}`)!;
        const obs = item.observation as { identifiers: Ident[] };
        if (fromArchive) {
          // Gone from the hot table; the archive object carries the tampered identifier.
          store.observations.delete(`cmdb|${occ.observationId}`);
          const [key, body] = [...store.objects].find(([k]) => k.includes(occ.observationId))!;
          const parsed = JSON.parse(body) as { observation: { identifiers: Ident[] } };
          tamper(parsed.observation.identifiers);
          store.objects.set(key, canonicalJson(parsed));
        } else {
          tamper(obs.identifiers);
        }
        expect(await processTodo(deps, occ), `${what}, archived: ${fromArchive}`).toBe('stopped');
      }
    expect(store.decisions.size).toBe(0);
    expect(deps.metrics).toMatchObject({ ValidationFailures: 2 * tampers.length });
  });

  it('a recovered decision with an unknown revision or a wrong evidence digest is never used', async () => {
    const occ = ingest(observe('cmdb'));
    store.loseNextResponse = true;
    await processTodo(deps, occ);
    const key = `cmdb|${occ.observationId}|${occ.instance}`;
    const item = store.decisions.get(key)!;
    (item.decision as { evidenceDigest: string }).evidenceDigest = 'b'.repeat(64);
    expect(await processTodo(deps, occ)).toBe('stopped');
    expect(store.current.size).toBe(0);
    (item.decision as { schemaRevision: string }).schemaRevision = '99';
    expect(await processTodo(deps, occ)).toBe('stopped');
    expect(store.decisionObjects.size).toBe(0);
  });

  it('a patch carrying an empty artifact list clears the list; omitting it does not', async () => {
    const art = [{ sha256: 'a'.repeat(64), mediaType: 'text/plain', bytes: 1 }];
    const a = ingest(observe('cmdb', { observationMode: 'patch', artifacts: art }));
    await processTodo(deps, a);
    const assetId = (decisionOf(a) as { assetId: string }).assetId;
    expect(store.current.get(assetId)!.artifacts).toHaveLength(1);
    const omitted = ingest(observe('cmdb', { observationMode: 'patch' }));
    await processTodo(deps, omitted);
    expect(store.current.get(assetId)!.artifacts).toHaveLength(1);
    const cleared = ingest(observe('cmdb', { observationMode: 'patch', artifacts: [] }));
    await processTodo(deps, cleared);
    expect(store.current.get(assetId)!.artifacts).toHaveLength(0);
  });
});

/** The `byHead` index over the fake store's heads, in shard and asset-id order, and a checkpoint. */
class FakeRemergeStore implements RemergeStore {
  checkpoint?: RemergeCheckpoint;
  pages: string[] = [];
  /** Each page asked for: the shard, and the asset id its cursor resumes after. */
  starts: [string, string | undefined][] = [];
  constructor(private readonly p: FakeProcessingStore) {}
  async listHeads(shard: string, limit: number, cursor?: HeadCursor) {
    this.pages.push(shard);
    this.starts.push([shard, cursor?.assetId]);
    const ids = [...this.p.heads.values()]
      .filter((h) => h.headShard === shard)
      .map((h) => h.assetId)
      .sort();
    const from = cursor ? ids.filter((id) => id <= cursor.assetId).length : 0;
    const entries = ids.slice(from, from + limit).map((assetId) => {
      const h = this.p.heads.get(assetId)!;
      return {
        assetId,
        ...(h.mergedState ? { mergedTarget: h.mergedState.targetKey } : {}),
        ...(h.mergeBlocked ? { blockedTarget: h.mergeBlocked.targetKey } : {}),
      };
    });
    const last = entries.at(-1);
    return from + limit < ids.length && last
      ? { entries, next: this.resumeAfter(shard, last) }
      : { entries };
  }
  resumeAfter(shard: string, entry: { assetId: string }): HeadCursor {
    return { pk: `ASSET#${entry.assetId}`, sk: 'HEAD', headShard: shard, assetId: entry.assetId };
  }
  /** Stored as-is, in place of `checkpoint`: what a corrupted item would hold. */
  raw?: unknown;
  async getCheckpoint() {
    const stored = this.raw ?? this.checkpoint;
    if (stored === undefined) return undefined;
    return parseCheckpoint(structuredClone(stored)) ?? ('malformed' as const);
  }
  saves: RemergeCheckpoint[] = [];
  async putCheckpoint(c: RemergeCheckpoint) {
    this.checkpoint = structuredClone(c);
    this.saves.push(structuredClone(c));
  }
}

describe('the re-merge pass (ADR-0017 section 7)', () => {
  let remerge: FakeRemergeStore;
  let emitted: ProcessingMetrics[];
  let clock: number;
  const T0 = Date.parse('2026-10-27T12:00:00.000Z');
  const remergeDeps = (over: Partial<RemergeDeps> = {}): RemergeDeps => ({
    store: remerge,
    processing: store,
    metrics: (m) => emitted.push(m),
    log: silentLog,
    now: () => new Date(T0 + clock),
    sleep: async (ms) => {
      slept.push(ms);
    },
    budget: { ...DEFAULT_REMERGE_BUDGET, pageSize: 2 },
    ...over,
  });
  let slept: number[];
  const target = () => targetKeyOf(store.pointers!.schemaRevision, store.pointers!.registryVersion);

  /** `n` assets, reported once each by cmdb. */
  async function assets(n: number) {
    const out: string[] = [];
    for (let i = 1; i <= n; i++) {
      const occ = ingest(
        observe('cmdb', {
          identifiers: { 'vm-id': `vm-${i}` },
          attributes: { deviceName: `web-${i}`, hypervisor: 'hv-a', cpuCount: 2 },
        }),
      );
      expect(await processTodo(deps, occ)).toBe('done');
      out.push((decisionOf(occ) as { assetId: string }).assetId);
    }
    return out;
  }
  /** Activate schema revision 2: environment becomes searchable, so every record changes. */
  function newSchema() {
    const doc = structuredClone(SCHEMA) as { fields: Record<string, unknown>[] };
    const device = doc.fields.find((f) => f.name === 'deviceName')!;
    device.searchable = false;
    device.sortable = false;
    const second = store.addSchema(2, doc as InventorySchemaInput);
    store.pointers = { ...store.pointers!, schemaRevision: '2' };
    return second;
  }
  const indexed = (assetId: string) =>
    [...store.fieldIndex.values()]
      .filter((i) => i.assetId === assetId)
      .map((i) => `${i.pk} ${i.sk}`);

  beforeEach(() => {
    remerge = new FakeRemergeStore(store);
    emitted = [];
    clock = 0;
    slept = [];
  });

  it('leaves current assets alone, and records a clean pass', async () => {
    await assets(3);
    const merges = store.merges;
    const r = await runRemerge(remergeDeps());
    expect(r).toMatchObject({ passes: 1, clean: true, scanned: 3, merged: 0, failed: 0 });
    expect(store.merges).toBe(merges);
    expect(r.backlogAgeSeconds).toBe(0);
    expect(emitted).toEqual([{ RemergeRuns: 1, RemergeBacklogAgeSeconds: 0 }]);
    // A finished pass is never stored, so a failed last save cannot leave one behind.
    expect(remerge.saves.every((c) => c.done.length < HEAD_SHARDS.length)).toBe(true);
    // Every shard was paged, and the next run starts a new pass.
    expect(new Set(remerge.pages)).toEqual(new Set(HEAD_SHARDS));
    expect(remerge.checkpoint).toMatchObject({ target: target(), done: [], changed: 0 });
  });

  it('merges assets that stopped reporting under the new rules, then confirms with a clean pass', async () => {
    const ids = await assets(3);
    const second = newSchema();
    const r = await runRemerge(remergeDeps());
    expect(r).toMatchObject({ passes: 2, clean: true, merged: 3, failed: 0, backlogAgeSeconds: 0 });
    for (const id of ids) {
      expect(store.heads.get(id)!.mergedState!.targetKey).toBe(target());
      expect(store.current.get(id)!.schemaRevision).toBe('2');
      // The index follows the record: the field revision 2 stopped indexing is gone.
      expect(indexed(id).sort()).toEqual(
        indexItems(store.current.get(id)!, second)
          .map((i) => `${i.pk} ${i.sk}`)
          .sort(),
      );
      expect(indexed(id).some((e) => e.includes('#deviceName '))).toBe(false);
    }
  });

  it('backfills the index of a record merged before the index existed', async () => {
    const [id] = await assets(1);
    // As the field index's deployment left it: a merge-1 record and head, and no entries.
    const head = store.heads.get(id!)!;
    head.mergedState = { ...head.mergedState!, targetKey: target().replace('merge-2', 'merge-1') };
    store.current.get(id!)!.mergeEngineVersion = 'merge-1';
    store.fieldIndex.clear();
    expect(await runRemerge(remergeDeps())).toMatchObject({ merged: 1, clean: true });
    expect(indexed(id!)).toContain(`IDX#virtual-system#deviceName =web-1#ASSET#${id}`);
    expect(store.current.get(id!)!.mergeEngineVersion).toBe('merge-2');
  });

  it('skips an asset blocked under the active rules, and retries one blocked under older ones', () => {
    const t = 'R|V|merge-2';
    expect(needsRemerge({ assetId: 'a', mergedTarget: t }, t)).toBe(false);
    expect(needsRemerge({ assetId: 'a', mergedTarget: t, blockedTarget: t }, t)).toBe(false);
    expect(needsRemerge({ assetId: 'a', mergedTarget: t, blockedTarget: 'old' }, t)).toBe(true);
    expect(needsRemerge({ assetId: 'a', mergedTarget: 'old' }, t)).toBe(true);
    // Decided but never merged (a worker stopped between the two): merged now.
    expect(needsRemerge({ assetId: 'a' }, t)).toBe(true);
  });

  it('leaves a failing asset for the next pass, and the pass is not clean', async () => {
    const ids = await assets(2);
    newSchema();
    clock = 3 * 3600_000;
    // One asset's views cannot be read: its merge fails every time.
    const getAllViews = store.getAllViews.bind(store);
    store.getAllViews = async (a) => {
      if (a === ids[0]) throw new Error('simulated read failure');
      return getAllViews(a);
    };
    const r = await runRemerge(remergeDeps());
    expect(r).toMatchObject({ passes: 1, clean: false, merged: 1, failed: 1 });
    // No clean pass since the first run's start: the backlog age counts from there.
    expect(r.backlogAgeSeconds).toBe(0);
    clock += 25 * 3600_000;
    const again = await runRemerge(remergeDeps());
    expect(again).toMatchObject({ clean: false, failed: 1 });
    expect(again.backlogAgeSeconds).toBe(25 * 3600);
    expect(emitted.at(-1)).toMatchObject({ RemergeBacklogAgeSeconds: 25 * 3600 });
    expect(store.heads.get(ids[1]!)!.mergedState!.targetKey).toBe(target());
  });

  it('resumes where a run ran out of time, and starts over when the rules change', async () => {
    const ids = await assets(12);
    newSchema();
    // Each merge takes a simulated minute: a 10-minute budget stops the run part-way.
    const commit = store.commitMerge.bind(store);
    store.commitMerge = async (m) => {
      clock += 60_000;
      return commit(m);
    };
    const first = await runRemerge(
      remergeDeps({
        budget: {
          ...DEFAULT_REMERGE_BUDGET,
          pageSize: 1,
          shardsInParallel: 1,
          perShardInFlight: 1,
        },
      }),
    );
    expect(first.passes).toBe(0);
    expect(first.merged).toBeGreaterThan(0);
    expect(first.merged).toBeLessThan(ids.length);
    const saved = remerge.checkpoint!;
    expect(saved.target).toBe(target());
    expect(saved.done.length).toBeLessThan(16);
    // A second run finishes the pass, paging only the shards not done, then confirms with a full
    // pass: a done shard is paged once per page it has (two heads a page), the others more.
    remerge.pages = [];
    const second = await runRemerge(remergeDeps());
    expect(second).toMatchObject({ passes: 2, clean: true });
    const heads = (shard: string) => [...store.heads.values()].filter((h) => h.headShard === shard);
    const onePass = (shard: string) => Math.max(1, Math.ceil(heads(shard).length / 2));
    const paged = (shard: string) => remerge.pages.filter((p) => p === shard).length;
    for (const shard of HEAD_SHARDS)
      if (saved.done.includes(shard)) expect(paged(shard)).toBe(onePass(shard));
      else expect(paged(shard)).toBeGreaterThan(onePass(shard));
    expect(first.merged + second.merged).toBe(ids.length);
    for (const id of ids) expect(store.heads.get(id)!.mergedState!.targetKey).toBe(target());

    // Part-way through a pass, the rules change: the next run starts over under the new target.
    store.commitMerge = commit;
    clock += 3600_000;
    remerge.checkpoint = { ...remerge.checkpoint!, done: HEAD_SHARDS.slice(0, 8), changed: 4 };
    store.pointers = { ...store.pointers!, registryVersion: '01J00000000000000000000001' };
    remerge.pages = [];
    const third = await runRemerge(remergeDeps());
    expect(new Set(remerge.pages)).toEqual(new Set(HEAD_SHARDS));
    expect(third).toMatchObject({ target: target(), merged: ids.length, clean: true });
  });

  it('resumes a page cut short at the first asset the run did not reach', async () => {
    const ids = (await assets(12)).sort();
    newSchema();
    // Every head in one shard, four to a page, one merge at a time, a minute each: the tenth
    // merge ends the 10-minute budget part-way through the third page.
    for (const id of ids) store.heads.get(id)!.headShard = 'H00';
    const commit = store.commitMerge.bind(store);
    store.commitMerge = async (m) => {
      clock += 60_000;
      return commit(m);
    };
    const budget = {
      ...DEFAULT_REMERGE_BUDGET,
      pageSize: 4,
      shardsInParallel: 1,
      perShardInFlight: 1,
    };
    const first = await runRemerge(remergeDeps({ budget }));
    expect(first).toMatchObject({ passes: 0, merged: 10 });
    const current = (id: string) => store.heads.get(id)!.mergedState!.targetKey === target();
    expect(ids.map(current)).toEqual([...Array(10).fill(true), false, false]);
    expect(remerge.checkpoint!.cursors.H00!.assetId).toBe(ids[9]);
    // Progress is saved page by page, so a run that died would lose one page at most.
    expect(remerge.saves.map((c) => c.cursors.H00?.assetId)).toEqual([
      ids[3],
      ids[7],
      ids[9],
      ids[9],
    ]);
    // The next run starts there and merges exactly the two left, in its first pass.
    remerge.starts = [];
    store.commitMerge = commit;
    const second = await runRemerge(remergeDeps({ budget }));
    expect(remerge.starts[0]).toEqual(['H00', ids[9]]);
    expect(second).toMatchObject({ passes: 2, clean: true, merged: 2 });
    expect(ids.every(current)).toBe(true);
  });

  it("stops a long fold at its hard deadline and keeps its place, inside Lambda's limit", async () => {
    const [id] = await assets(1);
    // 250 reports the worker decided but could not project: three fold chunks are waiting.
    const queryPending = store.queryPending.bind(store);
    store.queryPending = async () => {
      throw new Error('simulated outage');
    };
    for (let i = 0; i < 250; i++)
      await processTodo(
        deps,
        ingest(
          observe('cmdb', {
            identifiers: { 'vm-id': 'vm-1' },
            attributes: { deviceName: `web-${i}`, hypervisor: 'hv-a', cpuCount: 2 },
          }),
        ),
      );
    store.queryPending = queryPending;
    newSchema();
    expect(store.heads.get(id!)).toMatchObject({ assignGen: 251, foldedGen: 1 });
    // Each fold chunk takes two simulated minutes; projections stop starting after one minute,
    // and folding stops at three.
    const advance = store.advanceFolded.bind(store);
    store.advanceFolded = async (a, from, to) => {
      clock += 2 * 60_000;
      return advance(a, from, to);
    };
    const budget = { ...DEFAULT_REMERGE_BUDGET, timeBudgetMs: 60_000, hardStopMs: 3 * 60_000 };
    const first = await runRemerge(remergeDeps({ budget }));
    expect(first).toMatchObject({ passes: 0, merged: 0, failed: 0 });
    expect(store.heads.get(id!)!.foldedGen).toBe(201);
    expect(clock).toBeLessThan(5 * 60_000);
    // The next run finishes the fold and merges the asset under the new rules.
    clock += 3600_000;
    const second = await runRemerge(remergeDeps({ budget }));
    expect(second).toMatchObject({ merged: 1, failed: 0 });
    expect(store.heads.get(id!)).toMatchObject({ assignGen: 251, foldedGen: 251 });
    expect(store.heads.get(id!)!.mergedState!.targetKey).toBe(target());
  });

  it('never merges back a record a newer merge engine published', async () => {
    const [id] = await assets(1);
    await runRemerge(remergeDeps()); // a clean pass at the start
    newSchema();
    // A deploy is moving to merge-3; this run is the old code, still running.
    const head = store.heads.get(id!)!;
    head.mergedState = { ...head.mergedState!, targetKey: target().replace('merge-2', 'merge-3') };
    expect(needsRemerge({ assetId: id!, mergedTarget: head.mergedState.targetKey }, target())).toBe(
      false,
    );
    const merges = store.merges;
    // Left alone, and counted: if merge-3 was rolled back, those records need a repair rebuild,
    // so the pass stays unclean and the backlog alarm fires.
    clock = 3600_000;
    const r = await runRemerge(remergeDeps());
    expect(r).toMatchObject({ merged: 0, newerEngine: 1, clean: false, passes: 1 });
    expect(r.backlogAgeSeconds).toBe(3600);
    expect(store.merges).toBe(merges);
    // Even when the index still showed it stale, the merge itself leaves it alone.
    const listHeads = remerge.listHeads.bind(remerge);
    remerge.listHeads = async (s, l, c) => {
      const page = await listHeads(s, l, c);
      return {
        ...page,
        entries: page.entries.map((e) => ({ assetId: e.assetId, mergedTarget: 'old' })),
      };
    };
    // And it is counted: the pass is not clean.
    expect(await runRemerge(remergeDeps())).toMatchObject({
      merged: 0,
      failed: 0,
      newerEngine: 1,
      clean: false,
    });
    expect(store.merges).toBe(merges);
  });

  it('stops a merge at its hard deadline before it writes anything', async () => {
    const [id] = await assets(1);
    newSchema();
    // Reading the source registration takes the run past its hard stop.
    const getRegistration = store.getRegistration.bind(store);
    store.getRegistration = async (s, v) => {
      clock += 14 * 60_000;
      return getRegistration(s, v);
    };
    const merges = store.merges;
    expect(await runRemerge(remergeDeps())).toMatchObject({ merged: 0, failed: 0, passes: 0 });
    expect(store.merges).toBe(merges);
    expect(store.heads.get(id!)!.mergedState!.targetKey).not.toBe(target());
    // The next run, with time to spare, merges it.
    store.getRegistration = getRegistration;
    clock += 3600_000;
    expect(await runRemerge(remergeDeps())).toMatchObject({ merged: 1, failed: 0 });
  });

  it("starts none of a merge's reads after its hard deadline", async () => {
    const occ = ingest(observe('cmdb'));
    await processTodo(deps, occ);
    await processTodo(deps, ingest(observe('hv')));
    const id = (decisionOf(occ) as { assetId: string }).assetId;
    expect(store.heads.get(id)!.sources).toHaveLength(2);
    newSchema();
    // The first source's registration read takes the run past its hard stop: the second is
    // never asked for.
    const getRegistration = store.getRegistration.bind(store);
    let reads = 0;
    store.getRegistration = async (s, v) => {
      reads++;
      clock += 14 * 60_000;
      return getRegistration(s, v);
    };
    expect(await runRemerge(remergeDeps())).toMatchObject({ merged: 0, failed: 0 });
    expect(reads).toBe(1);
  });

  it('backs off and retries a merge that loses a race, with a random wait that grows', async () => {
    const [id] = await assets(1);
    newSchema();
    // Another transaction on the same item cancels the first three commits.
    const commit = store.commitMerge.bind(store);
    let lost = 0;
    store.commitMerge = async (m) => (lost++ < 3 ? 'conflict' : commit(m));
    expect(await runRemerge(remergeDeps())).toMatchObject({ merged: 1, failed: 0 });
    expect(store.heads.get(id!)!.mergedState!.targetKey).toBe(target());
    expect(slept).toHaveLength(3);
    slept.forEach((ms, attempt) => expect(ms).toBeLessThan(50 * 2 ** attempt));
    expect(slept.every((ms) => ms >= 0)).toBe(true);
  });

  it('stops part-way through a fold chunk at its hard deadline, writing nothing of it', async () => {
    const [id] = await assets(1);
    const queryPending = store.queryPending.bind(store);
    store.queryPending = async () => {
      throw new Error('simulated outage');
    };
    for (let i = 0; i < 150; i++)
      await processTodo(
        deps,
        ingest(
          observe('cmdb', {
            identifiers: { 'vm-id': 'vm-1' },
            attributes: { deviceName: `web-${i}`, hypervisor: 'hv-a', cpuCount: 2 },
          }),
        ),
      );
    store.queryPending = queryPending;
    newSchema();
    // Each occurrence takes a simulated second to load: the first chunk of 100 ends at 100 s,
    // and the second must stop at the 130-second hard stop, not run on to 150.
    const getObservationItem = store.getObservationItem.bind(store);
    store.getObservationItem = async (o) => {
      clock += 1000;
      return getObservationItem(o);
    };
    const budget = { ...DEFAULT_REMERGE_BUDGET, timeBudgetMs: 60_000, hardStopMs: 130_000 };
    expect(await runRemerge(remergeDeps({ budget }))).toMatchObject({ merged: 0, failed: 0 });
    expect(store.heads.get(id!)).toMatchObject({ assignGen: 151, foldedGen: 101 });
    expect(clock).toBe(130_000);
  });

  it('treats a malformed or future-dated checkpoint as corruption, and starts over', async () => {
    await assets(2);
    await runRemerge(remergeDeps());
    const valid = remerge.checkpoint!;
    for (const raw of [{ target: 'x' }, { ...valid, lastCleanAt: '2099-01-01T00:00:00.000Z' }]) {
      remerge.raw = raw;
      emitted = [];
      const r = await runRemerge(remergeDeps());
      expect(emitted[0]).toMatchObject({ Corruption: 1, RemergeRuns: 1 });
      // Every asset is current, so the fresh pass is clean at once and the age resets.
      expect(r).toMatchObject({ passes: 1, clean: true, backlogAgeSeconds: 0 });
      remerge.raw = undefined;
    }
    // A pass left unclean after corruption ages from the epoch, so its alarm fires.
    newSchema();
    const getAllViews = store.getAllViews.bind(store);
    store.getAllViews = async () => {
      throw new Error('simulated read failure');
    };
    remerge.raw = { target: 'x' };
    const r = await runRemerge(remergeDeps());
    expect(r.clean).toBe(false);
    expect(r.backlogAgeSeconds).toBeGreaterThan(50 * 365 * 86400);
    store.getAllViews = getAllViews;
  });

  it('reads a malformed checkpoint or cursor as none', () => {
    const cursor = { pk: 'ASSET#a', sk: 'HEAD', headShard: 'H03', assetId: 'a' };
    expect(parseCursor('H03', cursor)).toEqual(cursor);
    expect(parseCursor('H04', cursor)).toBeUndefined();
    expect(parseCursor('H03', { ...cursor, pk: 'ASSET#b' })).toBeUndefined();
    expect(parseCursor('H03', { ...cursor, extra: 'x' })).toBeUndefined();
    expect(parseCursor('H03', { ...cursor, assetId: 1 })).toBeUndefined();
    const good: RemergeCheckpoint = {
      target: 't',
      done: ['H00'],
      cursors: { H03: cursor },
      changed: 1,
      failed: 0,
      newer: 0,
      passStartedAt: '2026-10-27T12:00:00.000Z',
      lastCleanAt: '2026-10-27T11:00:00.000Z',
    };
    expect(parseCheckpoint(good)).toEqual(good);
    // One saved before `newer` was counted reads as none newer.
    const older: Partial<RemergeCheckpoint> = { ...good };
    delete older.newer;
    expect(parseCheckpoint(older)).toEqual(good);
    for (const bad of [
      { ...good, done: [...HEAD_SHARDS] },
      { ...good, done: ['X99'] },
      { ...good, done: ['H00', 'H00'] },
      { ...good, cursors: { H04: cursor } },
      { ...good, changed: -1 },
      { ...good, newer: 'x' },
      { ...good, lastCleanAt: 'yesterday' },
      { ...good, target: 7 },
      null,
      [],
    ])
      expect(parseCheckpoint(bad)).toBeUndefined();
  });
});

describe('stored evidence that fails its frozen rules is named by field and type only', () => {
  const recorded = () => {
    const lines: string[] = [];
    deps = { ...deps, log: createLogger({ service: 'processing' }, (l) => lines.push(l)) };
    return lines;
  };
  const stored = (occ: { observationId: string }) =>
    store.observations.get(`cmdb|${occ.observationId}`)!.observation as unknown as {
      attributes: Record<string, unknown>;
      identifiers: Record<string, unknown>[];
      sourceRegistryVersion: unknown;
    };

  it("a known field holding a value its definition refuses, and an identifier that fails ingestion's checks", async () => {
    const lines = recorded();
    // A confidential value in a pick-list field: the field's own message would repeat the value
    // and list the allowed ones.
    const VALUE = 'CANARY-stored-value-4Jq';
    const valued = ingest(observe('cmdb'));
    stored(valued).attributes.environment = VALUE;
    expect(await processTodo(deps, valued)).toBe('stopped');
    // A hostname stored as its value normalized, but not a hostname: the check's own message
    // would repeat the normalized form.
    const IDENT = 'canary_ident_8zr!';
    const named = ingest(
      observe('cmdb', { identifiers: { 'vm-id': 'vm-0001', hostname: 'web-01' } }),
    );
    const host = stored(named).identifiers.find((i) => i.type === 'hostname')!;
    host.value = IDENT;
    host.normalized = normalize('hostname', IDENT);
    expect(await processTodo(deps, named)).toBe('stopped');
    expect(deps.metrics).toMatchObject({ ValidationFailures: 2 });
    const text = lines.join('\n');
    expect(text).toMatch(/attribute environment holds a value its field does not allow/);
    expect(text).toMatch(/identifier hostname fails its type's checks/);
    for (const secret of [VALUE, 'canary_ident', 'staging', 'production'])
      expect(text).not.toContain(secret);
  });

  it('a stored source registry version that is not one is refused before any registry read', async () => {
    const lines = recorded();
    let registryReads = 0;
    const getRegistration = store.getRegistration.bind(store);
    store.getRegistration = async (...a) => {
      registryReads++;
      return getRegistration(...a);
    };
    const CANARY = 'CANARY-registry-6Ls';
    for (const bad of [['01J00000000000000000000000'], 1, { v: CANARY }, CANARY, null]) {
      const occ = ingest(observe('cmdb'));
      stored(occ).sourceRegistryVersion = bad;
      expect(await processTodo(deps, occ), JSON.stringify(bad)).toBe('stopped');
    }
    expect(registryReads).toBe(0);
    expect(lines).toHaveLength(5);
    for (const l of lines) expect(l).toMatch(/invalid source registry version/);
    expect(lines.join('\n')).not.toContain(CANARY);
  });

  it('a failure that is not a validation failure is logged by its category, never its text', async () => {
    const lines = recorded();
    const CANARY = 'CANARY-storage-text-1Qe';
    store.getObservationItem = async () => {
      throw Object.assign(new Error(`failed on ${CANARY}`), { name: CANARY });
    };
    const occ = ingest(observe('cmdb'));
    expect(await processTodo(deps, occ)).toBe('retry');
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ errorCategory: 'other' });
    expect(lines.join('\n')).not.toContain(CANARY);
  });
});

describe('no processing, sweep or archive log line carries an error text', () => {
  it("logs a failure's category, never its message, name or stack", () => {
    // Operator CLIs print to the operator's own terminal and are not logs.
    const root = new URL('../src/', import.meta.url);
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
      (f) =>
        /^(processing|archive|rebuild)\/|^sweep\.ts$/.test(f) &&
        f.endsWith('.ts') &&
        !f.endsWith('-cli.ts'),
    );
    expect(files.length).toBeGreaterThan(20);
    const offenders = files.filter((f) =>
      /\(err as Error\)\.(message|name|stack)|errorName:/.test(
        readFileSync(new URL(f, root), 'utf8'),
      ),
    );
    expect(offenders).toEqual([]);
  });
});
