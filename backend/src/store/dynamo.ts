/** DynamoDB-backed ControlStore and ObservationStore. */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  TransactWriteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { compileSchema, type NormalizedObservation } from '@muster/shared';
import { newRecordId, newRecordIdAfter } from '../ids.js';
import { todoShard } from '../archive/shard.js';
import { controlKeys, observationKeys } from '../keys.js';
import { SchemaRevisionCache, SchemaUnavailable } from './schema-revisions.js';
import {
  CollectorExistsError,
  ConcurrentUpdateError,
  type ActiveSchema,
  type ArchiveHousekeeping,
  type ArchiveItem,
  type ArchiveObservationStore,
  type ItemKey,
  type PendingPage,
  type SweepCheckpoint,
  type SweepCheckpointStore,
  type BatchReceipt,
  type CollectorRecord,
  type ControlStore,
  type ObservationStore,
  type PutObservationResult,
  type StoredObservation,
  type SourceRecord,
} from './types.js';

type TransactItem = NonNullable<
  ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']
>[number];

/** Condition: the stored collector is still the version we read, created with the client we know. */
function unchangedSince(registryVersion: string, clientId: string, notDeleting = false) {
  return {
    ConditionExpression:
      'attribute_exists(pk) AND #r.#v = :readAt AND #r.#c = :client' +
      (notDeleting ? ' AND attribute_not_exists(#r.#d)' : ''),
    ExpressionAttributeNames: {
      '#r': 'record',
      '#v': 'registryVersion',
      '#c': 'clientId',
      ...(notDeleting ? { '#d': 'deleting' } : {}),
    },
    ExpressionAttributeValues: { ':readAt': registryVersion, ':client': clientId },
  };
}

export function documentClient(client = new DynamoDBClient({})): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
}

/**
 * Whether a cancelled transaction lost only to another transaction on the same item. Every merge
 * condition-checks the schema and registry pointers, so during a re-merge catch-up the pointers'
 * own writes meet this often; waiting a moment and retrying is the remedy.
 */
const conflictOnly = (err: unknown) => {
  const e = err as { name?: string; CancellationReasons?: { Code?: string }[] };
  const codes = (e.CancellationReasons ?? []).map((r) => r.Code);
  return (
    e.name === 'TransactionCanceledException' &&
    codes.includes('TransactionConflict') &&
    !codes.includes('ConditionalCheckFailed')
  );
};

/** Attempts of a pointer write that keeps meeting conflicts or newer versions. */
const POINTER_WRITE_ATTEMPTS = 8;

export class DynamoControlStore implements ControlStore {
  /** Schema revisions by version, for this function instance (schema-revisions.ts). */
  private readonly schemas = new SchemaRevisionCache();

  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /** Full jitter: a random wait up to 50 ms, doubling to at most 1 s (about 4 s in all). */
  private backoff(attempt: number) {
    return this.sleep(Math.floor(Math.random() * Math.min(1000, 50 * 2 ** attempt)));
  }

  /**
   * Strongly consistent, so every decision sees the latest committed item: a collector disabled
   * or deleted, a source narrowed, or a schema activated a moment ago applies to the next
   * request. These reads decide access, so a stale copy is never good enough.
   */
  private async get<T>(key: { pk: string; sk: string }): Promise<T | undefined> {
    const r = await this.doc.send(
      new GetCommand({ TableName: this.table, Key: key, ConsistentRead: true }),
    );
    return r.Item as T | undefined;
  }

  async getSource(sourceId: string): Promise<SourceRecord | undefined> {
    const item = await this.get<{ record: SourceRecord }>(controlKeys.source(sourceId));
    return item?.record;
  }

