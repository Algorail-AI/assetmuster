/** DynamoDB-backed ControlStore and ObservationStore. */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { compileSchema, type NormalizedObservation } from '@muster/shared';
import { controlKeys, observationKeys } from '../keys.js';
import type {
  ActiveSchema,
  BatchReceipt,
  CollectorRecord,
  ControlStore,
  ObservationStore,
  PutObservationResult,
  SourceRecord,
} from './types.js';

export function documentClient(client = new DynamoDBClient({})): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
}

export class DynamoControlStore implements ControlStore {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  private async get<T>(key: { pk: string; sk: string }): Promise<T | undefined> {
    const r = await this.doc.send(new GetCommand({ TableName: this.table, Key: key }));
    return r.Item as T | undefined;
  }

  async getSource(sourceId: string): Promise<SourceRecord | undefined> {
    const item = await this.get<{ record: SourceRecord }>(controlKeys.source(sourceId));
    return item?.record;
  }

  async putSource(record: SourceRecord): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          ...controlKeys.source(record.sourceId),
          kind: 'source',
          status: record.enabled ? 'enabled' : 'disabled',
          updatedAt: record.updatedAt,
          record,
        },
      }),
    );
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
    return link ? this.getCollector(link.collectorId) : undefined;
  }

  async putCollector(record: CollectorRecord): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          ...controlKeys.collector(record.collectorId),
          kind: 'collector',
          status: record.enabled ? 'enabled' : 'disabled',
          updatedAt: record.updatedAt,
          record,
        },
      }),
    );
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: { ...controlKeys.client(record.clientId), collectorId: record.collectorId },
      }),
    );
  }

  async deleteCollector(record: CollectorRecord): Promise<void> {
    await this.doc.send(
      new DeleteCommand({ TableName: this.table, Key: controlKeys.client(record.clientId) }),
    );
    await this.doc.send(
      new DeleteCommand({ TableName: this.table, Key: controlKeys.collector(record.collectorId) }),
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

  async getActiveSchema(): Promise<ActiveSchema | undefined> {
    const active = await this.get<{ version: number }>(controlKeys.schemaActive());
    if (!active) return undefined;
    const v = await this.get<{ version: number; activatedAt: string; document: unknown }>(
      controlKeys.schemaVersion(active.version),
    );
    if (!v) return undefined;
    return {
      version: v.version,
      activatedAt: v.activatedAt,
      document: v.document,
      compiled: compileSchema(v.document),
    };
  }

  async putSchema(document: unknown, activatedAt: string): Promise<number> {
    const active = await this.get<{ version: number }>(controlKeys.schemaActive());
    const version = (active?.version ?? 0) + 1;
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: { ...controlKeys.schemaVersion(version), version, activatedAt, document },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: { ...controlKeys.schemaActive(), version, activatedAt },
      }),
    );
    return version;
  }

  async getRegistryVersion(): Promise<string> {
    const r = await this.get<{ version: string }>(controlKeys.registry());
    return r?.version ?? '1970-01-01T00:00:00.000Z';
  }

  async bumpRegistryVersion(at: string): Promise<string> {
    await this.doc.send(
      new PutCommand({ TableName: this.table, Item: { ...controlKeys.registry(), version: at } }),
    );
    return at;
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
    ttlEpochSeconds: number,
  ): Promise<PutObservationResult> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: {
            ...observationKeys.observation(observation.sourceId, observation.observationId),
            sourceId: observation.sourceId,
            observationId: observation.observationId,
            observedAt: observation.observedAt,
            receivedAt: observation.receivedAt,
            assetType: observation.assetType,
            ttl: ttlEpochSeconds,
            observation,
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      return 'created';
    } catch (err) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return 'duplicate';
      throw err;
    }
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
