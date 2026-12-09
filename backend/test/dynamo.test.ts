import {
  GetCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { compileSchema, DEFAULT_CLEARANCE } from '@muster/shared';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { ulid } from 'ulid';
import { describe, expect, it } from 'vitest';
import { createHandler as createAdminHandler } from '../src/admin/handler.js';
import { getSchema, putSource, schemaForCaller } from '../src/admin/service.js';
import { createHandler as createIngestHandler } from '../src/ingest/handler.js';
import { controlKeys } from '../src/keys.js';
import { DynamoControlStore } from '../src/store/dynamo.js';
import { SchemaUnavailable, SCHEMA_CACHE_VERSIONS } from '../src/store/schema-revisions.js';
import {
  CollectorExistsError,
  ConcurrentUpdateError,
  type CollectorRecord,
  type SourceRecord,
} from '../src/store/types.js';
import { FakeEvidenceStore, FakeIdentity, FakeObservationStore, silentLog } from './fakes.js';

/** A stand-in for the DynamoDB client that scripts which transaction items "fail their condition". */
function stubClient(
  script: (attempt: number, items: unknown[]) => string[] | undefined,
  pointer: string | number = ulid(),
) {
  const sent: TransactWriteCommand[] = [];
  const doc = {
    async send(cmd: TransactWriteCommand | GetCommand) {
      if (cmd instanceof GetCommand) return { Item: { version: pointer } }; // the committed pointer
      const items = cmd.input.TransactItems ?? [];
      const codes = script(sent.length, items);
      sent.push(cmd);
      if (!codes) return {};
      const err = Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: codes.map((Code) => ({ Code })),
      });
      throw err;
    },
  };
  return { doc: doc as unknown as DynamoDBDocumentClient, sent };
}