  async putSource(record: SourceRecord): Promise<string> {
    return this.commitVersioned((v) => [
      {
        Put: {
          TableName: this.table,
          Item: {
            ...controlKeys.source(record.sourceId),
            kind: 'source',
            status: record.enabled ? 'enabled' : 'disabled',
            updatedAt: record.updatedAt,
            record: { ...record, registryVersion: v },
          },
        },
      },
      {
        Put: {
          TableName: this.table,
          Item: {
            ...controlKeys.sourceVersion(record.sourceId, v),
            version: v,
            record: { ...record, registryVersion: v },
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      },
    ]).then((v) => {
      record.registryVersion = v;
      return v;
    });
  }

  /**
   * Run a registry write as one transaction: the caller's items plus the CURRENT pointer,
   * which only moves forward. A fresh version is allocated per attempt; if a newer version
   * was committed meanwhile, the pointer condition fails and the write retries, and so does one
   * that only met another transaction on the same item, after a moment. Any other cancelled
   * condition (a caller item) is reported to the caller as `conflict`.
   */
  private async commitVersioned(
    items: (version: string) => TransactItem[],
    onConflict: () => Error = () => new Error('registry write conflicted'),
  ): Promise<string> {
    let floor: string | undefined;
    for (let attempt = 0; attempt < POINTER_WRITE_ATTEMPTS; attempt++) {
      const v = floor ? newRecordIdAfter(floor) : newRecordId();
      const callerItems = items(v);
      try {
        await this.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              ...callerItems,
              {
                Put: {
                  TableName: this.table,
                  Item: { ...controlKeys.registry(), version: v },
                  ConditionExpression: 'attribute_not_exists(pk) OR version < :v',
                  ExpressionAttributeValues: { ':v': v },
                },
              },
            ],
          }),
        );
        return v;
      } catch (err) {
        const e = err as { name?: string; CancellationReasons?: { Code?: string }[] };
        if (e.name !== 'TransactionCanceledException') throw err;
        if (conflictOnly(err)) {
          if (attempt < POINTER_WRITE_ATTEMPTS - 1) await this.backoff(attempt);
          continue;
        }
        const reasons = e.CancellationReasons ?? [];
        const pointerLost = reasons[callerItems.length]?.Code === 'ConditionalCheckFailed';
        const callerFailed = reasons
          .slice(0, callerItems.length)
          .some((r) => r.Code === 'ConditionalCheckFailed');
        if (callerFailed) throw onConflict();
        if (!pointerLost) throw err;
        // A newer version committed first (possibly from a process whose clock is ahead of ours):
        // read it and allocate strictly above it, so the retry cannot lose the same race again.
        const current = await this.doc.send(
          new GetCommand({
            TableName: this.table,
            Key: controlKeys.registry(),
            ConsistentRead: true,
          }),
        );
        floor = (current.Item as { version?: string } | undefined)?.version;
      }
    }
    throw new Error('registry write lost the version race repeatedly; retry');
  }

  async listSources(): Promise<SourceRecord[]> {
    return (await this.listKind('source')).map((i) => i.record as SourceRecord);
  }

  async getCollector(collectorId: string): Promise<CollectorRecord | undefined> {
    const item = await this.get<{ record: CollectorRecord }>(controlKeys.collector(collectorId));
    return item?.record;
  }

  async getCollectorByClientId(clientId: string): Promise<CollectorRecord | undefined> {
    const link = await this.get<{ collectorId: string }>(controlKeys.client(clientId));
    if (!link) return undefined;
    const record = await this.getCollector(link.collectorId);
    // The record must point back at this client; a stale or foreign link grants nothing.
    return record?.clientId === clientId ? record : undefined;
  }

  async createCollector(record: CollectorRecord): Promise<string> {
    const v = await this.commitVersioned(
      (version) => [
        {
          Put: {
            TableName: this.table,
            Item: this.collectorItem({ ...record, registryVersion: version }),
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
        {
          Put: {
            TableName: this.table,
            Item: { ...controlKeys.client(record.clientId), collectorId: record.collectorId },
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
        {
          Put: {
            TableName: this.table,
            Item: {
              ...controlKeys.collectorVersion(record.collectorId, version),
              version,
              record: { ...record, registryVersion: version },
            },
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
      ],
      () => new CollectorExistsError(),
    );
    record.registryVersion = v;
    return v;
  }

  private collectorItem(record: CollectorRecord) {
    return {
      ...controlKeys.collector(record.collectorId),
      kind: 'collector',
      status: record.enabled ? 'enabled' : 'disabled',
      updatedAt: record.updatedAt,
      record,
    };
  }

  async putCollector(record: CollectorRecord): Promise<string> {
    const readAt = record.registryVersion;
    const v = await this.commitVersioned(
      (version) => [
        {
          Put: {
            TableName: this.table,
            Item: this.collectorItem({ ...record, registryVersion: version }),
            ...unchangedSince(readAt, record.clientId, true),
          },
        },
        {
          Put: {
            TableName: this.table,
            Item: {
              ...controlKeys.collectorVersion(record.collectorId, version),
              version,
              record: { ...record, registryVersion: version },
            },
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
      ],
      () => new ConcurrentUpdateError(),
    );
    record.registryVersion = v;
    return v;
  }

  async deleteCollector(record: CollectorRecord): Promise<string> {
    return this.commitVersioned(
      (version) => [
        {
          Delete: {
            TableName: this.table,
            Key: controlKeys.client(record.clientId),
            ConditionExpression: 'collectorId = :cid',
            ExpressionAttributeValues: { ':cid': record.collectorId },
          },
        },
        {
          Delete: {
            TableName: this.table,
            Key: controlKeys.collector(record.collectorId),
            ...unchangedSince(record.registryVersion, record.clientId),
          },
        },
        {
          Put: {
            TableName: this.table,
            Item: {
              ...controlKeys.collectorVersion(record.collectorId, version),
              version,
              deleted: true,
              record,
            },
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
      ],
      () => new ConcurrentUpdateError(),
    );
  }

  async listCollectors(): Promise<CollectorRecord[]> {
    return (await this.listKind('collector')).map((i) => i.record as CollectorRecord);
  }

  /** Enabled and disabled records both carry a status, so the byStatus index lists everything of a kind. */
  private async listKind(kind: string): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (const status of ['enabled', 'disabled']) {
      let cursor: Record<string, unknown> | undefined;
      do {
        const r = await this.doc.send(
          new QueryCommand({
            TableName: this.table,
            IndexName: 'byStatus',
            KeyConditionExpression: '#s = :s',
            FilterExpression: '#k = :k',
            ExpressionAttributeNames: { '#s': 'status', '#k': 'kind' },
            ExpressionAttributeValues: { ':s': status, ':k': kind },
            ExclusiveStartKey: cursor,
          }),
        );
        out.push(...((r.Items ?? []) as Record<string, unknown>[]));
        cursor = r.LastEvaluatedKey;
      } while (cursor);
    }
    return out;
  }

  /**
   * The pointer, read on every call; the revision it names, from this instance's cache when it
   * is there. A read or compile that fails is not cached and throws SchemaUnavailable (503).
   */
  async getActiveSchema(): Promise<ActiveSchema | undefined> {
    let active: { version?: unknown } | undefined;
    try {
      active = await this.get<{ version?: unknown }>(controlKeys.schemaActive());
    } catch (err) {
      throw new SchemaUnavailable({ cause: err });
    }
    if (!active) return undefined;
    const version = Number(active.version);
    if (!Number.isSafeInteger(version) || version < 1) throw new SchemaUnavailable();
    const cached = this.schemas.get(version);
    if (cached) return cached;
    let entry: ActiveSchema;
    try {
      const v = await this.get<{ version: number; activatedAt: string; document: unknown }>(
        controlKeys.schemaVersion(version),
      );
      if (!v) return undefined;
      entry = {
        version: v.version,
        activatedAt: v.activatedAt,
        document: v.document,
        compiled: compileSchema(v.document),
      };
    } catch (err) {
      throw new SchemaUnavailable({ cause: err });
    }
    this.schemas.set(entry);
    return entry;
  }

  async putSchema(document: unknown, activatedAt: string): Promise<number> {
    // Version item and ACTIVE pointer in one transaction, guarded on the pointer's current
    // value, so a concurrent or interrupted activation can neither skip nor wedge a version.
    for (let attempt = 0; attempt < POINTER_WRITE_ATTEMPTS; attempt++) {
      const active = await this.get<{ version: number }>(controlKeys.schemaActive());
      const version = (active?.version ?? 0) + 1;
      try {
        await this.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: this.table,
                  Item: { ...controlKeys.schemaVersion(version), version, activatedAt, document },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Put: {
                  TableName: this.table,
                  Item: { ...controlKeys.schemaActive(), version, activatedAt },
                  ...(active
                    ? {
                        ConditionExpression: 'version = :v',
                        ExpressionAttributeValues: { ':v': active.version },
                      }
                    : { ConditionExpression: 'attribute_not_exists(pk)' }),
                },
              },
            ],
          }),
        );
        return version;
      } catch (err) {
        if ((err as { name?: string }).name !== 'TransactionCanceledException') throw err;
        // Another activation won (re-read and retry at once), or merges hold the pointer.
        if (conflictOnly(err) && attempt < POINTER_WRITE_ATTEMPTS - 1) await this.backoff(attempt);
      }
    }
    throw new Error('schema activation conflicted repeatedly; retry');
  }

  async getRegistryVersion(): Promise<string> {
    const r = await this.get<{ version: string }>(controlKeys.registry());
    return r?.version ?? '1970-01-01T00:00:00.000Z';
  }

  async touchSource(sourceId: string, at: string, ok: boolean): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: controlKeys.sourceHealth(sourceId),
        UpdateExpression: ok
          ? 'SET lastSuccessAt = :at, updatedAt = :at'
          : 'SET lastFailureAt = :at, updatedAt = :at',
        ExpressionAttributeValues: { ':at': at },
      }),
    );
  }
}

