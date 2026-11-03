/**
 * The sparse `byProjectPending` index of the inventory table (ADR-0017 section 12): an asset head
 * carries `projectPendingShard` (`Q00` to `Q15`) and `projectPendingAt` from its first decision
 * after a merge until the merge that covers it. Keys only, so a decision on an asset already
 * waiting writes nothing to it.
 *
 * An entry's `receivedAt`, the field the shard walk compares with its cutoff, is the head's
 * `projectPendingAt`: when the asset became out of date.
 */
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { ItemKey, PendingEntry, PendingPage } from '../store/types.js';
import type { ShardIndex } from '../sweep.js';

export const PROJECT_PENDING_INDEX = 'byProjectPending';

export interface ProjectPendingIndex extends ShardIndex {
  /** `projectPendingAt` of the oldest entry in a shard, whatever its age. */
  oldestPending(shard: string): Promise<string | undefined>;
}

export class DynamoProjectPendingIndex implements ProjectPendingIndex {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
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
        IndexName: PROJECT_PENDING_INDEX,
        KeyConditionExpression: '#shard = :shard AND #at < :cutoff',
        ExpressionAttributeNames: { '#shard': 'projectPendingShard', '#at': 'projectPendingAt' },
        ExpressionAttributeValues: { ':shard': shard, ':cutoff': cutoff },
        Limit: limit,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }),
    );
    const entries: PendingEntry[] = (r.Items ?? []).map((i) => ({
      key: { pk: String(i.pk), sk: String(i.sk) },
      receivedAt: String(i.projectPendingAt),
    }));
    return { entries, ...(r.LastEvaluatedKey ? { next: r.LastEvaluatedKey } : {}) };
  }

  /** A GSI start key is the index keys plus the table keys of the last item read. */
  resumeAfter(shard: string, entry: { key: ItemKey; receivedAt: string }) {
    return {
      projectPendingShard: shard,
      projectPendingAt: entry.receivedAt,
      pk: entry.key.pk,
      sk: entry.key.sk,
    };
  }

  async oldestPending(shard: string): Promise<string | undefined> {
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: PROJECT_PENDING_INDEX,
        KeyConditionExpression: '#shard = :shard',
        ExpressionAttributeNames: { '#shard': 'projectPendingShard' },
        ExpressionAttributeValues: { ':shard': shard },
        ScanIndexForward: true,
        Limit: 1,
      }),
    );
    const first = r.Items?.[0];
    return first ? String(first.projectPendingAt) : undefined;
  }
}
