/**
 * DynamoDB and S3 implementation of the rebuild store. Every request is one the rebuild role of
 * ADR-0017 section 13 allows: strongly consistent reads of the live tables and the evidence
 * bucket, a scan of the observations table limited to keys and decisions, and writes to the fresh
 * target table and the run's checkpoint only. Items are written in exactly the worker's shapes,
 * so the worker carries on from a rebuilt table as if it had built it.
 */
import { GetObjectCommand, ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { encodeKeyComponent } from '@muster/shared';
import { controlKeys } from '../keys.js';
import { processingKeys, VIEW_PARTS, type OccurrenceId } from '../processing/keys.js';
import type { HolderRecord, SourceView } from '../processing/model.js';
import { DynamoProcessingStore, measured, toHolder, viewItem } from '../processing/store.js';
import type {
  Cursor,
  LedgerEntry,
  RebuildHead,
  RebuildPublish,
  RebuildStore,
  ReviewItem,
  ScannedItem,
} from './ports.js';
import { MAX_OBJECT_BYTES } from './ports.js';

export interface RebuildTables {
  observations: string;
  control: string;
  evidenceBucket: string;
  /** The fresh inventory table this run fills. */
  target: string;
}

/** Must match REBUILD_SCAN_ATTRIBUTES in the processing stack (the role's scan projection). */
export const SCAN_ATTRIBUTES = ['pk', 'sk', 'instance', 'receivedAt', 'decision'] as const;

const isCancel = (err: unknown) =>
  (err as { name?: string }).name === 'TransactionCanceledException';
const isConditionFailure = (err: unknown) =>
  (err as { name?: string }).name === 'ConditionalCheckFailedException';

const runKey = (runId: string) => ({ pk: `REBUILD#${runId}`, sk: 'RUN' });

export class DynamoRebuildStore implements RebuildStore {
  /** The pipeline's own reads, pointed at the target table: schema, registry, views, items. */
  private readonly reads: DynamoProcessingStore;

  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly s3: S3Client,
    private readonly t: RebuildTables,
  ) {
    this.reads = new DynamoProcessingStore(doc, s3, {
      observations: t.observations,
      inventory: t.target,
      control: t.control,
      evidenceBucket: t.evidenceBucket,
    });
  }

  private async get(table: string, key: { pk: string; sk: string }) {
    const r = await this.doc.send(
      new GetCommand({ TableName: table, Key: { pk: key.pk, sk: key.sk }, ConsistentRead: true }),
    );
    return r.Item as Record<string, unknown> | undefined;
  }

  private async put(item: Record<string, unknown>) {
    await this.doc.send(
      new PutCommand({ TableName: this.t.target, Item: measured(item), ReturnValues: 'NONE' }),
    );
  }

  // ----- Observations table

  async scanObservations(cursor?: Cursor) {
    const names = Object.fromEntries(SCAN_ATTRIBUTES.map((a, i) => [`#a${i}`, a]));
    const r = await this.doc.send(
      new ScanCommand({
        TableName: this.t.observations,
        ConsistentRead: true,
        Select: 'SPECIFIC_ATTRIBUTES',
        ProjectionExpression: Object.keys(names).join(', '),
        ExpressionAttributeNames: names,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    return {
      items: (r.Items ?? []) as ScannedItem[],
      ...(r.LastEvaluatedKey ? { cursor: r.LastEvaluatedKey } : {}),
    };
  }

  getObservationItem(o: OccurrenceId) {
    return this.reads.getObservationItem(o);
  }

  async decisionItemExists(key: { pk: string; sk: string }) {
    return !!(await this.get(this.t.observations, key));
  }

  // ----- Evidence bucket

  async listDecisionKeys(startAfter: string | undefined, max: number) {
    const r = await this.s3.send(
      new ListObjectsV2Command({
        Bucket: this.t.evidenceBucket,
        Prefix: 'decisions/auto/',
        MaxKeys: max,
        ...(startAfter ? { StartAfter: startAfter } : {}),
      }),
    );
    return {
      keys: (r.Contents ?? []).map((c) => c.Key!).filter((k) => !!k),
      more: r.IsTruncated === true,
    };
  }

  async readObject(key: string) {
    try {
      const r = await this.s3.send(
        new GetObjectCommand({ Bucket: this.t.evidenceBucket, Key: key }),
      );
      // Bounded before the body is buffered: an oversized object must not exhaust memory.
      if (r.ContentLength === undefined || r.ContentLength > MAX_OBJECT_BYTES) {
        (r.Body as { destroy?: () => void } | undefined)?.destroy?.();
        return { kind: 'oversized' as const };
      }
      const bytes = (await r.Body?.transformToByteArray()) ?? new Uint8Array();
      if (bytes.length > MAX_OBJECT_BYTES) return { kind: 'oversized' as const };
      try {
        return {
          kind: 'found' as const,
          body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
        };
      } catch {
        return { kind: 'invalid' as const };
      }
    } catch (err) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      // With listing granted on the prefix, S3 answers 404 for a missing key. A 403 is a refusal,
      // never proof of absence, so it propagates and the run is retried.
      if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404)
        return { kind: 'missing' as const };
      throw err;
    }
  }

  // ----- Control table

  getSchemaRevision(revision: string) {
    return this.reads.getSchemaRevision(revision);
  }

  async schemaActivatedAt(n: number) {
    const item = await this.get(this.t.control, controlKeys.schemaVersion(n));
    return typeof item?.activatedAt === 'string' ? item.activatedAt : undefined;
  }

  getPointers() {
    return this.reads.getPointers();
  }

  getRegistration(sourceId: string, registryVersion: string) {
    return this.reads.getRegistration(sourceId, registryVersion);
  }

  async reviewExists(key: { pk: string; sk: string }) {
    return !!(await this.get(this.t.control, key));
  }

  async listReviews(month: string, cursor?: Cursor) {
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.t.control,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': `REVIEW#${month}` },
        ConsistentRead: true,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    return {
      items: (r.Items ?? []) as ReviewItem[],
      ...(r.LastEvaluatedKey ? { cursor: r.LastEvaluatedKey } : {}),
    };
  }

  async getRun(runId: string) {
    const item = await this.get(this.t.control, runKey(runId));
    if (!item) return undefined;
    // The checkpoint without its key attributes.
    return Object.fromEntries(Object.entries(item).filter(([k]) => k !== 'pk' && k !== 'sk'));
  }

  async putRun(runId: string, run: Record<string, unknown>) {
    await this.doc.send(
      new PutCommand({
        TableName: this.t.control,
        // The key last, so nothing in the checkpoint can move it.
        Item: measured({ kind: 'rebuild-run', ...run, ...runKey(runId) }),
        ReturnValues: 'NONE',
      }),
    );
  }

  // ----- Target table

  async ensureHead(assetId: string, assetType: string): Promise<'ok' | 'type-conflict'> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.t.target,
          Key: processingKeys.head(assetId),
          UpdateExpression: 'SET assetId = :a, assetType = :t',
          ConditionExpression: 'attribute_not_exists(pk) OR assetType = :t',
          ExpressionAttributeValues: { ':a': assetId, ':t': assetType },
          ReturnValues: 'NONE',
        }),
      );
      return 'ok';
    } catch (err) {
      if (isConditionFailure(err)) return 'type-conflict';
      throw err;
    }
  }

  async getHolder(key: { pk: string; sk: string }): Promise<HolderRecord | undefined> {
    const item = await this.get(this.t.target, key);
    return item ? toHolder(item) : undefined;
  }

  async putHolder(key: { pk: string; sk: string }, h: HolderRecord) {
    await this.put({
      ...key,
      assetId: h.assetId,
      ...(h.version !== undefined ? { version: h.version } : {}),
      raws: h.raws,
      ...(h.rawOverflow ? { rawOverflow: true } : {}),
    });
  }

  async putTypeListing(assetType: string, assetId: string) {
    await this.put({ ...processingKeys.typeListing(assetType, assetId), assetId });
  }

  async putLedger(assetId: string, e: LedgerEntry) {
    await this.put({
      pk: `ASSET#${assetId}`,
      sk: e.sk,
      ...(e.gen !== undefined ? { gen: e.gen } : {}),
      occurrence: e.occurrence,
    });
  }

  async queryLedger(assetId: string, cursor?: Cursor) {
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.t.target,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :l)',
        ExpressionAttributeValues: { ':pk': `ASSET#${assetId}`, ':l': 'LEDGER#' },
        ConsistentRead: true,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    return {
      entries: (r.Items ?? []).map((i) => ({
        sk: String(i.sk),
        ...(typeof i.gen === 'number' ? { gen: i.gen } : {}),
        occurrence: i.occurrence as LedgerEntry['occurrence'],
      })),
      ...(r.LastEvaluatedKey ? { cursor: r.LastEvaluatedKey } : {}),
    };
  }

  async setLedgerGen(assetId: string, sk: string, gen: number) {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.t.target,
        Key: { pk: `ASSET#${assetId}`, sk },
        UpdateExpression: 'SET gen = :g',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':g': gen },
        ReturnValues: 'NONE',
      }),
    );
  }

  async putView(assetId: string, view: SourceView) {
    // Each item at version 1: the worker's compare-and-swap only needs the version it reads.
    for (const part of VIEW_PARTS) await this.put(viewItem(assetId, view, part, 1));
  }

  getAllViews(assetId: string) {
    return this.reads.getAllViews(assetId);
  }

  async putHead(h: RebuildHead) {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.t.target,
        Key: processingKeys.head(h.assetId),
        UpdateExpression:
          'SET headShard = :h, sources = :s, assignGen = :g, foldedGen = :g, viewsVersion = :one, mergeGen = :zero',
        ConditionExpression: 'assetType = :t',
        ExpressionAttributeValues: {
          ':h': h.headShard,
          ':s': new Set(h.sources),
          ':g': h.assignGen,
          ':one': 1,
          ':zero': 0,
          ':t': h.assetType,
        },
        ReturnValues: 'NONE',
      }),
    );
  }

  async listTypeAssets(assetType: string, cursor?: Cursor) {
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.t.target,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': `TYPE#${encodeKeyComponent(assetType)}` },
        ConsistentRead: true,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    return {
      assetIds: (r.Items ?? []).map((i) => String(i.assetId)),
      ...(r.LastEvaluatedKey ? { cursor: r.LastEvaluatedKey } : {}),
    };
  }

  async getHead(assetId: string) {
    const item = await this.get(this.t.target, processingKeys.head(assetId));
    if (!item) return undefined;
    const sources = item.sources;
    return {
      assetId,
      assetType: String(item.assetType),
      headShard: String(item.headShard),
      sources: sources instanceof Set ? [...(sources as Set<string>)].sort() : [],
      assignGen: Number(item.assignGen ?? 0),
      viewsVersion: Number(item.viewsVersion ?? 0),
      ...(typeof item.rebuiltBy === 'string' ? { rebuiltBy: item.rebuiltBy } : {}),
    };
  }

  async publish(p: RebuildPublish): Promise<'ok' | 'conflict'> {
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.t.target,
                Key: processingKeys.head(p.assetId),
                UpdateExpression: p.blocked
                  ? 'SET mergeGen = :one, mergedState = :st, mergeBlocked = :st, rebuiltBy = :run'
                  : 'SET mergeGen = :one, mergedState = :st, rebuiltBy = :run REMOVE mergeBlocked',
                ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(rebuiltBy)',
                ExpressionAttributeValues: { ':one': 1, ':st': p.state, ':run': p.runId },
              },
            },
            {
              Put: {
                TableName: this.t.target,
                Item: measured({ ...processingKeys.current(p.assetId), ...p.current }),
              },
            },
            {
              ConditionCheck: {
                TableName: this.t.control,
                Key: controlKeys.schemaActive(),
                ConditionExpression: 'version = :r',
                ExpressionAttributeValues: { ':r': Number(p.pointers.schemaRevision) },
              },
            },
            {
              ConditionCheck: {
                TableName: this.t.control,
                Key: controlKeys.registry(),
                ConditionExpression: 'version = :reg',
                ExpressionAttributeValues: { ':reg': p.pointers.registryVersion },
              },
            },
          ],
        }),
      );
      return 'ok';
    } catch (err) {
      if (isCancel(err)) return 'conflict';
      throw err;
    }
  }
}
