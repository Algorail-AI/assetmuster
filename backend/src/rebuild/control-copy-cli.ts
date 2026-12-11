/**
 * Copy the control table into a restore's fresh control generation (ADR-0018 section 3). Run by
 * scripts/restore.sh with the operator's own credentials, after the observations-stage deploy
 * created the fresh table and before the restore run starts:
 *
 *   pnpm --filter @muster/backend exec tsx src/rebuild/control-copy-cli.ts \
 *     <region> <deployment-config.json> <source-table> <evidence-bucket> <bucket-owner> <run-id>
 *
 * The source is a point-in-time recovery of the control table, or the live table when it survived
 * (its writes frozen). The destination is never typed: it is the fresh control generation the
 * deployment configuration names for a restore's observations stage, which must be neither the
 * live nor a retained generation. The evidence bucket is read only as owned by <bucket-owner>, the
 * deployment's account.
 * Prints the copy's report as JSON. Exit codes: 0 copied, 1 refused, 2 usage or AWS failure.
 */
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  ScanCommand,
} from '@aws-sdk/client-dynamodb';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { readBoundedObject } from '../store/bounded-object.js';
import { evidenceBucket, type EvidenceBucket } from '../store/evidence-bucket.js';
import { copyControl, CopyRefused, type AttrMap, type ControlCopyPorts } from './control-copy.js';

const TABLE = /^[A-Za-z0-9_.-]{3,255}$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ACCOUNT = /^[0-9]{12}$/;

export function dynamoPorts(
  ddb: DynamoDBClient,
  s3: S3Client,
  source: string,
  fresh: string,
  bucket: EvidenceBucket,
): ControlCopyPorts {
  const scan = async (table: string, cursor?: AttrMap) => {
    const r = await ddb.send(
      new ScanCommand({
        TableName: table,
        ConsistentRead: true,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    return { items: r.Items ?? [], ...(r.LastEvaluatedKey ? { cursor: r.LastEvaluatedKey } : {}) };
  };
  return {
    scanSource: (cursor) => scan(source, cursor),
    scanFresh: (cursor) => scan(fresh, cursor),
    async putFresh(item) {
      try {
        await ddb.send(
          new PutItemCommand({
            TableName: fresh,
            Item: item,
            ConditionExpression: 'attribute_not_exists(pk)',
          }),
        );
        return 'written';
      } catch (err) {
        if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return 'exists';
        throw err;
      }
    },
    async getFresh(key) {
      const r = await ddb.send(
        new GetItemCommand({
          TableName: fresh,
          Key: { pk: { S: key.pk }, sk: { S: key.sk } },
          ConsistentRead: true,
        }),
      );
      return r.Item;
    },
    async decisionArchived(key) {
      // A refused read throws. Any decision archive that exists counts, readable or not: the
      // review is kept, and the restore's evidence pass judges the decision itself.
      return (await readBoundedObject(s3, bucket, key)).kind !== 'missing';
    },
    now: () => new Date(),
  };
}

/**
 * The fresh control table a deployment configuration names for a restore's observations stage:
 * `<prefix>-<env>-control-g<N>`, with N neither the live nor a retained control generation. The
 * deployment's own validation refuses the same; this repeats it so the copy cannot be pointed
 * anywhere else. Throws with the reason.
 */
export function freshControlTable(configText: string): string {
  const c = JSON.parse(configText) as {
    namePrefix?: unknown;
    environment?: unknown;
    control?: { tableGeneration?: unknown; retainedGenerations?: unknown };
    rebuild?: {
      enabled?: unknown;
      mode?: unknown;
      restore?: { stage?: unknown; controlGeneration?: unknown };
    };
  };
  if (typeof c.namePrefix !== 'string' || typeof c.environment !== 'string')
    throw new Error('the configuration names no namePrefix or environment');
  const r = c.rebuild;
  if (r?.enabled !== true || r.mode !== 'restore' || r.restore?.stage !== 'observations')
    throw new Error("the configuration is not a restore's observations stage");
  const generation = r.restore.controlGeneration;
  if (!Number.isInteger(generation) || (generation as number) < 2)
    throw new Error('rebuild.restore.controlGeneration must be a generation after 1');
  const live = c.control?.tableGeneration ?? 1;
  const retained = c.control?.retainedGenerations ?? [];
  if (
    !Number.isInteger(live) ||
    !Array.isArray(retained) ||
    !retained.every((g) => Number.isInteger(g))
  )
    throw new Error('control.tableGeneration and control.retainedGenerations must be integers');
  if (generation === live || retained.includes(generation))
    throw new Error(`control generation ${String(generation)} is live or retained, not fresh`);
  return `${c.namePrefix}-${c.environment}-control-g${String(generation)}`;
}

export async function main(
  args: string[],
  ports: (source: string, fresh: string, bucket: EvidenceBucket) => ControlCopyPorts,
  print: (line: string) => void,
  readFile: (path: string) => string,
): Promise<number> {
  const [, configPath, source, bucket, owner, runId] = args;
  if (
    args.length !== 6 ||
    !configPath ||
    !TABLE.test(source ?? '') ||
    !BUCKET.test(bucket ?? '') ||
    !ACCOUNT.test(owner ?? '') ||
    !RUN_ID.test(runId ?? '')
  ) {
    print(
      'usage: control-copy-cli.ts <region> <deployment-config.json> <source-table> <bucket> <bucket-owner> <run-id>',
    );
    return 2;
  }
  let fresh: string;
  try {
    fresh = freshControlTable(readFile(configPath));
  } catch (err) {
    print(`control copy: ${(err as Error).message}`);
    return 2;
  }
  if (source === fresh) {
    print('control copy: the source is the fresh control table');
    return 2;
  }
  try {
    const report = await copyControl(
      ports(source!, fresh, evidenceBucket(bucket!, owner!)),
      runId!,
    );
    print(JSON.stringify(report, null, 2));
    return 0;
  } catch (err) {
    if (err instanceof CopyRefused) {
      print(`control copy refused: ${err.message}`);
      return 1;
    }
    print(`control copy failed: ${(err as Error).message}`);
    return 2;
  }
}

/* v8 ignore start: process wiring, exercised by the restore smoke test */
if (basename(process.argv[1] ?? '') === 'control-copy-cli.ts') {
  const args = process.argv.slice(2);
  const ddb = new DynamoDBClient({ region: args[0] });
  const s3 = new S3Client({ region: args[0] });
  void main(
    args,
    (src, fresh, bucket) => dynamoPorts(ddb, s3, src, fresh, bucket),
    console.log,
    (path) => readFileSync(path, 'utf8'),
  ).then((code) => process.exit(code));
}
/* v8 ignore stop */
