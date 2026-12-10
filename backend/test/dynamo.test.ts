import {
  GetCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import {
  compileSchema,
  DEFAULT_CLEARANCE,
  UNSTORABLE_NUMBER_MESSAGE,
  validateSchema,
} from '@muster/shared';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { ulid } from 'ulid';
import { describe, expect, it } from 'vitest';
import { createHandler as createAdminHandler } from '../src/admin/handler.js';
import { getSchema, putSource } from '../src/admin/service.js';
import { createHandler as createIngestHandler } from '../src/ingest/handler.js';
import { controlKeys } from '../src/keys.js';
import { DynamoControlStore } from '../src/store/dynamo.js';
import {
  SchemaRevisionCache,
  SchemaUnavailable,
  SCHEMA_CACHE_VERSIONS,
} from '../src/store/schema-revisions.js';
import {
  type ActiveSchema,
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
  const writes: TransactWriteCommand[] = [];
  const doc = {
    async send(cmd: GetCommand | TransactWriteCommand) {
      if (!(cmd instanceof GetCommand)) writes.push(cmd);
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
  return { doc: doc as unknown as DynamoDBDocumentClient, gets, writes };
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

  it('refuses an activation over a damaged pointer and writes nothing; a first activation still works', async () => {
    const active = keyOf(controlKeys.schemaActive());
    // A pointer that is not a positive whole number: "2" would become version "21".
    for (const version of ['2', [2], 0, 1.5, -1, Number.MAX_SAFE_INTEGER]) {
      const views = twoViews(
        new Map([[active, { ...controlKeys.schemaActive(), version }]]),
        new Map(),
      );
      const store = new DynamoControlStore(views.doc, 'control', async () => {});
      await expect(
        store.putSchema(schemaDoc(), '2026-12-09T00:00:00.000Z'),
        JSON.stringify(version),
      ).rejects.toBeInstanceOf(SchemaUnavailable);
      expect(views.writes, JSON.stringify(version)).toHaveLength(0);
    }
    // No pointer at all: no schema was ever activated, and this one is version 1.
    const first = twoViews(new Map(), new Map());
    const store = new DynamoControlStore(first.doc, 'control', async () => {});
    expect(await store.putSchema(schemaDoc(), '2026-12-09T00:00:00.000Z')).toBe(1);
    expect(first.writes).toHaveLength(1);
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

  it('compiler compatibility: serves the active revision without the admission rule', async () => {
    // Compiler separation only, not what DynamoDB holds: numbers injected after decoding (the SDK gives 2^60 as a bigint).
    const doc = { ...schemaDoc(), correlation: { threshold: 1e-131, rules: [] } };
    doc.fields.push({ name: 'n', label: 'n', type: 'number', default: 2 ** 60 } as never);
    expect(validateSchema(doc).map((p) => p.message)).toContain(UNSTORABLE_NUMBER_MESSAGE);
    const { doc: client } = twoViews(new Map(schemaItems(1, doc)), new Map());
    const active = (await new DynamoControlStore(client, 'control').getActiveSchema())!;
    expect(active.compiled.fields.get('n')?.default).toBe(2 ** 60);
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

  it('answers GET /v1/schema the same cold and warm, in either caller order, filtered for each caller', async () => {
    // owner is restricted: its default and allowed values are for restricted callers only. The
    // document leaves out every setting it can, so a compiled form would differ from it.
    const document = schemaDoc('restricted');
    type Body = { document: { fields: Record<string, unknown>[] } };
    const bodies = async (order: ('internal' | 'restricted')[], warm: boolean) => {
      const items = new Map<string, Record<string, unknown>>(schemaItems(1, document));
      const control = new DynamoControlStore(twoViews(items, new Map()).doc, 'control');
      // A warm instance has the revision cached before either caller asks.
      if (warm) await control.getActiveSchema();
      const deps = { control, identity: new FakeIdentity(), log: silentLog, now: () => new Date() };
      const out: Record<string, Body> = {};
      for (const c of order) out[c] = (await getSchema(deps, c)).body as Body;
      return out;
    };
    const runs = [
      await bodies(['internal', 'restricted'], false),
      await bodies(['internal', 'restricted'], true),
      await bodies(['restricted', 'internal'], true),
      await bodies(['restricted', 'internal'], false),
    ];
    for (const r of runs) {
      const field = (c: string, name: string) => r[c]!.document.fields.find((f) => f.name === name);
      // The restricted caller sees the protected default and allowed values, as written.
      expect(field('restricted', 'owner')).toEqual({
        name: 'owner',
        label: 'Owner',
        type: 'enum',
        allowedValues: ['ops', 'dev'],
        default: 'ops',
        sensitivity: 'restricted',
      });
      expect(r.restricted!.document).toEqual(document);
      // The internal caller learns the field exists, never its settings.
      expect(field('internal', 'owner')).toBeDefined();
      expect(field('internal', 'owner')).not.toHaveProperty('default');
      expect(field('internal', 'owner')).not.toHaveProperty('allowedValues');
      expect(JSON.stringify(r.internal)).not.toContain('"ops"');
      expect(JSON.stringify(r.internal)).not.toContain('"dev"');
      // A field both may read is shown alike, with nothing the compiler fills in.
      for (const c of ['internal', 'restricted'])
        expect(field(c, 'hostname')).toEqual({
          name: 'hostname',
          label: 'Hostname',
          type: 'string',
        });
    }
    for (const r of runs.slice(1)) expect(r).toEqual(runs[0]);
  });
});

describe('DynamoControlStore uses only the revision the pointer names', () => {
  const pointer = keyOf(controlKeys.schemaActive());
  const revision = (v: number) => keyOf(controlKeys.schemaVersion(v));
  const reads = (gets: { key: string }[], key: string) => gets.filter((g) => g.key === key).length;

  it('refuses a stored revision that is not the version its pointer names, caches nothing, and serves the right one once the pointer moves', async () => {
    // Revision 1 restricts owner. The item at version 2 was overwritten out of band with an older,
    // unrestricted document that calls itself version 1.
    const items = new Map<string, Record<string, unknown>>([
      ...schemaItems(1, schemaDoc('restricted')),
      [pointer, { ...controlKeys.schemaActive(), version: 2 }],
      [
        revision(2),
        {
          ...controlKeys.schemaVersion(2),
          version: 1,
          activatedAt: '2026-12-02T00:00:00.000Z',
          document: schemaDoc(),
        },
      ],
    ]);
    const { doc, gets } = twoViews(items, new Map());
    const store = new DynamoControlStore(doc, 'control');
    await expect(store.getActiveSchema()).rejects.toBeInstanceOf(SchemaUnavailable);
    await expect(store.getActiveSchema()).rejects.toBeInstanceOf(SchemaUnavailable);
    // Never cached: each request read it again.
    expect(reads(gets, revision(2))).toBe(2);
    // The pointer moves on to a sound revision.
    for (const [k, v] of schemaItems(3, schemaDoc('restricted'))) items.set(k, v);
    expect((await store.getActiveSchema())!.version).toBe(3);
    // And back to 1 (a restore): revision 1 as stored, restricted, not the mislabelled copy.
    items.set(pointer, { ...controlKeys.schemaActive(), version: 1 });
    const one = (await store.getActiveSchema())!;
    expect(one.version).toBe(1);
    expect(one.compiled.fields.get('owner')!.sensitivity).toBe('restricted');
  });

  it('refuses a pointer that is not a positive whole number, without converting it, and reads no revision', async () => {
    for (const bad of ['2', [2], 2.5, 0, -1, true, null, 2 ** 53, { n: 2 }, undefined]) {
      const items = new Map<string, Record<string, unknown>>(schemaItems(2, schemaDoc()));
      items.set(pointer, { ...controlKeys.schemaActive(), version: bad });
      const { doc, gets } = twoViews(items, new Map());
      const store = new DynamoControlStore(doc, 'control');
      await expect(store.getActiveSchema(), String(bad)).rejects.toBeInstanceOf(SchemaUnavailable);
      expect(reads(gets, revision(2)), String(bad)).toBe(0);
    }
  });

  it('keeps the cache bounded, and its trim ends, whatever version it is handed', () => {
    const cache = new SchemaRevisionCache();
    const compiled = compileSchema(schemaDoc());
    const entry = (version: unknown) =>
      ({ version, activatedAt: '', document: {}, compiled }) as ActiveSchema;
    for (const bad of [undefined, '3', Number.NaN, 0, 1.5, Infinity])
      cache.set(bad as number, entry(bad));
    expect(cache.size).toBe(0);
    for (let v = 1; v <= SCHEMA_CACHE_VERSIONS + 3; v++) cache.set(v, entry(v));
    expect(cache.size).toBe(SCHEMA_CACHE_VERSIONS);
    expect(cache.get(3)).toBeUndefined();
    expect(cache.get(4)?.version).toBe(4);
    // An entry that is not the version it is filed under is not kept.
    cache.set(20, entry(19));
    expect(cache.get(20)).toBeUndefined();
    expect(cache.size).toBe(SCHEMA_CACHE_VERSIONS);
  });
});

describe('a pointer whose revision cannot be used answers 503 everywhere, never "no schema"', () => {
  const issuer = 'https://issuer.example.com/pool';
  const adminClaims = {
    iss: issuer,
    token_use: 'access',
    client_id: 'web',
    sub: 'u1',
    'cognito:groups': ['muster-administrator'],
  };
  const adminEvent = (routeKey: string, rawPath: string, body?: unknown) =>
    ({
      routeKey,
      rawPath,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body), isBase64Encoded: false } : {}),
      requestContext: { requestId: 'gw-3', authorizer: { jwt: { claims: adminClaims } } },
    }) as unknown as APIGatewayProxyEventV2;
  /** The pointer names version 2; its item is missing, mislabelled, or does not compile. */
  const broken = (how: 'missing' | 'mislabelled' | 'uncompilable') => {
    const items = new Map<string, Record<string, unknown>>(schemaItems(1, schemaDoc()));
    items.set(keyOf(controlKeys.schemaActive()), { ...controlKeys.schemaActive(), version: 2 });
    if (how !== 'missing')
      items.set(keyOf(controlKeys.schemaVersion(2)), {
        ...controlKeys.schemaVersion(2),
        version: how === 'mislabelled' ? 1 : 2,
        activatedAt: '2026-12-02T00:00:00.000Z',
        document: how === 'mislabelled' ? schemaDoc() : { schemaVersion: 'not a schema' },
      });
    return { items, ...twoViews(items, new Map()) };
  };

  it('the control store says the schema is unavailable, and reads the revision again next time', async () => {
    for (const how of ['missing', 'mislabelled', 'uncompilable'] as const) {
      const { doc, gets } = broken(how);
      const store = new DynamoControlStore(doc, 'control');
      await expect(store.getActiveSchema(), how).rejects.toBeInstanceOf(SchemaUnavailable);
      await expect(store.getActiveSchema(), how).rejects.toBeInstanceOf(SchemaUnavailable);
      const revision2 = keyOf(controlKeys.schemaVersion(2));
      expect(
        gets.filter((g) => g.key === revision2),
        how,
      ).toHaveLength(2);
    }
    // Only an absent pointer means no active schema.
    const none = new DynamoControlStore(twoViews(new Map(), new Map()).doc, 'control');
    expect(await none.getActiveSchema()).toBeUndefined();
  });

  it('refuses a schema activation over a damaged pointer with 503 and writes nothing', async () => {
    const items = new Map<string, Record<string, unknown>>(schemaItems(1, schemaDoc()));
    items.set(keyOf(controlKeys.schemaActive()), { ...controlKeys.schemaActive(), version: '2' });
    const { doc, writes } = twoViews(items, new Map());
    const handler = createAdminHandler({
      control: new DynamoControlStore(doc, 'control', async () => {}),
      identity: new FakeIdentity(),
      access: { issuer, clientIds: ['web'] },
      clearance: DEFAULT_CLEARANCE,
      now: () => new Date(),
      log: silentLog,
    });
    const r = (await handler(adminEvent('PUT /v1/schema', '/v1/schema', schemaDoc()))) as {
      statusCode: number;
      body: string;
    };
    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.body)).toMatchObject({ requestId: 'gw-3' });
    expect(writes).toHaveLength(0);
  });

  it('refuses a source write with 503 and writes nothing, rather than skip its schema check', async () => {
    for (const how of ['missing', 'mislabelled', 'uncompilable'] as const) {
      const { doc, writes } = broken(how);
      const handler = createAdminHandler({
        control: new DynamoControlStore(doc, 'control'),
        identity: new FakeIdentity(),
        access: { issuer, clientIds: ['web'] },
        clearance: DEFAULT_CLEARANCE,
        now: () => new Date(),
        log: silentLog,
      });
      const r = (await handler(
        adminEvent('PUT /v1/sources/{sourceId}', '/v1/sources/s9', {
          displayName: 's',
          defaultObservationMode: 'snapshot',
          allowedAssetTypes: ['no-such-type'],
        }),
      )) as { statusCode: number; body: string };
      expect(r.statusCode, how).toBe(503);
      expect(JSON.parse(r.body), how).toMatchObject({ requestId: 'gw-3' });
      expect(writes, how).toHaveLength(0);
    }
  });

  it('answers a collector with 503 for a schema that cannot be read, not "no active schema"', async () => {
    for (const how of ['missing', 'mislabelled', 'uncompilable'] as const) {
      const { items, doc } = broken(how);
      items.set(keyOf(controlKeys.client('client-1')), {
        ...controlKeys.client('client-1'),
        collectorId: 'c1',
      });
      items.set(keyOf(controlKeys.collector('c1')), {
        ...controlKeys.collector('c1'),
        record: collector,
      });
      items.set(keyOf(controlKeys.source('s1')), { ...controlKeys.source('s1'), record: source });
      const evidence = new FakeEvidenceStore();
      const handler = createIngestHandler({
        control: new DynamoControlStore(doc, 'control'),
        observations: new FakeObservationStore(),
        evidence,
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
          requestId: 'gw-4',
          authorizer: {
            lambda: { clientId: 'client-1', scope: 'muster-ingest/observations:write' },
          },
        },
      } as unknown as APIGatewayProxyEventV2)) as { statusCode: number; body: string };
      expect(r.statusCode, how).toBe(503);
      expect(JSON.parse(r.body).error, how).toBe(
        'the active schema could not be read; retry shortly',
      );
      expect(evidence.raw, how).toHaveLength(0);
    }
  });

  it('answers GET /v1/schema with 503, and 404 only when no schema was ever activated', async () => {
    const handlerOver = (control: DynamoControlStore) =>
      createAdminHandler({
        control,
        identity: new FakeIdentity(),
        access: { issuer, clientIds: ['web'] },
        clearance: DEFAULT_CLEARANCE,
        now: () => new Date(),
        log: silentLog,
      });
    for (const how of ['missing', 'mislabelled', 'uncompilable'] as const) {
      const r = (await handlerOver(new DynamoControlStore(broken(how).doc, 'control'))(
        adminEvent('GET /v1/schema', '/v1/schema'),
      )) as { statusCode: number };
      expect(r.statusCode, how).toBe(503);
    }
    const none = (await handlerOver(
      new DynamoControlStore(twoViews(new Map(), new Map()).doc, 'control'),
    )(adminEvent('GET /v1/schema', '/v1/schema'))) as { statusCode: number };
    expect(none.statusCode).toBe(404);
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
