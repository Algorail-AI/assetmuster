import { readFileSync } from 'node:fs';
import { MAX_OBSERVATION_BYTES, parseConfigText, UNSTORABLE_NUMBER_MESSAGE } from '@muster/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { archiveShard } from '../src/archive/shard.js';
import { createHandler as createIngestHandler } from '../src/ingest/handler.js';
import { ingest, TOO_LARGE_TO_STORE, type IngestDeps } from '../src/ingest/service.js';
import { createLogger } from '../src/logging.js';
import { occurrenceArchiveBody } from '../src/occurrence.js';
import { admissionItemBytes, MAX_ITEM_BYTES } from '../src/store/item-size.js';
import { archivedObservationItem, observationItem } from '../src/store/observation-item.js';
import type { CollectorRecord, SourceRecord } from '../src/store/types.js';
import { referenceItemBytes } from './dynamo-item-size.js';
import { FakeControlStore, FakeEvidenceStore, FakeObservationStore, silentLog } from './fakes.js';

const SCHEMA = parseConfigText(
  readFileSync(new URL('../../config/example-schema.yaml', import.meta.url), 'utf8'),
);
const OBS = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../config/example-observations/${name}`, import.meta.url), 'utf8'),
  ) as Record<string, unknown>;

const source: SourceRecord = {
  sourceId: 'example-cmdb',
  displayName: 'Example CMDB',
  enabled: true,
  defaultObservationMode: 'snapshot',
  allowedAssetTypes: [],
  allowedFields: [],
  authoritativeFields: [],
  defaultPriority: 100,
  registryVersion: 'pending',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const collector: CollectorRecord = {
  collectorId: 'example-collector-01',
  displayName: 'c',
  sourceIds: ['example-cmdb'],
  clientId: 'client-1',
  registryVersion: 'pending',
  enabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

let control: FakeControlStore;
let observations: FakeObservationStore;
let evidence: FakeEvidenceStore;
let deps: IngestDeps;

beforeEach(async () => {
  control = new FakeControlStore();
  observations = new FakeObservationStore();
  evidence = new FakeEvidenceStore();
  await control.putSource(source);
  await control.putSchema(SCHEMA, '2026-01-01T00:00:00.000Z');
  deps = {
    control,
    observations,
    evidence,
    log: silentLog,
    maxBatchSize: 3,
    observationHotDays: 400,
    newInstance: () => '01J00000000000000000000000',
    now: () => new Date('2026-09-09T12:00:00Z'),
  };
});

const req = (body: unknown, batch = false, c = collector) => ({
  requestId: 'req-1',
  clientRequestId: 'client-42',
  collector: c,
  body,
  rawBody: Buffer.from(JSON.stringify(body)),
  batch,
});

describe('ingest', () => {
  it('accepts a valid single observation and writes evidence, item, and message in order', async () => {
    const r = await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    expect(r.statusCode).toBe(202);
    expect(r.body.accepted).toBe(1);
    expect(r.body.results[0]).toMatchObject({
      index: 0,
      status: 'accepted',
      observationId: 'cmdb-vm-000123-20260907T153120Z',
    });
    expect(evidence.raw).toHaveLength(1);
    expect(observations.items.size).toBe(1);
    const stored = [...observations.items.values()][0]!;
    expect(stored.observation.sourceRegistryVersion).toBe(
      (await control.getSource('example-cmdb'))!.registryVersion,
    );
    expect(stored.observation.receivedAt).toBe('2026-09-09T12:00:00.000000000Z');
    // No expiry at ingestion (ADR-0011): an instance and a pending shard instead.
    expect(stored).not.toHaveProperty('ttl');
    expect(stored.instance).toBe('01J00000000000000000000000');
    expect(stored.archivePending).toBe(archiveShard('cmdb-vm-000123-20260907T153120Z'));
    expect(evidence.observations).toHaveLength(1);
    expect(stored.observation.schemaRevision).toBe('1');
    expect(stored.observation.collectorId).toBe('example-collector-01');
    expect(observations.receipts[0]).toMatchObject({
      sourceId: 'example-cmdb',
      requestId: 'req-1',
      accepted: 1,
      duplicate: 0,
      rejected: 0,
    });
    expect(control.touches).toEqual([
      { sourceId: 'example-cmdb', at: '2026-09-09T12:00:00.000Z', ok: true },
    ]);
  });

  it('writes a to-do with the observation, freezes hotUntil, and archives the version-2 occurrence', async () => {
    await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    const stored = [...observations.items.values()][0]!;
    // receivedAt 2026-09-09T12:00:00Z plus 400 days.
    expect(stored.hotUntil).toBe(Date.parse('2026-09-09T12:00:00Z') / 1000 + 400 * 86_400);
    expect(observations.todos).toEqual([
      {
        sourceId: 'example-cmdb',
        observationId: 'cmdb-vm-000123-20260907T153120Z',
        instance: '01J00000000000000000000000',
        receivedAt: stored.observation.receivedAt,
      },
    ]);
    expect(evidence.occurrences).toEqual([
      {
        observation: stored.observation,
        instance: stored.instance,
        receivedAt: stored.observation.receivedAt,
        hotUntil: stored.hotUntil,
      },
    ]);
  });

  it('archives exactly the bytes the archiver rebuilds from the stored item', async () => {
    await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    const stored = [...observations.items.values()][0]!;
    // The archiver (confirm.ts) builds the object from the item: its observation, instance,
    // hotUntil, and the receivedAt attribute, which the store copies from the observation.
    const rebuilt = occurrenceArchiveBody({
      observation: stored.observation,
      instance: stored.instance,
      receivedAt: stored.observation.receivedAt,
      hotUntil: stored.hotUntil,
    });
    expect(occurrenceArchiveBody(evidence.occurrences[0]!)).toBe(rebuilt);
  });

  it('applies a hot-window change only to observations received after it', async () => {
    await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    const first = [...observations.items.values()][0]!.hotUntil;
    deps.observationHotDays = 30;
    deps.newInstance = () => '01J00000000000000000000001';
    const other = { ...OBS('valid/virtual-system-snapshot.json'), observationId: 'second-one' };
    await ingest(deps, req(other));
    const [a, b] = [...observations.items.values()];
    expect(a!.hotUntil).toBe(first);
    expect(b!.hotUntil).toBe(Date.parse('2026-09-09T12:00:00Z') / 1000 + 30 * 86_400);
  });

  it('is idempotent: a resubmitted observation is a duplicate, never an overwrite', async () => {
    await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    const again = {
      ...OBS('valid/virtual-system-snapshot.json'),
      observedAt: '2026-09-08T00:00:00Z',
    };
    const r = await ingest(deps, req(again));
    expect(r.statusCode).toBe(202);
    expect(r.body.duplicate).toBe(1);
    expect(observations.items.size).toBe(1);
    // No second to-do: the duplicate's transaction never committed.
    expect(observations.todos).toHaveLength(1);
    expect([...observations.items.values()][0]!.observation.observedAt).toBe(
      '2026-09-07T15:31:20.000000000Z',
    );
    expect(evidence.raw).toHaveLength(2);
  });

  it('rejects an invalid single observation with per-field problems and keeps the raw request', async () => {
    const r = await ingest(deps, req(OBS('invalid/bad-values.json')));
    expect(r.statusCode).toBe(400);
    expect(r.body.rejected).toBe(1);
    expect(r.body.results[0]?.problems?.map((p) => p.path)).toContain('attributes.cpuCount');
    expect(observations.items.size).toBe(0);
    expect(evidence.raw).toHaveLength(1);
    expect(control.touches[0]?.ok).toBe(false);
  });

  it('reports partial success for a batch, including in-request duplicates', async () => {
    const good = OBS('valid/virtual-system-snapshot.json');
    const bad = { ...OBS('invalid/bad-values.json'), sourceId: 'example-cmdb' };
    const r = await ingest(deps, req([good, bad, good], true));
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ accepted: 1, rejected: 1, duplicate: 1 });
    expect(r.body.results.map((x) => x.status)).toEqual(['accepted', 'rejected', 'duplicate']);
    expect(observations.receipts[0]).toMatchObject({ accepted: 1, duplicate: 1, rejected: 1 });
  });

  it('returns 400 for a batch where nothing was usable', async () => {
    const bad = { ...OBS('invalid/bad-values.json'), sourceId: 'example-cmdb' };
    const r = await ingest(deps, req([bad], true));
    expect(r.statusCode).toBe(400);
  });

  it('enforces the batch size limit before doing any work', async () => {
    const good = OBS('valid/virtual-system-snapshot.json');
    const r = await ingest(deps, req([good, good, good, good], true));
    expect(r.statusCode).toBe(413);
    expect(evidence.raw).toHaveLength(0);
  });

  it('refuses mixed sources, unknown sources, disabled sources, and unauthorized collectors', async () => {
    const good = OBS('valid/virtual-system-snapshot.json');
    const other = { ...good, sourceId: 'example-scanner' };
    expect((await ingest(deps, req([good, other], true))).statusCode).toBe(400);
    expect(
      (await ingest(deps, req(other, false, { ...collector, sourceIds: ['example-scanner'] })))
        .statusCode,
    ).toBe(404);
    expect(
      (await ingest(deps, req(good, false, { ...collector, sourceIds: ['example-scanner'] })))
        .statusCode,
    ).toBe(403);
    await control.putSource({ ...source, enabled: false });
    expect((await ingest(deps, req(good))).statusCode).toBe(403);
    await control.putSource({ ...source });
    expect(
      (await ingest(deps, req(good, false, { ...collector, enabled: false }))).statusCode,
    ).toBe(403);
  });

  it("logs a refused source as a reason code, naming it only when it is a registered source's id", async () => {
    // A source id the collector may not use is the caller's text: well formed or not, it may be
    // something confidential typed in the wrong place. Only a registered source's id is logged.
    const CANARY = 'canary-secret-source-9x';
    const lines: string[] = [];
    const log = createLogger({ service: 'ingest' }, (l) => lines.push(l));
    const withLog = { ...deps, log };
    const good = OBS('valid/virtual-system-snapshot.json');
    const narrowed = { ...collector, sourceIds: ['some-other-source'] };
    for (const sourceId of [CANARY, `Not A Source Id ${CANARY}!`]) {
      const r = await ingest(withLog, req({ ...good, sourceId }, false, narrowed));
      expect(r.statusCode).toBe(403);
      const line = JSON.parse(lines.at(-1)!);
      expect(line).toMatchObject({
        level: 'warn',
        reason: 'source-not-allowed',
        sourceKnown: false,
      });
      expect(line).not.toHaveProperty('sourceId');
      expect(lines.at(-1)).not.toContain(CANARY);
      // The response does not repeat the unconfirmed id either: a fixed message.
      expect(JSON.stringify(r.body)).not.toContain(CANARY);
      expect(r.body.error).toBe('this collector may not submit for that source');
    }
    // A registered source the collector may not use is named.
    const r = await ingest(withLog, req(good, false, narrowed));
    expect(r.statusCode).toBe(403);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({
      reason: 'source-not-allowed',
      sourceKnown: true,
      sourceId: 'example-cmdb',
    });
  });

  it('still refuses a source the collector may not use, and logs it, when the lookup for the log fails', async () => {
    const lines: string[] = [];
    const log = createLogger({ service: 'ingest' }, (l) => lines.push(l));
    const failing = Object.create(control) as FakeControlStore;
    failing.getSource = async () => {
      throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
    };
    const good = OBS('valid/virtual-system-snapshot.json');
    const r = await ingest(
      { ...deps, control: failing, log },
      req(good, false, { ...collector, sourceIds: ['some-other-source'] }),
    );
    expect(r.statusCode).toBe(403);
    expect(r.body.error).toBe('this collector may not submit for that source');
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({
      level: 'warn',
      reason: 'source-not-allowed',
      sourceKnown: false,
    });
    expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('sourceId');
    expect(evidence.raw).toHaveLength(0);
  });

  it('refuses to ingest without an active schema', async () => {
    control.schemas = [];
    const r = await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    expect(r.statusCode).toBe(503);
  });

  it('applies the source registration (allowed fields) to validation', async () => {
    await control.putSource({
      ...source,
      allowedFields: ['deviceName', 'subsystem'],
    });
    const r = await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    expect(r.statusCode).toBe(400);
    expect(r.body.results[0]?.problems?.[0]?.message).toBe(
      'this source is not registered to report this field',
    );
  });

  it('surfaces storage failures rather than reporting success; a retry commits and archives', async () => {
    observations.failNext = true;
    await expect(ingest(deps, req(OBS('valid/virtual-system-snapshot.json')))).rejects.toThrow(
      /simulated/,
    );
    expect(evidence.observations).toHaveLength(0); // nothing archived without a committed item
    const retry = await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    expect(retry.body.accepted).toBe(1);
    expect(evidence.observations).toHaveLength(1);
  });

  it('repairs a missing archive on duplicate, from the committed item, never from the resubmission', async () => {
    evidence.failArchiveNext = true;
    await expect(ingest(deps, req(OBS('valid/virtual-system-snapshot.json')))).rejects.toThrow(
      /S3/,
    );
    expect(observations.items.size).toBe(1);
    expect(evidence.observations).toHaveLength(0);
    const changed = {
      ...OBS('valid/virtual-system-snapshot.json'),
      observedAt: '2026-09-08T00:00:00Z',
    };
    const r = await ingest(deps, req(changed));
    expect(r.body.duplicate).toBe(1);
    expect(evidence.observations).toHaveLength(1);
    expect(evidence.observations[0]!.observedAt).toBe('2026-09-07T15:31:20.000000000Z');
    expect(evidence.observations[0]!).toEqual([...observations.items.values()][0]!.observation);
    // The repair archives the committed occurrence, under its own instance and hotUntil.
    expect(evidence.occurrences[0]!.instance).toBe([...observations.items.values()][0]!.instance);
    expect(evidence.occurrences[0]!.hotUntil).toBe([...observations.items.values()][0]!.hotUntil);
  });

  it('refuses to repair the archive of an item that predates ADR-0017 (no hotUntil)', async () => {
    await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    const item = [...observations.items.values()][0]!;
    delete (item as { hotUntil?: number }).hotUntil;
    await expect(ingest(deps, req(OBS('valid/virtual-system-snapshot.json')))).rejects.toThrow(
      /predates ADR-0017/,
    );
  });

  it('stamps the authenticated collector and rejects a forged one', async () => {
    const forged = { ...OBS('valid/virtual-system-snapshot.json'), collectorId: 'someone-else' };
    const r = await ingest(deps, req(forged));
    expect(r.statusCode).toBe(400);
    expect(r.body.results[0]?.problems?.[0]?.path).toBe('collectorId');
    const omitted = { ...OBS('valid/virtual-system-snapshot.json') };
    delete omitted.collectorId;
    const ok = await ingest(deps, req(omitted));
    expect(ok.body.accepted).toBe(1);
    expect([...observations.items.values()][0]!.observation.collectorId).toBe(
      'example-collector-01',
    );
  });

  it('freezes the registry version stamped on the source record it was validated under', async () => {
    const committed = await control.putSource({ ...source });
    control.registryVersion = 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ'; // a newer registry version must not leak in
    const r = await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    expect(r.body.accepted).toBe(1);
    expect([...observations.items.values()][0]!.observation.sourceRegistryVersion).toBe(committed);
  });

  it('never sends a malformed observation id to storage, and still processes the rest of the batch', async () => {
    const looked: string[] = [];
    const realGet = observations.getObservation.bind(observations);
    observations.getObservation = async (s, id) => {
      looked.push(id);
      return realGet(s, id);
    };
    const valid = OBS('valid/virtual-system-snapshot.json') as Record<string, unknown>;
    const body = [{ ...valid, observationId: 'x'.repeat(1025) }, valid];
    const r = await ingest(deps, req(body, true));
    expect(r.body.accepted).toBe(1);
    expect(r.body.rejected).toBe(1);
    expect(looked).toEqual([]);
  });

  it('fails retryably when a duplicate cannot be read back, instead of reporting success', async () => {
    await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    observations.getObservation = async () => undefined; // simulate a read that misses the committed item
    await expect(ingest(deps, req(OBS('valid/virtual-system-snapshot.json')))).rejects.toThrow(
      /could not be read back/,
    );
  });

  it('repairs the archive of a committed observation even when current rules would now reject it', async () => {
    evidence.failArchiveNext = true;
    await expect(ingest(deps, req(OBS('valid/virtual-system-snapshot.json')))).rejects.toThrow(
      /S3/,
    );
    expect(evidence.observations).toHaveLength(0);
    // Narrow the source's allowed fields so the same body no longer validates.
    await control.putSource({
      ...source,
      allowedFields: ['deviceName'],
    });
    const r = await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    expect(r.statusCode).toBe(202);
    expect(r.body.duplicate).toBe(1);
    expect(evidence.observations).toHaveLength(1);
    expect(evidence.observations[0]!).toEqual([...observations.items.values()][0]!.observation);
    // The repair archives the committed occurrence, under its own instance and hotUntil.
    expect(evidence.occurrences[0]!.instance).toBe([...observations.items.values()][0]!.instance);
    expect(evidence.occurrences[0]!.hotUntil).toBe([...observations.items.values()][0]!.hotUntil);
  });

  it('refuses to repair the archive of an item that predates ADR-0017 (no hotUntil)', async () => {
    await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    const item = [...observations.items.values()][0]!;
    delete (item as { hotUntil?: number }).hotUntil;
    await expect(ingest(deps, req(OBS('valid/virtual-system-snapshot.json')))).rejects.toThrow(
      /predates ADR-0017/,
    );
  });
});

describe('ingest: each observation refused on its own', () => {
  it('refuses a clock running ahead and a number it cannot keep exactly, and stores the rest', async () => {
    const valid = OBS('valid/virtual-system-snapshot.json');
    const body = [
      // Exactly 5 minutes after receipt (2026-09-09T12:00:00Z): accepted.
      { ...valid, observedAt: '2026-09-09T13:05:00+01:00' },
      { ...valid, observationId: 'ahead-1', observedAt: '2026-09-09T12:05:00.000000001Z' },
      {
        ...valid,
        observationId: 'inexact-1',
        attributes: { ...(valid.attributes as object), memoryGiB: 9007199254740992 },
      },
    ];
    const r = await ingest(deps, req(body, true));
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ accepted: 1, duplicate: 0, rejected: 2 });
    expect(r.body.results).toEqual([
      { index: 0, observationId: valid.observationId, status: 'accepted' },
      {
        index: 1,
        observationId: 'ahead-1',
        status: 'rejected',
        problems: [
          {
            path: 'observedAt',
            message:
              "is more than 5 minutes after the request was received; check the collector's clock",
          },
        ],
      },
      {
        index: 2,
        observationId: 'inexact-1',
        status: 'rejected',
        problems: [{ path: 'attributes.memoryGiB', message: UNSTORABLE_NUMBER_MESSAGE }],
      },
    ]);
    expect([...observations.items.keys()]).toEqual([`example-cmdb ${valid.observationId}`]);
    expect(evidence.observations.map((o) => o.observationId)).toEqual([valid.observationId]);
  });

  it('repairs a refused retry from its one read of the committed item, though the item is gone a moment later', async () => {
    // Committed, but its archive write failed.
    const valid = OBS('valid/virtual-system-snapshot.json');
    evidence.failArchiveNext = true;
    await expect(ingest(deps, req(valid))).rejects.toThrow(/S3/);
    const committed = [...observations.items.values()][0]!;
    // From now on the hot item expires right after it is read: any second read finds nothing.
    let reads = 0;
    const realGet = observations.getObservation.bind(observations);
    observations.getObservation = async (s, id) => {
      reads++;
      const got = await realGet(s, id);
      observations.items.delete(`${s} ${id}`);
      return got;
    };
    // The retry is now refused for its time; the next item in the batch is valid.
    const body = [
      { ...valid, observedAt: '2026-09-09T13:00:00Z' },
      { ...valid, observationId: 'after-the-retry' },
    ];
    const r = await ingest(deps, req(body, true));
    expect(r.statusCode).toBe(200);
    expect(r.body.results).toEqual([
      { index: 0, observationId: valid.observationId, status: 'duplicate' },
      { index: 1, observationId: 'after-the-retry', status: 'accepted' },
    ]);
    expect(reads).toBe(1);
    // Archived from that read, never from the resubmission.
    expect(evidence.occurrences[0]).toEqual({
      observation: committed.observation,
      instance: committed.instance,
      receivedAt: committed.observation.receivedAt,
      hotUntil: committed.hotUntil,
    });
    expect(evidence.observations.map((o) => o.observationId)).toEqual([
      valid.observationId,
      'after-the-retry',
    ]);
  });
});

describe('ingest: the stored-size bound', () => {
  // 249 object fields and a string to pad with: enough to reach DynamoDB's item limit while the
  // observation's JSON stays under the shared validator's 300 KiB.
  const FIELDS = Array.from({ length: 249 }, (_, i) => `f${String(i).padStart(3, '0')}`);
  const BIG_SCHEMA = {
    schemaVersion: '1.0',
    assetTypes: [{ name: 'blob', label: 'Blob' }],
    identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
    fields: [
      { name: 'pad', label: 'p', type: 'string' },
      ...FIELDS.map((name) => ({ name, label: name, type: 'object' })),
    ],
  };
  // Short negative numbers nested in lists: DynamoDB counts each about 1.8 times its JSON.
  const nested = (n: number) => ({ a: Array.from({ length: n }, () => [[[-1]]]) });
  const attributes = (perField: number | ((i: number) => number), pad: string) => ({
    pad,
    ...Object.fromEntries(
      FIELDS.map((f, i) => [f, nested(typeof perField === 'number' ? perField : perField(i))]),
    ),
  });
  // Ids of one length, so every item's keys and shard label weigh the same.
  const blob = (id: string, attrs: Record<string, unknown>) => ({
    sourceId: 'example-cmdb',
    observationId: id,
    observedAt: '2026-09-09T11:00:00Z',
    assetType: 'blob',
    identifiers: { k: 'blob-k' },
    attributes: attrs,
  });
  type Stored = ReturnType<FakeObservationStore['items']['get']> & {};
  const housekeepingOf = (s: Stored) => ({
    instance: s.instance,
    archivePending: s.archivePending,
    hotUntil: s.hotUntil,
  });
  const itemOf = (s: Stored) => observationItem(s.observation, housekeepingOf(s));
  const boundOf = (s: Stored) => admissionItemBytes(archivedObservationItem(itemOf(s)));
  const stored = (id: string) => observations.items.get(`example-cmdb ${id}`);

  beforeEach(async () => {
    await control.putSchema(BIG_SCHEMA, '2026-02-01T00:00:00.000Z');
  });

  /** Ingest one observation and return its stored item's bound. */
  const probe = async (id: string, attrs: Record<string, unknown>) => {
    const r = await ingest(deps, req(blob(id, attrs)));
    expect(r.body.accepted, JSON.stringify(r.body.results)).toBe(1);
    return boundOf(stored(id)!);
  };

  /** Attributes whose stored item's bound is exactly DynamoDB's limit, found by measuring. */
  const atTheLimit = async () => {
    const first = await probe('blob-0000', attributes(90, 'a'));
    // About 17 bytes an entry: spread what is left over the fields, then measure again.
    const entries = Math.floor((MAX_ITEM_BYTES - first - 300) / 17);
    const counts = (i: number) =>
      90 + Math.floor(entries / FIELDS.length) + (i < entries % FIELDS.length ? 1 : 0);
    const second = await probe('blob-000a', attributes(counts, 'a'));
    expect(MAX_ITEM_BYTES - second).toBeGreaterThan(0);
    expect(MAX_ITEM_BYTES - second).toBeLessThan(1000);
    return (extra: number) => attributes(counts, 'a'.repeat(1 + MAX_ITEM_BYTES - second + extra));
  };

  it('stores an item at the limit and refuses one byte more, counting the archived form and the collector', async () => {
    const at = await atTheLimit();
    const fits = await ingest(deps, req(blob('blob-0001', at(0))));
    expect(fits.body.accepted).toBe(1);
    const s = stored('blob-0001')!;
    // The collector's id is part of the item measured; the archiver's mark is the larger form.
    expect(s.observation.collectorId).toBe(collector.collectorId);
    expect(boundOf(s)).toBe(MAX_ITEM_BYTES);
    expect(admissionItemBytes(itemOf(s))).toBeLessThan(MAX_ITEM_BYTES);
    // DynamoDB's own count, as written and as the archiver leaves it, is within the limit.
    expect(referenceItemBytes(itemOf(s))).toBeLessThanOrEqual(admissionItemBytes(itemOf(s)));
    const archived = { ...itemOf(s), ttl: s.hotUntil, archivedAt: new Date().toISOString() };
    delete (archived as { archivePending?: unknown }).archivePending;
    expect(referenceItemBytes(archived)).toBeLessThanOrEqual(MAX_ITEM_BYTES);
    // Under the shared validator's JSON limit: only this bound refuses the next one.
    expect(Buffer.byteLength(JSON.stringify(s.observation))).toBeLessThan(MAX_OBSERVATION_BYTES);

    const raw = evidence.raw.length;
    const over = await ingest(deps, req(blob('blob-0002', at(1))));
    expect(over.statusCode).toBe(400);
    expect(over.body.results).toEqual([
      { index: 0, observationId: 'blob-0002', status: 'rejected', problems: [TOO_LARGE_TO_STORE] },
    ]);
    expect(stored('blob-0002')).toBeUndefined();
    expect(evidence.raw).toHaveLength(raw + 1); // the request itself is still kept
    expect(evidence.observations.map((o) => o.observationId)).not.toContain('blob-0002');
  });

  it('refuses a fixture DynamoDB would store (395 to 400 KB by its count): the bound is at least that count', async () => {
    // What this proves: for nested short negative numbers, the admission bound is at least
    // DynamoDB's documented count, as written and as archived. It does not prove DynamoDB stores
    // the item; ingestion refuses it, as the bound is generous, and the test asserts that.
    // A small one stored, to take the item ingestion builds; then its attributes replaced.
    expect((await ingest(deps, req(blob('blob-0005', attributes(1, 'a'))))).body.accepted).toBe(1);
    const s = stored('blob-0005')!;
    const itemWith = (attrs: Record<string, unknown>) =>
      observationItem({ ...s.observation, attributes: attrs } as never, housekeepingOf(s));
    const archivedNow = (item: Record<string, unknown>) => {
      const a: Record<string, unknown> = {
        ...item,
        ttl: s.hotUntil,
        archivedAt: new Date().toISOString(),
      };
      delete a.archivePending;
      return a;
    };
    // Grown to between 395 and 400 KB by DynamoDB's count, archived: one more entry, one
    // more [[[-1]]], is 16 bytes by that count.
    const base = referenceItemBytes(archivedNow(itemWith(attributes(95, 'a'))));
    const entries = Math.ceil((395 * 1024 + 100 - base) / 16);
    const attrs = attributes(
      (i) => 95 + Math.floor(entries / FIELDS.length) + (i < entries % FIELDS.length ? 1 : 0),
      'a',
    );
    const item = itemWith(attrs);
    const reference = referenceItemBytes(archivedNow(item));
    expect(reference).toBeGreaterThanOrEqual(395 * 1024);
    expect(reference).toBeLessThanOrEqual(400 * 1024);
    expect(Buffer.byteLength(JSON.stringify(item.observation))).toBeLessThan(MAX_OBSERVATION_BYTES);
    // The bound is at least DynamoDB's count, as written and as archived.
    expect(admissionItemBytes(item)).toBeGreaterThanOrEqual(referenceItemBytes(item));
    expect(admissionItemBytes(archivedObservationItem(item))).toBeGreaterThanOrEqual(reference);
    // And generous: DynamoDB would take this one, but ingestion refuses it, and stores nothing.
    const r = await ingest(deps, req(blob('blob-0006', attrs)));
    expect(r.statusCode).toBe(400);
    expect(r.body.results).toEqual([
      { index: 0, observationId: 'blob-0006', status: 'rejected', problems: [TOO_LARGE_TO_STORE] },
    ]);
    expect(stored('blob-0006')).toBeUndefined();
    expect(evidence.observations.map((o) => o.observationId)).not.toContain('blob-0006');
  });

  it('refuses an item DynamoDB would refuse, and stores the rest of the batch, a valid one of the same id included', async () => {
    const big = attributes(112, 'a');
    const body = [blob('blob-0003', big), blob('blob-0003', attributes(1, 'a'))];
    const r = await ingest(deps, req(body, true));
    expect(r.statusCode).toBe(200);
    expect(r.body.results).toEqual([
      { index: 0, observationId: 'blob-0003', status: 'rejected', problems: [TOO_LARGE_TO_STORE] },
      { index: 1, observationId: 'blob-0003', status: 'accepted' },
    ]);
    // By DynamoDB's own count the refused one is over the limit, though its JSON is not.
    const s = stored('blob-0003')!;
    const refused = observationItem(
      { ...s.observation, attributes: big } as never,
      housekeepingOf(s),
    );
    expect(referenceItemBytes(refused)).toBeGreaterThan(MAX_ITEM_BYTES);
    expect(Buffer.byteLength(JSON.stringify(refused.observation))).toBeLessThan(
      MAX_OBSERVATION_BYTES,
    );
    expect(evidence.observations.map((o) => o.observationId)).toEqual(['blob-0003']);
    expect(evidence.observations[0]!.attributes).toEqual(s.observation.attributes);
  });

  it('answers a retry of a committed observation as a duplicate, and repairs its archive, though it is now too large', async () => {
    evidence.failArchiveNext = true;
    await expect(ingest(deps, req(blob('blob-0004', attributes(1, 'a'))))).rejects.toThrow(/S3/);
    expect(evidence.observations).toHaveLength(0);
    const r = await ingest(deps, req(blob('blob-0004', attributes(112, 'a'))));
    expect(r.statusCode).toBe(202);
    expect(r.body.results).toEqual([{ index: 0, observationId: 'blob-0004', status: 'duplicate' }]);
    // Archived from the committed item, never from the resubmission.
    expect(evidence.observations).toEqual([stored('blob-0004')!.observation]);
  });
});

describe('the 5 minutes allowed ahead run from when the API received the request', () => {
  const SCOPE = 'muster-ingest/observations:write';
  const GATEWAY = Date.parse('2026-09-09T12:00:00Z');
  const AHEAD = {
    path: 'observedAt',
    message: "is more than 5 minutes after the request was received; check the collector's clock",
  };
  const valid = () => OBS('valid/virtual-system-snapshot.json');
  // Exactly 5 minutes after the gateway's receipt, and one nanosecond more, with an offset.
  const atLimit = () => ({ ...valid(), observedAt: '2026-09-09T13:05:00+01:00' });
  const past = () => ({
    ...valid(),
    observationId: 'one-ns-past',
    observedAt: '2026-09-09T13:05:00.000000001+01:00',
  });

  it('at the handler: a slow collector lookup does not lengthen it, and the stored receipt time is the clock', async () => {
    await control.createCollector(collector);
    let clock = GATEWAY;
    // The lookup takes 2 seconds; the function reads its clock after it.
    const slow = Object.create(control) as FakeControlStore;
    slow.getCollectorByClientId = async (clientId) => {
      clock += 2000;
      return control.getCollectorByClientId(clientId);
    };
    const handler = createIngestHandler({
      ...deps,
      control: slow,
      now: () => new Date(clock),
      requiredScope: SCOPE,
    });
    const event = {
      version: '2.0',
      routeKey: 'POST /v1/observations/batch',
      rawPath: '/v1/observations/batch',
      rawQueryString: '',
      headers: { 'content-type': 'application/json' },
      requestContext: {
        requestId: 'gw-req-5',
        timeEpoch: GATEWAY,
        http: { method: 'POST', path: '/v1/observations/batch' },
        authorizer: { lambda: { clientId: 'client-1', scope: SCOPE } },
      },
      isBase64Encoded: false,
      body: JSON.stringify([atLimit(), past()]),
    } as unknown as APIGatewayProxyEventV2;
    const r = (await handler(event)) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).results).toEqual([
      { index: 0, observationId: valid().observationId, status: 'accepted' },
      { index: 1, observationId: 'one-ns-past', status: 'rejected', problems: [AHEAD] },
    ]);
    // What is stored is unchanged: the function's own clock, after the lookup.
    const stored = [...observations.items.values()][0]!;
    expect(stored.observation.receivedAt).toBe('2026-09-09T12:00:02.000000000Z');
    expect(JSON.parse(r.body).receivedAt).toBe('2026-09-09T12:00:02.000Z');
  });

  it("uses the function's clock when it is earlier, or the gateway's time is missing or not a time", async () => {
    // The clock reads GATEWAY. A gateway time a minute later is not used: the earlier one is.
    const later = await ingest(deps, {
      ...req([atLimit(), past()], true),
      gatewayReceivedAtMs: GATEWAY + 60_000,
    });
    expect(later.body.results.map((x) => x.status)).toEqual(['accepted', 'rejected']);
    // Not a time, or past Date's range, or year 0 (Muster's times run from year 1 to 9999), or
    // beyond year 9999.
    const odds = [undefined, Number.NaN, Infinity, -Infinity, 8.7e15, -62167219200000, 2.6e14];
    for (const odd of odds) {
      observations.items.clear();
      const r = await ingest(deps, { ...req([atLimit(), past()], true), gatewayReceivedAtMs: odd });
      expect(
        r.body.results.map((x) => x.status),
        String(odd),
      ).toEqual(['accepted', 'rejected']);
    }
  });
});

describe("the collector's X-Request-Id", () => {
  const SCOPE = 'muster-ingest/observations:write';
  const event = (o: { clientId?: string; scope?: string; body?: string; header?: string }) =>
    ({
      version: '2.0',
      routeKey: 'POST /v1/observations',
      rawPath: '/v1/observations',
      rawQueryString: '',
      headers: { 'content-type': 'application/json', 'x-request-id': o.header ?? 'client-7' },
      requestContext: {
        requestId: 'gw-req-9',
        http: { method: 'POST', path: '/v1/observations' },
        ...(o.clientId === undefined
          ? {}
          : { authorizer: { lambda: { clientId: o.clientId, scope: o.scope ?? SCOPE } } }),
      },
      isBase64Encoded: false,
      body: o.body ?? JSON.stringify(OBS('valid/virtual-system-snapshot.json')),
    }) as unknown as APIGatewayProxyEventV2;

  it('comes back in every response, and is on a log line of every request, early refusals included', async () => {
    await control.createCollector(collector);
    const lines: string[] = [];
    const handler = (paused = false) =>
      createIngestHandler({
        ...deps,
        log: createLogger({ service: 'ingest' }, (l) => lines.push(l)),
        requiredScope: SCOPE,
        paused,
      });
    const other = JSON.stringify({ ...OBS('valid/virtual-system-snapshot.json'), sourceId: 'x' });
    for (const [name, paused, o, status] of [
      ['paused', true, { clientId: 'client-1' }, 503],
      ['no client identity', false, {}, 401],
      ['no ingest scope', false, { clientId: 'client-1', scope: 'other' }, 403],
      ['no collector for the client', false, { clientId: 'nobody' }, 403],
      ['a body that is not JSON', false, { clientId: 'client-1', body: '{' }, 400],
      ['a source the collector may not use', false, { clientId: 'client-1', body: other }, 403],
      ['accepted', false, { clientId: 'client-1' }, 202],
      ['a duplicate', false, { clientId: 'client-1' }, 202],
    ] as const) {
      lines.length = 0;
      const r = (await handler(paused)(event(o))) as { statusCode: number; body: string };
      expect(r.statusCode, name).toBe(status);
      expect(JSON.parse(r.body), name).toMatchObject({
        requestId: 'gw-req-9',
        clientRequestId: 'client-7',
      });
      expect(
        lines.some((l) => JSON.parse(l).clientRequestId === 'client-7'),
        `${name}: ${lines.join('\n')}`,
      ).toBe(true);
    }
    // One that does not match the header's pattern is neither echoed nor logged.
    lines.length = 0;
    const r = (await handler()(
      event({ clientId: 'client-1', header: 'has spaces CANARY-9Xk' }),
    )) as {
      body: string;
    };
    expect(r.body).not.toContain('CANARY-9Xk');
    expect(JSON.parse(r.body)).not.toHaveProperty('clientRequestId');
    expect(lines.join('\n')).not.toContain('CANARY-9Xk');
  });
});
