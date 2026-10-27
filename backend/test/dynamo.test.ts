import {
  GetCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { describe, expect, it } from 'vitest';
import { DynamoControlStore } from '../src/store/dynamo.js';
import {
  CollectorExistsError,
  ConcurrentUpdateError,
  type CollectorRecord,
  type SourceRecord,
} from '../src/store/types.js';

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
