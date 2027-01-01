/**
 * Compare a restore's fresh observations table with the live one, for `make smoke-restore`. Runs
 * with the operator's own credentials; reads only.
 *
 *   pnpm --filter @muster/backend exec tsx src/rebuild/restore-compare-cli.ts \
 *     <region> <live-table> <restored-table> <cutoff>
 *
 * The cutoff is the restore run's (its checkpoint's `cutoff`). Prints a JSON summary. Exit codes:
 * 0 equal, 1 different, 2 usage or read failure.
 */
import { basename } from 'node:path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { documentClient } from '../store/dynamo.js';
import type { Item } from './compare.js';
import { errorKind, scanAll } from './compare-cli.js';
import { compareObservations } from './restore-compare.js';

const TABLE = /^[A-Za-z0-9_.-]{3,255}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

export async function main(
  args: string[],
  scan: (table: string) => Promise<Item[]>,
  print: (line: string) => void,
  now: () => Date = () => new Date(),
): Promise<number> {
  const [, live, restored, cutoff] = args;
  if (
    args.length !== 4 ||
    !TABLE.test(live ?? '') ||
    !TABLE.test(restored ?? '') ||
    !TIME.test(cutoff ?? '') ||
    live === restored
  ) {
    print('usage: restore-compare-cli.ts <region> <live-table> <restored-table> <cutoff>');
    return 2;
  }
  let a: Item[];
  let b: Item[];
  try {
    [a, b] = await Promise.all([scan(live!), scan(restored!)]);
  } catch (err) {
    print(`restore-compare: cannot read the tables: ${errorKind(err)}`);
    return 2;
  }
  const result = compareObservations(a, b, cutoff!, now().toISOString());
  print(JSON.stringify(result, null, 2));
  return result.equal ? 0 : 1;
}

/* v8 ignore start: process wiring, exercised by the smoke test */
if (basename(process.argv[1] ?? '') === 'restore-compare-cli.ts') {
  const args = process.argv.slice(2);
  const doc = documentClient(new DynamoDBClient({ region: args[0] }));
  void main(args, (t) => scanAll(doc, t), console.log).then((code) => process.exit(code));
}
/* v8 ignore stop */