export class DynamoObservationStore implements ObservationStore {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async putObservation(
    observation: NormalizedObservation,
    housekeeping: ArchiveHousekeeping,
  ): Promise<PutObservationResult> {
    const { sourceId, observationId, receivedAt } = observation;
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.table,
                Item: {
                  ...observationKeys.observation(sourceId, observationId),
                  sourceId,
                  observationId,
                  observedAt: observation.observedAt,
                  receivedAt,
                  assetType: observation.assetType,
                  // Housekeeping, not evidence. No `ttl`: only confirmed archival sets it (ADR-0011).
                  instance: housekeeping.instance,
                  archivePending: housekeeping.archivePending,
                  hotUntil: housekeeping.hotUntil,
                  observation,
                },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              // The work token (ADR-0017 section 2), under a T shard the archiver cannot read.
              Put: {
                TableName: this.table,
                Item: {
                  ...observationKeys.todo(sourceId, observationId, housekeeping.instance),
                  receivedAt,
                  archivePending: todoShard(sourceId, observationId, housekeeping.instance),
                },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
          ],
        }),
      );
      return 'created';
    } catch (err) {
      const e = err as { name?: string; CancellationReasons?: { Code?: string }[] };
      // The observation's own condition failing is the duplicate outcome; anything else is not.
      if (
        e.name === 'TransactionCanceledException' &&
        e.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed'
      )
        return 'duplicate';
      throw err;
    }
  }

  async getObservation(
    sourceId: string,
    observationId: string,
  ): Promise<StoredObservation | undefined> {
    // Strongly consistent: this read follows a conditional-put collision and must see the committed item.
    const r = await this.doc.send(
      new GetCommand({
        TableName: this.table,
        Key: observationKeys.observation(sourceId, observationId),
        ConsistentRead: true,
      }),
    );
    const item = r.Item as
      | {
          observation?: NormalizedObservation;
          receivedAt?: string;
          instance?: string;
          hotUntil?: number;
        }
      | undefined;
    if (!item?.observation || typeof item.receivedAt !== 'string') return undefined;
    return {
      observation: item.observation,
      receivedAt: item.receivedAt,
      ...(typeof item.instance === 'string' ? { instance: item.instance } : {}),
      ...(typeof item.hotUntil === 'number' ? { hotUntil: item.hotUntil } : {}),
    };
  }

  async putBatchReceipt(receipt: BatchReceipt): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          ...observationKeys.batchReceipt(receipt.sourceId, receipt.receivedAt, receipt.requestId),
          ...receipt,
        },
      }),
    );
  }
}

