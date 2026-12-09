import { readFileSync } from 'node:fs';
import { parseConfigText } from '@muster/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { archiveShard } from '../src/archive/shard.js';
import { createHandler as createIngestHandler } from '../src/ingest/handler.js';
import { ingest, type IngestDeps } from '../src/ingest/service.js';
import { createLogger } from '../src/logging.js';
import { occurrenceArchiveBody } from '../src/occurrence.js';
import type { CollectorRecord, SourceRecord } from '../src/store/types.js';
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
    expect(r.body.results[0]?.problems?.[0]?.message).toMatch(/not registered to report field/);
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
