/**
 * Compare two inventory tables, for the smoke test and for an operator verifying a rebuild before
 * switching to it. Runs with the operator's own credentials; reads only.
 *
 *   pnpm --filter @muster/backend exec tsx src/rebuild/compare-cli.ts <region> <original> <rebuilt> [--restore]
 *
 * `--restore` after an evidence restore, which does not carry the change log over: the
 * original's history is counted, not compared (compare.ts).
 *
 * Prints a JSON summary. Exit codes: 0 equal, 1 different, 2 usage or read failure.
 */
import { basename } from 'node:path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { documentClient } from '../store/dynamo.js';
import { compareInventories, type Item } from './compare.js';

const TABLE = /^[A-Za-z0-9_.-]{3,255}$/;

export async function scanAll(doc: DynamoDBDocumentClient, table: string): Promise<Item[]> {
  const items: Item[] = [];
  let cursor: Record<string, unknown> | undefined;
  do {
    const r = await doc.send(
      new ScanCommand({
        TableName: table,
        ConsistentRead: true,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    items.push(...((r.Items ?? []) as Item[]));
    cursor = r.LastEvaluatedKey;
  } while (cursor);
  return items;
}

export async function main(
  args: string[],
  scan: (table: string) => Promise<Item[]>,
  print: (line: string) => void,
): Promise<number> {
  const restore = args[3] === '--restore';
  const [, original, rebuilt] = args;
  if (
    args.length !== (restore ? 4 : 3) ||
    !TABLE.test(original ?? '') ||
    !TABLE.test(rebuilt ?? '')
  ) {
    print('usage: compare-cli.ts <region> <original-table> <rebuilt-table> [--restore]');
    return 2;
  }
  let a: Item[];
  let b: Item[];
  try {
    [a, b] = await Promise.all([scan(original!), scan(rebuilt!)]);
  } catch (err) {
    print(`compare: cannot read the tables: ${(err as Error).message}`);
    return 2;
  }
  const result = compareInventories(a, b, { restore });
  print(JSON.stringify(result, null, 2));
  return result.equal ? 0 : 1;
}

/* v8 ignore start: process wiring, exercised by the smoke test */
if (basename(process.argv[1] ?? '') === 'compare-cli.ts') {
  const args = process.argv.slice(2);
  const doc = documentClient(new DynamoDBClient({ region: args[0] }));
  void main(args, (t) => scanAll(doc, t), console.log).then((code) => process.exit(code));
}
/* v8 ignore stop */