/** The sparse index of observations whose archival is not yet confirmed (ADR-0011). */
export const ARCHIVE_PENDING_INDEX = 'byArchivePending';

/** Control-table partition holding the archive sweep's per-shard checkpoints. */
export const SWEEP_PARTITION = 'SWEEP#archive';

function isConditionFailure(err: unknown): boolean {
  return (err as { name?: string }).name === 'ConditionalCheckFailedException';
}

/**
 * Reads of the sparse `byArchivePending` index: one shard's entries received before a cutoff,
 * oldest first, and its oldest entry. Each role may query only its own shard letters: the
 * archiver `P`, the to-do sweep `T` (ADR-0017 section 11).
 */
export class DynamoPendingIndex {
  constructor(
    protected readonly doc: DynamoDBDocumentClient,
    protected readonly table: string,
  ) {}

  async listPending(
    shard: string,
    cutoff: string,
    limit: number,
    startKey?: Record<string, unknown>,
  ): Promise<PendingPage> {
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: ARCHIVE_PENDING_INDEX,
        KeyConditionExpression: '#pending = :shard AND #receivedAt < :cutoff',
        ExpressionAttributeNames: { '#pending': 'archivePending', '#receivedAt': 'receivedAt' },
        ExpressionAttributeValues: { ':shard': shard, ':cutoff': cutoff },
        Limit: limit,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }),
    );
    const entries = (r.Items ?? []).map((i) => ({
      key: { pk: String(i.pk), sk: String(i.sk) },
      receivedAt: String(i.receivedAt),
      ...(typeof i.instance === 'string' ? { instance: i.instance } : {}),
    }));
    return { entries, ...(r.LastEvaluatedKey ? { next: r.LastEvaluatedKey } : {}) };
  }

  /** A GSI start key is the index keys plus the table keys of the last item read. */
  resumeAfter(shard: string, entry: { key: ItemKey; receivedAt: string }): Record<string, unknown> {
    return {
      archivePending: shard,
      receivedAt: entry.receivedAt,
      pk: entry.key.pk,
      sk: entry.key.sk,
    };
  }

  async oldestPending(shard: string): Promise<string | undefined> {
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: ARCHIVE_PENDING_INDEX,
        KeyConditionExpression: '#pending = :shard',
        ExpressionAttributeNames: { '#pending': 'archivePending' },
        ExpressionAttributeValues: { ':shard': shard },
        ScanIndexForward: true,
        Limit: 1,
      }),
    );
    const first = r.Items?.[0];
    return first ? String(first.receivedAt) : undefined;
  }
}

