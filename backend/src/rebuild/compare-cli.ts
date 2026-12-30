/**
 * Compare a rebuilt inventory table with the original, and prove it against the run that made it.
 * scripts/rebuild.sh runs it before it calls a repair finished; an operator can run it again. It
 * uses the operator's own credentials, and reads only.
 *
 *   pnpm --filter @muster/backend exec tsx src/rebuild/compare-cli.ts <region> <original> <rebuilt> \\
 *     --control <control table> --run-id <run> --claim <receipt file> [--restore]
 *   … compare-cli.ts <region> --rebuilt-only <rebuilt> --control … --run-id … --claim … [--restore]
 *
 * The receipt is the file rebuild.sh saved before the run began, with the run's token and the
 * target's table id. The run's record, the owner item and the rebuilt table must all agree with it
 * (proof.ts), and the two tables' content must be equal (compare.ts). `--restore` after an evidence
 * restore, which does not carry the change log over: the original's history is counted, not
 * compared. `--rebuilt-only` leaves the original out: it proves the rebuilt table alone, for a
 * restore whose original is lost.
 *
 * Prints a JSON summary. Exit codes: 0 equal and proven, 1 not, 2 usage or read failure.
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { DescribeTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { S3Client } from '@aws-sdk/client-s3';
import { ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { CompiledSchema } from '@muster/shared';
import { documentClient } from '../store/dynamo.js';
import { parseClaim, type Claim } from './claim.js';
import { compareInventories, type Item } from './compare.js';
import { runProblems, tableProblems } from './proof.js';
import type { RunState } from './run.js';
import { DynamoRebuildStore } from './store.js';

const TABLE = /^[A-Za-z0-9_.-]{3,255}$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const USAGE =
  'usage: compare-cli.ts <region> <original-table> <rebuilt-table> --control <table> --run-id <run> --claim <file> [--restore]\n' +
  '       compare-cli.ts <region> --rebuilt-only <rebuilt-table> --control <table> --run-id <run> --claim <file> [--restore]';

export interface ComparePorts {
  scan(table: string): Promise<Item[]>;
  /** DynamoDB's own id of the table that has this name now. */
  tableId(table: string): Promise<string | undefined>;
  run(control: string, runId: string): Promise<unknown>;
  schema(control: string, revision: string): Promise<CompiledSchema | undefined>;
  readFile(path: string): Promise<string>;
}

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

interface Asked {
  /** Absent with --rebuilt-only. */
  original?: string;
  rebuilt: string;
  control: string;
  runId: string;
  claimFile: string;
  restore: boolean;
}

function parse(args: string[]): Asked | undefined {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        control: { type: 'string' },
        'run-id': { type: 'string' },
        claim: { type: 'string' },
        restore: { type: 'boolean' },
        'rebuilt-only': { type: 'boolean' },
      },
    });
  } catch {
    return undefined;
  }
  const [region, ...tables] = parsed.positionals;
  const rebuilt = tables.at(-1);
  const original = tables.length > 1 ? tables[0] : undefined;
  const { control = '', 'run-id': runId = '', claim: claimFile = '', restore } = parsed.values;
  if (!region || !rebuilt || tables.length !== (parsed.values['rebuilt-only'] ? 1 : 2))
    return undefined;
  if (!claimFile || !RUN_ID.test(runId) || original === rebuilt) return undefined;
  if (![...tables, control].every((t) => TABLE.test(t))) return undefined;
  return {
    ...(original !== undefined ? { original } : {}),
    ...{ rebuilt, control, runId, claimFile, restore: restore === true },
  };
}

export async function main(
  args: string[],
  ports: ComparePorts,
  print: (line: string) => void,
): Promise<number> {
  const asked = parse(args);
  if (!asked) {
    print(USAGE);
    return 2;
  }
  const { original, rebuilt, control, runId, restore } = asked;
  let claim: Claim | undefined;
  try {
    claim = parseClaim(JSON.parse(await ports.readFile(asked.claimFile)));
  } catch {
    claim = undefined;
  }
  if (!claim) {
    print(`compare: cannot read a run's token and table id in ${asked.claimFile}`);
    return 2;
  }
  const want = { runId, claim, table: rebuilt, restore, controlTable: control };
  const refuse = (problems: string[]) => {
    print(JSON.stringify({ equal: false, problems, problemCount: problems.length }, null, 2));
    return 1;
  };
  try {
    const [record, tableId] = await Promise.all([
      ports.run(control, runId),
      ports.tableId(rebuilt),
    ]);
    const wrong = runProblems(record, { ...want, tableId: tableId ?? '' });
    if (wrong.length > 0) return refuse(wrong);
    const run = record as RunState;
    const schema = await ports.schema(control, run.schemaRevision!);
    if (!schema) return refuse([`the run's schema revision ${run.schemaRevision} is missing`]);
    const [a, b] = await Promise.all([
      original === undefined ? undefined : ports.scan(original),
      ports.scan(rebuilt),
    ]);
    const proof = tableProblems(b, run, schema);
    const result = a
      ? compareInventories(a, b, { restore })
      : { equal: true, items: { new: b.length } };
    // Read again: the table scanned must still be the one the run filled.
    if ((await ports.tableId(rebuilt)) !== claim.targetTableId)
      return refuse([`${rebuilt} was deleted and made again during the comparison`]);
    const equal = result.equal && proof.count === 0;
    print(
      JSON.stringify(
        {
          ...result,
          equal,
          problems: proof.problems,
          problemCount: proof.count,
          indexEntries: proof.indexEntries,
        },
        null,
        2,
      ),
    );
    return equal ? 0 : 1;
  } catch (err) {
    print(`compare: cannot read the tables: ${(err as Error).message}`);
    return 2;
  }
}

/* v8 ignore start: process wiring, exercised by the smoke test */
if (basename(process.argv[1] ?? '') === 'compare-cli.ts') {
  const args = process.argv.slice(2);
  const client = new DynamoDBClient({ region: args[0] });
  const doc = documentClient(client);
  // The runner's own reads of its record and of a frozen schema; nothing is read from S3.
  const reads = (control: string) =>
    new DynamoRebuildStore(doc, undefined as unknown as S3Client, {
      observations: 'none',
      control,
      evidenceBucket: undefined as never,
      target: 'none',
    });
  void main(
    args,
    {
      scan: (t) => scanAll(doc, t),
      tableId: async (t) =>
        (await client.send(new DescribeTableCommand({ TableName: t }))).Table?.TableId,
      run: (control, runId) => reads(control).getRun(runId),
      schema: async (control, revision) =>
        (await reads(control).getSchemaRevision(revision))?.compiled,
      readFile: (path) => readFile(path, 'utf8'),
    },
    console.log,
  ).then((code) => process.exit(code));
}
/* v8 ignore stop */