const source: SourceRecord = {
  sourceId: 's1',
  displayName: 's',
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
  collectorId: 'c1',
  displayName: 'c',
  sourceIds: ['s1'],
  clientId: 'client-1',
  registryVersion: 'pending',
  enabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function pointerOf(cmd: TransactWriteCommand) {
  const items = cmd.input.TransactItems ?? [];
  return items[items.length - 1]!.Put!;
}

describe('DynamoControlStore registry writes', () => {
  it('moves the CURRENT pointer forward only, in the same transaction as the record', async () => {
    const { doc, sent } = stubClient(() => undefined);
    const store = new DynamoControlStore(doc, 'control');
    const v = await store.putSource({ ...source });
    expect(sent).toHaveLength(1);
    const pointer = pointerOf(sent[0]!);
    expect(pointer.Item).toMatchObject({ pk: 'SOURCEREGISTRY', sk: 'CURRENT', version: v });
    expect(pointer.ConditionExpression).toBe('attribute_not_exists(pk) OR version < :v');
    expect(pointer.ExpressionAttributeValues).toEqual({ ':v': v });
    const items = sent[0]!.input.TransactItems!;
    expect(items[0]!.Put!.Item!.record.registryVersion).toBe(v); // the record carries the committed version
    expect(items[1]!.Put!.Item).toMatchObject({ pk: 'SOURCE#s1', sk: `V#${v}`, version: v });
    expect(items[1]!.Put!.ConditionExpression).toBe('attribute_not_exists(pk)');
  });

  it('retries above the committed pointer when a concurrent write got there first', async () => {
    // Attempt 0: the pointer condition fails (someone else committed a newer version, from a clock
    // an hour ahead of ours). Attempt 1 must allocate above that version, not just above our own.
    const ahead = ulid(Date.now() + 3600_000);
    const { doc, sent } = stubClient(
      (attempt, items) =>
        attempt === 0
          ? items.map((_, i) => (i === items.length - 1 ? 'ConditionalCheckFailed' : 'None'))
          : undefined,
      ahead,
    );
    const store = new DynamoControlStore(doc, 'control');
    const record = { ...collector };
    const v = await store.putCollector(record);
    expect(sent).toHaveLength(2);
    const first = pointerOf(sent[0]!).Item!.version as string;
    expect(v > first).toBe(true); // the retry allocated a strictly newer version
    expect(v > ahead).toBe(true); // and one that beats the pointer that won
    expect(record.registryVersion).toBe(v);
    expect(sent[1]!.input.TransactItems![1]!.Put!.Item!.sk).toBe(`V#${v}`);
  });

  it('conditions collector updates and deletes on the version read and the client link', async () => {
    const { doc, sent } = stubClient(() => undefined);
    const store = new DynamoControlStore(doc, 'control');
    await store.putCollector({ ...collector, registryVersion: 'V-READ' });
    const put = sent[0]!.input.TransactItems![0]!.Put!;
    expect(put.ConditionExpression).toBe(
      'attribute_exists(pk) AND #r.#v = :readAt AND #r.#c = :client AND attribute_not_exists(#r.#d)',
    );
    expect(put.ExpressionAttributeNames).toMatchObject({ '#d': 'deleting' });
    expect(put.ExpressionAttributeValues).toEqual({ ':readAt': 'V-READ', ':client': 'client-1' });
    await store.deleteCollector({ ...collector, registryVersion: 'V-READ' });
    const [client, record] = sent[1]!.input.TransactItems!;
    expect(client!.Delete!.ConditionExpression).toBe('collectorId = :cid');
    expect(record!.Delete!.ExpressionAttributeValues).toEqual({
      ':readAt': 'V-READ',
      ':client': 'client-1',
    });
    const stale = stubClient((_, items) =>
      items.map((_, i) => (i === 0 ? 'ConditionalCheckFailed' : 'None')),
    );
    await expect(
      new DynamoControlStore(stale.doc, 'control').putCollector({ ...collector }),
    ).rejects.toBeInstanceOf(ConcurrentUpdateError);
  });

  it('reports a caller conflict (duplicate collector) without retrying', async () => {
    const { doc, sent } = stubClient((_, items) =>
      items.map((_, i) => (i === 0 ? 'ConditionalCheckFailed' : 'None')),
    );
    const store = new DynamoControlStore(doc, 'control');
    await expect(store.createCollector({ ...collector })).rejects.toBeInstanceOf(
      CollectorExistsError,
    );
    expect(sent).toHaveLength(1);
  });

  it('gives up after repeated pointer races and surfaces other transaction failures as-is', async () => {
    const lost = stubClient((_, items) =>
      items.map((_, i) => (i === items.length - 1 ? 'ConditionalCheckFailed' : 'None')),
    );
    await expect(
      new DynamoControlStore(lost.doc, 'control').putSource({ ...source }),
    ).rejects.toThrow(/version race/);
    expect(lost.sent).toHaveLength(8);
    const other = stubClient((_, items) => items.map(() => 'ThrottlingError'));
    await expect(
      new DynamoControlStore(other.doc, 'control').deleteCollector({ ...collector }),
    ).rejects.toThrow('cancelled');
    expect(other.sent).toHaveLength(1);
  });

  it('waits and retries a registry write that met a merge holding the pointer', async () => {
    // A re-merge catch-up condition-checks the pointer in every merge: the write meets a
    // transaction conflict on it twice, then commits.
    const { doc, sent } = stubClient((attempt, items) =>
      attempt < 2
        ? items.map((_, i) => (i === items.length - 1 ? 'TransactionConflict' : 'None'))
        : undefined,
    );
    const waits: number[] = [];
    const store = new DynamoControlStore(doc, 'control', async (ms) => {
      waits.push(ms);
    });
    const v = await store.putSource({ ...source });
    expect(sent).toHaveLength(3);
    expect(pointerOf(sent[2]!).Item!.version).toBe(v);
    expect(waits).toHaveLength(2);
    waits.forEach((ms, attempt) => expect(ms).toBeLessThan(50 * 2 ** attempt));
    // One that never gets through gives up after eight attempts, waiting between them.
    const stuck = stubClient((_, items) => items.map(() => 'TransactionConflict'));
    const stuckWaits: number[] = [];
    await expect(
      new DynamoControlStore(stuck.doc, 'control', async (ms) => {
        stuckWaits.push(ms);
      }).putSource({ ...source }),
    ).rejects.toThrow(/version race/);
    expect(stuck.sent).toHaveLength(8);
    // No pointless wait after the last attempt.
    expect(stuckWaits).toHaveLength(7);
  });

  it('waits and retries a schema activation that met a merge holding the pointer', async () => {
    // Version 3 is active; three attempts meet a conflict on the pointer, the fourth commits.
    const { doc, sent } = stubClient(
      (attempt) => (attempt < 3 ? ['None', 'TransactionConflict'] : undefined),
      3,
    );
    const waits: number[] = [];
    const store = new DynamoControlStore(doc, 'control', async (ms) => {
      waits.push(ms);
    });
    expect(await store.putSchema({ schemaVersion: '1.0' }, '2026-10-27T12:00:00.000Z')).toBe(4);
    expect(sent).toHaveLength(4);
    expect(waits).toHaveLength(3);
    // Every attempt re-read the pointer and guarded on it: version 4 over version 3.
    for (const cmd of sent) {
      const [version, active] = cmd.input.TransactItems!;
      expect(version!.Put!.Item).toMatchObject({ version: 4 });
      expect(active!.Put!).toMatchObject({
        Item: { version: 4 },
        ConditionExpression: 'version = :v',
        ExpressionAttributeValues: { ':v': 3 },
      });
    }
  });
});

const keyOf = (k: { pk: string; sk: string }) => `${k.pk}|${k.sk}`;

/**
 * A stand-in for the control table just after a change: a strongly consistent read sees the
 * current items, an eventually consistent one may still see the old ones (`stale`, absent where
 * a key is missing). Schema activations update the current items as the real transaction would.
 */
function twoViews(
  current: Map<string, Record<string, unknown>>,
  stale: Map<string, Record<string, unknown>>,
  onGet: (key: string) => void = () => undefined,
) {
  const gets: { key: string; consistent: boolean }[] = [];
  const doc = {
    async send(cmd: GetCommand | TransactWriteCommand) {
      if (cmd instanceof GetCommand) {
        const key = keyOf(cmd.input.Key as { pk: string; sk: string });
        const consistent = cmd.input.ConsistentRead === true;
        gets.push({ key, consistent });
        onGet(key);
        const item = (consistent ? current : stale).get(key);
        return { Item: item ? structuredClone(item) : undefined };
      }
      // A schema activation: the version item and the pointer, guarded on the pointer read.
      const [version, pointer] = cmd.input.TransactItems ?? [];
      const active = keyOf(controlKeys.schemaActive());
      if (pointer?.Put && keyOf(pointer.Put.Item as { pk: string; sk: string }) === active) {
        const held = current.get(active)?.version;
        const guard = pointer.Put.ExpressionAttributeValues?.[':v'];
        if (held !== guard)
          throw Object.assign(new Error('cancelled'), {
            name: 'TransactionCanceledException',
            CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
          });
        current.set(keyOf(version!.Put!.Item as { pk: string; sk: string }), version!.Put!.Item!);
        current.set(active, pointer.Put.Item!);
      }
      return {};
    },
  };
  return { doc: doc as unknown as DynamoDBDocumentClient, gets };
}

/** A schema document that leaves out every setting it can, defaults included. */
const schemaDoc = (ownerSensitivity?: 'restricted') => ({
  schemaVersion: '1.0',
  assetTypes: [{ name: 'server', label: 'Server' }],
  identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
  fields: [
    { name: 'hostname', label: 'Hostname', type: 'string' },
    {
      name: 'owner',
      label: 'Owner',
      type: 'enum',
      allowedValues: ['ops', 'dev'],
      default: 'ops',
      ...(ownerSensitivity ? { sensitivity: ownerSensitivity } : {}),
    },
  ],
});

const schemaItems = (version: number, document: unknown) =>
  [
    [keyOf(controlKeys.schemaActive()), { ...controlKeys.schemaActive(), version }],
    [
      keyOf(controlKeys.schemaVersion(version)),
      {
        ...controlKeys.schemaVersion(version),
        version,
        activatedAt: `2026-12-0${version}T00:00:00.000Z`,
        document,
      },
    ],
  ] as const;

describe('DynamoControlStore reads the current control items', () => {
  const collectorItem = (record: CollectorRecord) => ({
    ...controlKeys.collector(record.collectorId),
    record,
  });
  const clientLink = { ...controlKeys.client('client-1'), collectorId: 'c1' };
  const sourceItem = (record: SourceRecord) => ({ ...controlKeys.source(record.sourceId), record });

  it('sees a collector disabled or deleted a moment ago', async () => {
    const disabled = { ...collector, enabled: false };
    const stale = new Map<string, Record<string, unknown>>([
      [keyOf(clientLink), clientLink],
      [keyOf(controlKeys.collector('c1')), collectorItem(collector)],
    ]);
    const now = new Map<string, Record<string, unknown>>([
      [keyOf(clientLink), clientLink],
      [keyOf(controlKeys.collector('c1')), collectorItem(disabled)],
    ]);
    const store = new DynamoControlStore(twoViews(now, stale).doc, 'control');
    expect(await store.getCollectorByClientId('client-1')).toMatchObject({ enabled: false });
    // Deleted: the client link and the record are gone.
    const gone = new DynamoControlStore(twoViews(new Map(), stale).doc, 'control');
    expect(await gone.getCollectorByClientId('client-1')).toBeUndefined();
    expect(await gone.getCollector('c1')).toBeUndefined();
  });

  it('sees a source narrowed a moment ago', async () => {
    const narrowed = { ...source, allowedAssetTypes: ['printer'], allowedFields: ['toner'] };
    const store = new DynamoControlStore(
      twoViews(
        new Map([[keyOf(controlKeys.source('s1')), sourceItem(narrowed)]]),
        new Map([[keyOf(controlKeys.source('s1')), sourceItem(source)]]),
      ).doc,
      'control',
    );
    expect(await store.getSource('s1')).toMatchObject({
      allowedAssetTypes: ['printer'],
      allowedFields: ['toner'],
    });
  });

  it('applies a sensitivity raised a moment ago to what GET /v1/schema shows', async () => {
    // Version 1 showed owner to everyone; version 2, just activated, makes it restricted.
    const stale = new Map<string, Record<string, unknown>>(schemaItems(1, schemaDoc()));
    const now = new Map<string, Record<string, unknown>>([
      ...schemaItems(1, schemaDoc()),
      ...schemaItems(2, schemaDoc('restricted')),
    ]);
    const store = new DynamoControlStore(twoViews(now, stale).doc, 'control');
    const r = await getSchema(
      { control: store, identity: new FakeIdentity(), log: silentLog, now: () => new Date() },
      'internal',
    );
    const body = r.body as { version: number; document: { fields: Record<string, unknown>[] } };
    expect(body.version).toBe(2);
    const owner = body.document.fields.find((f) => f.name === 'owner')!;
    expect(owner).not.toHaveProperty('default');
    expect(owner).not.toHaveProperty('allowedValues');
  });

  it("decides between creating and updating a source on the source's current item", async () => {
    const existing = { ...source, sourceId: 's1', createdAt: '2025-05-05T00:00:00.000Z' };
    const now = new Map<string, Record<string, unknown>>([
      ...schemaItems(1, schemaDoc()),
      [keyOf(controlKeys.source('s1')), sourceItem(existing)],
    ]);
    // Created a moment ago: an eventually consistent read may not find it yet.
    const stale = new Map<string, Record<string, unknown>>(schemaItems(1, schemaDoc()));
    const store = new DynamoControlStore(twoViews(now, stale).doc, 'control');
    const r = await putSource(
      {
        control: store,
        identity: new FakeIdentity(),
        log: silentLog,
        now: () => new Date('2026-12-09T00:00:00.000Z'),
      },
      's1',
      { displayName: 's', defaultObservationMode: 'snapshot' },
    );
    expect(r.statusCode).toBe(200);
    expect((r.body as { source: SourceRecord }).source.createdAt).toBe('2025-05-05T00:00:00.000Z');
  });

  it('activates a schema over the current pointer, not a stale one', async () => {
    const stale = new Map<string, Record<string, unknown>>(schemaItems(3, schemaDoc()));
    const now = new Map<string, Record<string, unknown>>([
      ...schemaItems(3, schemaDoc()),
      ...schemaItems(4, schemaDoc()),
    ]);
    const store = new DynamoControlStore(twoViews(now, stale).doc, 'control', async () => {});
    expect(await store.putSchema(schemaDoc(), '2026-12-09T00:00:00.000Z')).toBe(5);
  });

  it('reads every control item strongly', async () => {
    const items = new Map<string, Record<string, unknown>>([
      ...schemaItems(1, schemaDoc()),
      [keyOf(clientLink), clientLink],
      [keyOf(controlKeys.collector('c1')), collectorItem(collector)],
      [keyOf(controlKeys.source('s1')), sourceItem(source)],
    ]);
    const { doc, gets } = twoViews(items, new Map());
    const store = new DynamoControlStore(doc, 'control');
    await store.getCollectorByClientId('client-1');
    await store.getSource('s1');
    await store.getActiveSchema();
    await store.getRegistryVersion();
    expect(gets.length).toBeGreaterThan(5);
    expect(gets.every((g) => g.consistent)).toBe(true);
  });
});

describe('DynamoControlStore caches schema revisions by version', () => {
  const pointer = keyOf(controlKeys.schemaActive());
  const revision = (v: number) => keyOf(controlKeys.schemaVersion(v));
  const reads = (gets: { key: string }[], key: string) => gets.filter((g) => g.key === key).length;

  it('reads the pointer on every request and each revision once', async () => {
    const items = new Map<string, Record<string, unknown>>(schemaItems(1, schemaDoc()));
    const { doc, gets } = twoViews(items, new Map());
    const store = new DynamoControlStore(doc, 'control');
    for (let i = 0; i < 3; i++) expect((await store.getActiveSchema())!.version).toBe(1);
    expect(reads(gets, pointer)).toBe(3);
    expect(reads(gets, revision(1))).toBe(1);
    // A warm instance sees the pointer move on, and reads only the new revision.
    for (const [k, v] of schemaItems(2, schemaDoc('restricted'))) items.set(k, v);
    const active = (await store.getActiveSchema())!;
    expect(active.version).toBe(2);
    expect(active.compiled.fields.get('owner')!.sensitivity).toBe('restricted');
    await store.getActiveSchema();
    expect(reads(gets, revision(2))).toBe(1);
    expect(reads(gets, pointer)).toBe(5);
  });

  it('retries a failed revision read on the next request, and never caches it', async () => {
    const items = new Map<string, Record<string, unknown>>(schemaItems(1, schemaDoc()));
    let failures = 1;
    const { doc, gets } = twoViews(items, new Map(), (key) => {
      if (key === revision(1) && failures-- > 0)
        throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
    });
    const store = new DynamoControlStore(doc, 'control');
    await expect(store.getActiveSchema()).rejects.toBeInstanceOf(SchemaUnavailable);
    expect((await store.getActiveSchema())!.version).toBe(1);
    await store.getActiveSchema();
    expect(reads(gets, revision(1))).toBe(2);
  });

  it('caches only a revision that compiled', async () => {
    const items = new Map<string, Record<string, unknown>>(
      schemaItems(1, { schemaVersion: 'not a schema' }),
    );
    const { doc, gets } = twoViews(items, new Map());
    const store = new DynamoControlStore(doc, 'control');
    await expect(store.getActiveSchema()).rejects.toBeInstanceOf(SchemaUnavailable);
    await expect(store.getActiveSchema()).rejects.toBeInstanceOf(SchemaUnavailable);
    expect(reads(gets, revision(1))).toBe(2);
  });

  it(`keeps at most the ${SCHEMA_CACHE_VERSIONS} most recent versions`, async () => {
    const items = new Map<string, Record<string, unknown>>();
    const { doc, gets } = twoViews(items, new Map());
    const store = new DynamoControlStore(doc, 'control');
    for (let v = 1; v <= SCHEMA_CACHE_VERSIONS + 2; v++) {
      for (const [k, i] of schemaItems(v, schemaDoc())) items.set(k, i);
      await store.getActiveSchema();
    }
    // The pointer moves back (a restore, say): the oldest kept version is still cached, the
    // ones before it were let go.
    for (const v of [3, 2]) {
      items.set(pointer, { ...controlKeys.schemaActive(), version: v });
      expect((await store.getActiveSchema())!.version).toBe(v);
    }
    expect(reads(gets, revision(3))).toBe(1);
    expect(reads(gets, revision(2))).toBe(2);
  });

  it('answers GET /v1/schema the same cold and warm, for each clearance, from the document as written', async () => {
    const document = schemaDoc();
    const compiled = compileSchema(document);
    const bodies = async (order: ('internal' | 'restricted')[]) => {
      const items = new Map<string, Record<string, unknown>>(schemaItems(1, document));
      const control = new DynamoControlStore(twoViews(items, new Map()).doc, 'control');
      const deps = { control, identity: new FakeIdentity(), log: silentLog, now: () => new Date() };
      const out: Record<string, unknown> = {};
      for (const c of order) out[c] = (await getSchema(deps, c)).body;
      return out;
    };
    const a = await bodies(['internal', 'restricted']);
    const b = await bodies(['restricted', 'internal']);
    expect(a).toEqual(b);
    for (const c of ['internal', 'restricted'] as const)
      expect((a[c] as { document: unknown }).document).toEqual(
        schemaForCaller(document, compiled, c),
      );
    // Nothing the compiler fills in (defaults) appears: the stored document, as written.
    expect((a.restricted as { document: unknown }).document).toEqual(document);
  });
});

describe('a schema that cannot be read answers 503', () => {
  const failing = () => {
    const items = new Map<string, Record<string, unknown>>([
      ...schemaItems(1, schemaDoc()),
      [
        keyOf(controlKeys.client('client-1')),
        { ...controlKeys.client('client-1'), collectorId: 'c1' },
      ],
      [
        keyOf(controlKeys.collector('c1')),
        { ...controlKeys.collector('c1'), record: { ...collector, sourceIds: ['s1'] } },
      ],
      [keyOf(controlKeys.source('s1')), { ...controlKeys.source('s1'), record: source }],
    ]);
    return new DynamoControlStore(
      twoViews(items, new Map(), (key) => {
        if (key === keyOf(controlKeys.schemaVersion(1)))
          throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      }).doc,
      'control',
    );
  };

  it('to a collector, which may retry', async () => {
    const handler = createIngestHandler({
      control: failing(),
      observations: new FakeObservationStore(),
      evidence: new FakeEvidenceStore(),
      maxBatchSize: 10,
      observationHotDays: 400,
      now: () => new Date('2026-12-09T12:00:00Z'),
      requiredScope: 'muster-ingest/observations:write',
      log: silentLog,
    });
    const r = (await handler({
      routeKey: 'POST /v1/observations',
      rawPath: '/v1/observations',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceId: 's1' }),
      isBase64Encoded: false,
      requestContext: {
        requestId: 'gw-1',
        authorizer: {
          lambda: { clientId: 'client-1', scope: 'muster-ingest/observations:write' },
        },
      },
    } as unknown as APIGatewayProxyEventV2)) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.body)).toMatchObject({ requestId: 'gw-1' });
  });

  it('to GET /v1/schema', async () => {
    const issuer = 'https://issuer.example.com/pool';
    const handler = createAdminHandler({
      control: failing(),
      identity: new FakeIdentity(),
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      now: () => new Date(),
      log: silentLog,
    });
    const r = (await handler({
      routeKey: 'GET /v1/schema',
      rawPath: '/v1/schema',
      headers: {},
      requestContext: {
        requestId: 'gw-2',
        authorizer: {
          jwt: {
            claims: {
              iss: issuer,
              token_use: 'access',
              client_id: 'web',
              sub: 'u1',
              'cognito:groups': ['muster-reader'],
            },
          },
        },
      },
    } as unknown as APIGatewayProxyEventV2)) as { statusCode: number };
    expect(r.statusCode).toBe(503);
  });
});