/**
 * The archiver's access to the observations table. Every call stays inside what its IAM role
 * allows: GetItem, Query on the pending index, and the one housekeeping UpdateItem, which names
 * only `pk`, `sk`, `instance`, `ttl`, `archivedAt`, and `archivePending` and returns nothing.
 */
export class DynamoArchiveStore extends DynamoPendingIndex implements ArchiveObservationStore {
  async getForArchive(key: ItemKey): Promise<ArchiveItem | undefined> {
    const r = await this.doc.send(
      new GetCommand({ TableName: this.table, Key: key, ConsistentRead: true }),
    );
    const item = r.Item as
      | {
          receivedAt: string;
          observation: NormalizedObservation;
          instance?: string;
          hotUntil?: number;
          archivedAt?: string;
        }
      | undefined;
    if (!item) return undefined;
    return {
      key,
      receivedAt: item.receivedAt,
      observation: item.observation,
      ...(item.instance ? { instance: item.instance } : {}),
      ...(typeof item.hotUntil === 'number' ? { hotUntil: item.hotUntil } : {}),
      ...(item.archivedAt ? { archivedAt: item.archivedAt } : {}),
    };
  }

  async markArchived(
    key: ItemKey,
    instance: string,
    expiryEpochSeconds: number,
    archivedAt: string,
  ): Promise<'marked' | 'conditionFailed'> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: key,
          UpdateExpression: 'SET #ttl = :expiry, #archivedAt = :now REMOVE #pending',
          ConditionExpression:
            'attribute_exists(#pk) AND #instance = :instance AND attribute_not_exists(#archivedAt)',
          ExpressionAttributeNames: {
            '#ttl': 'ttl',
            '#archivedAt': 'archivedAt',
            '#pending': 'archivePending',
            '#pk': 'pk',
            '#instance': 'instance',
          },
          ExpressionAttributeValues: {
            ':expiry': expiryEpochSeconds,
            ':now': archivedAt,
            ':instance': instance,
          },
          ReturnValues: 'NONE',
        }),
      );
      return 'marked';
    } catch (err) {
      if (isConditionFailure(err)) return 'conditionFailed';
      throw err;
    }
  }

  async countPending(
    shard: string,
    stopAtMs?: number,
  ): Promise<{ count: number; complete: boolean }> {
    let count = 0;
    let startKey: Record<string, unknown> | undefined;
    do {
      if (stopAtMs !== undefined && Date.now() >= stopAtMs) return { count, complete: false };
      const r = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: ARCHIVE_PENDING_INDEX,
          KeyConditionExpression: '#pending = :shard',
          ExpressionAttributeNames: { '#pending': 'archivePending' },
          ExpressionAttributeValues: { ':shard': shard },
          Select: 'COUNT',
          ...(startKey ? { ExclusiveStartKey: startKey } : {}),
        }),
      );
      count += r.Count ?? 0;
      startKey = r.LastEvaluatedKey;
    } while (startKey);
    return { count, complete: true };
  }
}

