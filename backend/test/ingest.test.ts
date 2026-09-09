import { readFileSync } from 'node:fs';
import { parseConfigText } from '@muster/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { ingest, type IngestDeps } from '../src/ingest/service.js';
import type { CollectorRecord, SourceRecord } from '../src/store/types.js';
import {
  FakeControlStore,
  FakeEvidenceStore,
  FakeObservationStore,
  FakeQueue,
  silentLog,
} from './fakes.js';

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
  registryVersion: 'r1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const collector: CollectorRecord = {
  collectorId: 'example-collector-01',
  displayName: 'c',
  sourceIds: ['example-cmdb'],
  clientId: 'client-1',
  enabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

let control: FakeControlStore;
let observations: FakeObservationStore;
let evidence: FakeEvidenceStore;
let queue: FakeQueue;
let deps: IngestDeps;

beforeEach(async () => {
  control = new FakeControlStore();
  observations = new FakeObservationStore();
  evidence = new FakeEvidenceStore();
  queue = new FakeQueue();
  await control.putSource(source);
  await control.putSchema(SCHEMA, '2026-01-01T00:00:00.000Z');
  control.registryVersion = '2026-05-01T00:00:00.000Z';
  deps = {
    control,
    observations,
    evidence,
    queue,
    log: silentLog,
    maxBatchSize: 3,
    observationHotDays: 400,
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
    expect(stored.observation.sourceRegistryVersion).toBe('2026-05-01T00:00:00.000Z');
    expect(stored.observation.receivedAt).toBe('2026-09-09T12:00:00.000000000Z');
    expect(stored.ttl).toBe(Math.floor(Date.parse('2026-09-09T12:00:00Z') / 1000) + 400 * 86400);
    expect(evidence.observations).toHaveLength(1);
    expect(queue.messages).toEqual([
      {
        kind: 'observation',
        sourceId: 'example-cmdb',
        observationId: 'cmdb-vm-000123-20260907T153120Z',
        receivedAt: '2026-09-09T12:00:00.000Z',
      },
    ]);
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
    expect([...observations.items.values()][0]!.observation.observedAt).toBe(
      '2026-09-07T15:31:20.000000000Z',
    );
    expect(queue.messages).toHaveLength(1);
    expect(evidence.raw).toHaveLength(2);
  });

  it('rejects an invalid single observation with per-field problems and keeps the raw request', async () => {
    const r = await ingest(deps, req(OBS('invalid/bad-values.json')));
    expect(r.statusCode).toBe(400);
    expect(r.body.rejected).toBe(1);
    expect(r.body.results[0]?.problems?.map((p) => p.path)).toContain('attributes.cpuCount');
    expect(observations.items.size).toBe(0);
    expect(evidence.raw).toHaveLength(1);
    expect(queue.messages).toHaveLength(0);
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
    await control.putSource(source);
    expect(
      (await ingest(deps, req(good, false, { ...collector, enabled: false }))).statusCode,
    ).toBe(403);
  });

  it('refuses to ingest without an active schema', async () => {
    control.schemas = [];
    const r = await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    expect(r.statusCode).toBe(503);
  });

  it('applies the source registration (allowed fields) to validation', async () => {
    await control.putSource({ ...source, allowedFields: ['deviceName', 'subsystem'] });
    const r = await ingest(deps, req(OBS('valid/virtual-system-snapshot.json')));
    expect(r.statusCode).toBe(400);
    expect(r.body.results[0]?.problems?.[0]?.message).toMatch(/not registered to report field/);
  });

  it('surfaces storage failures rather than reporting success', async () => {
    observations.failNext = true;
    await expect(ingest(deps, req(OBS('valid/virtual-system-snapshot.json')))).rejects.toThrow(
      /simulated/,
    );
    expect(queue.messages).toHaveLength(0);
  });
});
