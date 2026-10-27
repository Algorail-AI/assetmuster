/**
 * The re-merge pass's own storage (ADR-0017 section 7): the sparse `byHead` index of the
 * inventory table, and its checkpoint, `SWEEP#process-remerge` / `CHECKPOINT` in the control
 * table. Everything else it reads and writes goes through the processing store.
 */
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import {
  parseCheckpoint,
  type HeadCursor,
  type HeadEntry,
  type RemergeCheckpoint,
  type RemergeStore,
} from './remerge.js';

export const HEAD_INDEX = 'byHead';
export const REMERGE_CHECKPOINT_KEY = { pk: 'SWEEP#process-remerge', sk: 'CHECKPOINT' };

const targetOf = (state: unknown): string | undefined => {
  const t = (state as { targetKey?: unknown } | undefined)?.targetKey;
  return typeof t === 'string' ? t : undefined;
};

export class DynamoRemergeStore implements RemergeStore {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly t: { inventory: string; control: string },
  ) {}

  async listHeads(shard: string, limit: number, cursor?: HeadCursor) {
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.t.inventory,
        IndexName: HEAD_INDEX,
        KeyConditionExpression: 'headShard = :s',
        ExpressionAttributeValues: { ':s': shard },
        Limit: limit,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    const entries: HeadEntry[] = [];
    for (const item of r.Items ?? []) {
      // Only heads carry `headShard`; anything else in the index is not an asset to merge.
      if (typeof item.assetId !== 'string' || item.sk !== 'HEAD') continue;
      const mergedTarget = targetOf(item.mergedState);
      const blockedTarget = targetOf(item.mergeBlocked);
      entries.push({
        assetId: item.assetId,
        ...(mergedTarget !== undefined ? { mergedTarget } : {}),
        ...(blockedTarget !== undefined ? { blockedTarget } : {}),
      });
    }
    const next = r.LastEvaluatedKey as HeadCursor | undefined;
    return { entries, ...(next ? { next } : {}) };
  }

  resumeAfter(shard: string, entry: HeadEntry): HeadCursor {
    return { pk: `ASSET#${entry.assetId}`, sk: 'HEAD', headShard: shard, assetId: entry.assetId };
  }

  async getCheckpoint(): Promise<RemergeCheckpoint | 'malformed' | undefined> {
    const r = await this.doc.send(
      new GetCommand({
        TableName: this.t.control,
        Key: REMERGE_CHECKPOINT_KEY,
        ConsistentRead: true,
      }),
    );
    if (!r.Item) return undefined;
    return parseCheckpoint((r.Item as { checkpoint?: unknown }).checkpoint) ?? 'malformed';
  }

  async putCheckpoint(checkpoint: RemergeCheckpoint): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.t.control,
        Item: { ...REMERGE_CHECKPOINT_KEY, checkpoint },
        ReturnValues: 'NONE',
      }),
    );
  }
}