/**
 * Sweep checkpoints: one item per shard, `SHARD#<shard>`, and the rotation, `ROTATION`, under the
 * sweep's own partition in the control table: `SWEEP#archive` by default, `SWEEP#process-todo`
 * for the to-do sweep. Each sweep's role may touch only its own partition.
 */
export class DynamoSweepCheckpoints implements SweepCheckpointStore {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly partition: string = SWEEP_PARTITION,
    /** Strongly consistent reads (the to-do sweep); the archiver reads eventually consistent. */
    private readonly consistentRead = false,
  ) {}

  private get(sk: string) {
    return this.doc.send(
      new GetCommand({
        TableName: this.table,
        Key: { pk: this.partition, sk },
        ...(this.consistentRead ? { ConsistentRead: true } : {}),
      }),
    );
  }

  async getCheckpoint(shard: string): Promise<SweepCheckpoint | undefined> {
    const r = await this.get(`SHARD#${shard}`);
    return (r.Item as { checkpoint?: SweepCheckpoint } | undefined)?.checkpoint;
  }

  async getStartShard(): Promise<number> {
    const r = await this.get('ROTATION');
    const n = (r.Item as { startShard?: unknown } | undefined)?.startShard;
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 0;
  }

  async putStartShard(index: number): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: { pk: this.partition, sk: 'ROTATION', startShard: index },
      }),
    );
  }

  async putCheckpoint(shard: string, checkpoint: SweepCheckpoint): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: { pk: this.partition, sk: `SHARD#${shard}`, checkpoint },
      }),
    );
  }
}
