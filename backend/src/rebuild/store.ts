/**
 * DynamoDB and S3 implementation of the rebuild store. Every request is one the rebuild role of
 * ADR-0017 section 13 allows: strongly consistent reads of the live tables and the evidence
 * bucket, a scan of the observations table limited to keys and decisions, and writes to the fresh
 * target table and the run's checkpoint only. Items are written in exactly the worker's shapes,
 * so the worker carries on from a rebuilt table as if it had built it.
 *
 * In an evidence restore (ADR-0018) the observations and control tables named here are the fresh
 * generations, and the store also makes the restore's writes: puts conditioned on an absent key,
 * never an overwrite.
 */
import { ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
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
import type { ChangeItem } from '../processing/change-log.js';
import type { HolderRecord, SourceView } from '../processing/model.js';
import { DynamoProcessingStore, measured, toHolder, viewItem } from '../processing/store.js';
import { CURRENT_ATTRIBUTES } from '../read/handler.js';
import { readBoundedObject } from '../store/bounded-object.js';
import { at, type EvidenceBucket } from '../store/evidence-bucket.js';
import type { SourceRecord } from '../store/types.js';
import { OWNER_KEY, type Owner } from './claim.js';
import { LEDGER_PAGE } from './ports.js';
import type {
  Cursor,
  LedgerEntry,
  RebuildHead,
  RebuildPublish,
  RebuildStore,
  RestoreItem,
  RestoreStore,
  ReviewItem,
  ScannedItem,
} from './ports.js';

export interface RebuildTables {
  /** The live observations and control tables; in a restore, the fresh generations. */
  observations: string;
  control: string;
  evidenceBucket: EvidenceBucket;
  /** The fresh inventory table this run fills. */
  target: string;
  /**
   * The live inventory table, read for belief history only: its change-log entries and current
   * records (section 13, phase 8). A repair rebuild's alone; a restore reads no live table.
   */
  live?: string;
}

/** Must match REBUILD_SCAN_ATTRIBUTES in the processing stack (the role's scan projection). */
export const SCAN_ATTRIBUTES = ['pk', 'sk', 'instance', 'receivedAt', 'decision'] as const;

const isCancel = (err: unknown) =>
  (err as { name?: string }).name === 'TransactionCanceledException';
const isConditionFailure = (err: unknown) =>
  (err as { name?: string }).name === 'ConditionalCheckFailedException';

/**
 * How a transaction ended: 'conflict' when a condition of its own failed, 'contended' when only
 * another request on the same items cancelled it. Any other error is thrown.
 */
function cancelled(err: unknown): 'conflict' | 'contended' {
  if (!isCancel(err)) throw err;
  const reasons = (err as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? [];
  const codes = reasons.map((r) => r.Code ?? 'None').filter((c) => c !== 'None');
  if (codes.includes('ConditionalCheckFailed')) return 'conflict';
  if (codes.length > 0 && codes.every((c) => c === 'TransactionConflict')) return 'contended';
  throw err;
}

const runKey = (runId: string) => ({ pk: `REBUILD#${runId}`, sk: 'RUN' });
const shardKey = (runId: string, shard: number) => ({
  pk: `REBUILD#${runId}`,
  sk: `SHARD#${String(shard).padStart(3, '0')}`,
});

export class DynamoRebuildStore implements RebuildStore, RestoreStore {
  /** The pipeline's own reads, pointed at the target table: schema, registry, views, items. */
  private readonly reads: DynamoProcessingStore;
  /**
   * Registrations found at exactly the version asked for, by source and version: a version's copy
   * is written once and never changes. Any other answer (the latest copy before the version, or
   * none) is asked again, since a version ahead of the registry could still be written.
   */
  private readonly registrations = new Map<string, SourceRecord>();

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

  async scanObservations(cursor?: Cursor, segment?: { segment: number; of: number }) {
    const names = Object.fromEntries(SCAN_ATTRIBUTES.map((a, i) => [`#a${i}`, a]));
    const r = await this.doc.send(
      new ScanCommand({
        TableName: this.t.observations,
        ConsistentRead: true,
        Select: 'SPECIFIC_ATTRIBUTES',
        ProjectionExpression: Object.keys(names).join(', '),
        ExpressionAttributeNames: names,
        ...(segment && segment.of > 1
          ? { Segment: segment.segment, TotalSegments: segment.of }
          : {}),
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
        ...at(this.t.evidenceBucket),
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

  readObject(key: string) {
    return readBoundedObject(this.s3, this.t.evidenceBucket, key);
  }

  /** The common prefixes one level under `prefix`, after `startAfter`, every page of them. */
  private async prefixes(prefix: string, startAfter: string | undefined, max: number) {
    const out: string[] = [];
    let token: string | undefined;
    do {
      const r = await this.s3.send(
        new ListObjectsV2Command({
          ...at(this.t.evidenceBucket),
          Prefix: prefix,
          Delimiter: '/',
          ...(token ? { ContinuationToken: token } : startAfter ? { StartAfter: startAfter } : {}),
        }),
      );
      for (const p of r.CommonPrefixes ?? []) if (p.Prefix) out.push(p.Prefix);
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token && out.length < max);
    return out;
  }

  /**
   * Units after `after`, in key order: the rest of its day's sources, then each following day's.
   * Starting after `<prefix without its slash>0` skips every key under that prefix, since `/` is
   * the character just before `0`, and nothing else.
   */
  async nextUnits(after: string | undefined, max: number) {
    const past = (prefix: string) => `${prefix.slice(0, -1)}0`;
    const units: string[] = [];
    let day: string | undefined;
    if (after) {
      day = after.slice(0, after.indexOf('/', 'observations/'.length) + 1);
      units.push(...(await this.prefixes(day, past(after), max)));
    }
    while (units.length < max) {
      const days = await this.prefixes('observations/', day ? past(day) : undefined, 1);
      if (days.length === 0) break;
      for (const d of days) {
        day = d;
        units.push(...(await this.prefixes(d, undefined, max)));
        if (units.length >= max) break;
      }
    }
    return units.slice(0, max);
  }

  async listUnitKeys(unit: string, startAfter: string | undefined, max: number) {
    const r = await this.s3.send(
      new ListObjectsV2Command({
        ...at(this.t.evidenceBucket),
        Prefix: unit,
        MaxKeys: max,
        ...(startAfter ? { StartAfter: startAfter } : {}),
      }),
    );
    return {
      keys: (r.Contents ?? []).map((c) => c.Key!).filter((k) => !!k),
      more: r.IsTruncated === true,
    };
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

  async getRegistration(sourceId: string, registryVersion: string) {
    const key = `${sourceId}\n${registryVersion}`;
    const cached = this.registrations.get(key);
    if (cached) return cached;
    const found = await this.reads.getRegistration(sourceId, registryVersion);
    if (found?.registryVersion === registryVersion) this.registrations.set(key, found);
    return found;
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

  private runItem(runId: string, run: Record<string, unknown>) {
    // The key last, so nothing in the checkpoint can move it.
    return measured({ kind: 'rebuild-run', ...run, ...runKey(runId) });
  }

  private ownerPut(owner: Owner) {
    return {
      Put: {
        TableName: this.t.target,
        Item: { ...OWNER_KEY, kind: 'rebuild-owner', ...owner },
        ConditionExpression: 'attribute_not_exists(pk)',
      },
    };
  }

  async createRun(runId: string, run: Record<string, unknown>, owner?: Owner) {
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.t.control,
                Item: this.runItem(runId, run),
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            ...(owner ? [this.ownerPut(owner)] : []),
          ],
        }),
      );
      return 'ok' as const;
    } catch (err) {
      return cancelled(err);
    }
  }

  async claimRun(
    runId: string,
    run: Record<string, unknown>,
    owner: Owner,
    read: { phase: string; updatedAt: string },
  ) {
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.t.control,
                Item: this.runItem(runId, run),
                ConditionExpression:
                  'claimed = :no AND #token = :t AND targetTableId = :id AND phase = :p AND updatedAt = :u AND attribute_not_exists(stopped)',
                // TOKEN is one of DynamoDB's reserved words.
                ExpressionAttributeNames: { '#token': 'token' },
                ExpressionAttributeValues: {
                  ':no': false,
                  ':t': owner.token,
                  ':id': owner.targetTableId,
                  ':p': read.phase,
                  ':u': read.updatedAt,
                },
              },
            },
            this.ownerPut(owner),
          ],
        }),
      );
      return 'ok' as const;
    } catch (err) {
      return cancelled(err);
    }
  }

  async targetTableId() {
    const r = await this.doc.send(new DescribeTableCommand({ TableName: this.t.target }));
    return r.Table?.TableId;
  }

  async getOwner() {
    return this.get(this.t.target, OWNER_KEY);
  }

  async putRun(runId: string, run: Record<string, unknown>, expectedPhase: string) {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.t.control,
          Item: this.runItem(runId, run),
          ConditionExpression: 'phase = :p',
          ExpressionAttributeValues: { ':p': expectedPhase },
          ReturnValues: 'NONE',
        }),
      );
      return 'ok' as const;
    } catch (err) {
      if (isConditionFailure(err)) return 'conflict' as const;
      throw err;
    }
  }

  async getShard(runId: string, shard: number) {
    const item = await this.get(this.t.control, shardKey(runId, shard));
    if (!item) return undefined;
    return Object.fromEntries(Object.entries(item).filter(([k]) => k !== 'pk' && k !== 'sk'));
  }

  async putShard(
    runId: string,
    shard: number,
    state: Record<string, unknown>,
    lease: { token: string; now: string; claimSeq?: number | null },
  ) {
    const condition: {
      ConditionExpression: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, unknown>;
    } =
      lease.claimSeq === undefined
        ? {
            ConditionExpression: 'lease.#t = :t',
            ExpressionAttributeNames: { '#t': 'token' },
            ExpressionAttributeValues: { ':t': lease.token },
          }
        : lease.claimSeq === null
          ? { ConditionExpression: 'attribute_not_exists(pk)' }
          : {
              ConditionExpression:
                '#s = :seq AND (attribute_not_exists(lease) OR lease.#u < :now OR lease.#t = :t)',
              ExpressionAttributeNames: { '#s': 'seq', '#t': 'token', '#u': 'until' },
              ExpressionAttributeValues: {
                ':seq': lease.claimSeq,
                ':t': lease.token,
                ':now': lease.now,
              },
            };
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.t.control,
          Item: measured({ kind: 'rebuild-shard', ...state, ...shardKey(runId, shard) }),
          ...condition,
          ReturnValues: 'NONE',
        }),
      );
      return 'ok' as const;
    } catch (err) {
      if (isConditionFailure(err)) return 'lost' as const;
      throw err;
    }
  }

  // ----- Restore writes (ADR-0018 section 5): fresh generations only, never an overwrite

  async putObservationsItem(item: RestoreItem): Promise<'written' | 'exists'> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.t.observations,
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk)',
          ReturnValues: 'NONE',
        }),
      );
      return 'written';
    } catch (err) {
      if (isConditionFailure(err)) return 'exists';
      throw err;
    }
  }

  async getObservationsItem(key: { pk: string; sk: string }) {
    return (await this.get(this.t.observations, key)) as RestoreItem | undefined;
  }

  async putReview(item: RestoreItem): Promise<'written' | 'exists'> {
    try {
      // A transaction of one, as the worker writes reviews: the role allows no other review put.
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.t.control,
                Item: item,
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
          ],
        }),
      );
      return 'written';
    } catch (err) {
      if (isCancel(err)) {
        const reasons = (err as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
        if (reasons?.[0]?.Code === 'ConditionalCheckFailed') return 'exists';
      }
      throw err;
    }
  }

  async getControlItem(key: { pk: string; sk: string }) {
    return (await this.get(this.t.control, key)) as RestoreItem | undefined;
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

  async putHolder(
    key: { pk: string; sk: string },
    h: HolderRecord,
    read: HolderRecord | undefined,
  ) {
    // Compare-and-swap on everything the merge read: absent, or the same holder and spellings.
    const condition = read
      ? {
          ConditionExpression: `assetId = :a AND raws = :r AND ${read.rawOverflow ? 'rawOverflow = :t' : 'attribute_not_exists(rawOverflow)'}`,
          ExpressionAttributeValues: {
            ':a': read.assetId,
            ':r': read.raws,
            ...(read.rawOverflow ? { ':t': true } : {}),
          },
        }
      : { ConditionExpression: 'attribute_not_exists(pk)' };
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.t.target,
          Item: measured({
            ...key,
            assetId: h.assetId,
            ...(h.version !== undefined ? { version: h.version } : {}),
            raws: h.raws,
            ...(h.rawOverflow ? { rawOverflow: true } : {}),
          }),
          ...condition,
          ReturnValues: 'NONE',
        }),
      );
      return 'ok' as const;
    } catch (err) {
      if (isConditionFailure(err)) return 'conflict' as const;
      throw err;
    }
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
        Limit: LEDGER_PAGE,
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
    const items = VIEW_PARTS.map((part) => viewItem(assetId, view, part, 1));
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: items.map((item) => ({
          Put: { TableName: this.t.target, Item: measured(item) },
        })),
      }),
    );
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
    // As stored: the run checks each asset id before it uses one (run.ts, `listedAssetId`).
    return {
      entries: (r.Items ?? []).map((i) => ({
        pk: String(i.pk),
        sk: String(i.sk),
        ...(i.assetId !== undefined ? { assetId: i.assetId } : {}),
      })),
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
      mergeGen: Number(item.mergeGen ?? 0),
      ...(typeof item.rebuiltBy === 'string' ? { rebuiltBy: item.rebuiltBy } : {}),
    };
  }

  // ----- The live inventory table (belief history)

  private liveTable(): string {
    if (!this.t.live) throw new Error('this run has no live inventory table to read history from');
    return this.t.live;
  }

  async queryLiveChanges(assetId: string, cursor?: Cursor) {
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.liveTable(),
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': `CHANGE#${assetId}` },
        ConsistentRead: true,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    return {
      items: (r.Items ?? []) as ChangeItem[],
      ...(r.LastEvaluatedKey ? { cursor: r.LastEvaluatedKey } : {}),
    };
  }

  /** Projected to a current record's own attributes: the role may read nothing else there. */
  async getLiveCurrent(assetId: string) {
    const names = Object.fromEntries(CURRENT_ATTRIBUTES.map((a, i) => [`#a${i}`, a]));
    const r = await this.doc.send(
      new GetCommand({
        TableName: this.liveTable(),
        Key: processingKeys.current(assetId),
        ConsistentRead: true,
        ProjectionExpression: Object.keys(names).join(', '),
        ExpressionAttributeNames: names,
      }),
    );
    return r.Item as Record<string, unknown> | undefined;
  }

  async putChange(item: ChangeItem) {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.t.target,
          Item: measured(item),
          ConditionExpression: 'attribute_not_exists(pk)',
          ReturnValues: 'NONE',
        }),
      );
      return 'written' as const;
    } catch (err) {
      if (isConditionFailure(err)) return 'exists' as const;
      throw err;
    }
  }

  async getChange(key: { pk: string; sk: string }) {
    return (await this.get(this.t.target, key)) as ChangeItem | undefined;
  }

  async setMergeGen(assetId: string, mergeGen: number) {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.t.target,
        Key: processingKeys.head(assetId),
        UpdateExpression: 'SET mergeGen = :g',
        ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(rebuiltBy)',
        ExpressionAttributeValues: { ':g': mergeGen },
        ReturnValues: 'NONE',
      }),
    );
  }

  async publish(p: RebuildPublish): Promise<'ok' | 'conflict' | 'contended'> {
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.t.target,
                Key: processingKeys.head(p.assetId),
                UpdateExpression: p.blocked
                  ? 'SET mergeGen = :m1, mergedState = :st, mergeBlocked = :st, rebuiltBy = :run'
                  : 'SET mergeGen = :m1, mergedState = :st, rebuiltBy = :run REMOVE mergeBlocked',
                ConditionExpression:
                  'attribute_exists(pk) AND attribute_not_exists(rebuiltBy) AND mergeGen = :m',
                ExpressionAttributeValues: {
                  ':m': p.mergeGen - 1,
                  ':m1': p.mergeGen,
                  ':st': p.state,
                  ':run': p.runId,
                },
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
            ...p.index.map((item) => ({ Put: { TableName: this.t.target, Item: item } })),
            // The run's history entry, only where its key is absent: history is never rewritten.
            ...p.changes.map((item) => ({
              Put: {
                TableName: this.t.target,
                Item: measured(item),
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            })),
          ],
        }),
      );
      return 'ok';
    } catch (err) {
      if (isCancel(err)) {
        // Only a failed condition is a refusal; a transaction conflict is another shard's
        // publish checking the same pointers at the same moment.
        const reasons = (err as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
        const codes = (reasons ?? []).map((r) => r.Code);
        if (
          codes.length &&
          codes.includes('TransactionConflict') &&
          !codes.includes('ConditionalCheckFailed')
        )
          return 'contended';
        return 'conflict';
      }
      throw err;
    }
  }
}
