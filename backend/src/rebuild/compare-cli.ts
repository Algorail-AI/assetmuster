/**
 * Compare a rebuilt inventory table with the original, and prove it against the run that made it.
 * scripts/rebuild.sh runs it before it calls a repair finished; an operator can run it again. It
 * uses the operator's own credentials, and reads only.
 *
 *   pnpm --filter @muster/backend exec tsx src/rebuild/compare-cli.ts <region> <original> <rebuilt> \\
 *     --control <control table> --run-id <run> --claim <receipt file> [--restore] [--work <folder>]
 *   … compare-cli.ts <region> --rebuilt-only <rebuilt> --control … --run-id … --claim … [--restore]
 *
 * The receipt is the file rebuild.sh saved before the run began, with the run's token and the
 * target's table id. The run's record, the owner item and the rebuilt table must all agree with it
 * (proof.ts), and the two tables' content must be equal (compare.ts). `--restore` after an evidence
 * restore, which does not carry the change log over: the original's history is counted, not
 * compared. `--rebuilt-only` leaves the original out: it proves the rebuilt table alone, for a
 * restore whose original is lost.
 *
 * Tables can be larger than memory, so what is read goes through encrypted temporary files (spool.ts)
 * in the `--work` folder, or the system's own: they need about the two tables' size there.
 *
 * Prints a JSON summary, or one line saying what could not be done: never an error's own text, which
 * can hold an inventory value. Exit codes: 0 equal and proven, 1 not, 2 usage or read failure.
 */
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { DescribeTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { S3Client } from '@aws-sdk/client-s3';
import { ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { CompiledSchema } from '@muster/shared';
import { documentClient } from '../store/dynamo.js';
import { parseClaim, type Claim } from './claim.js';
import { addComparison, compareInventories, type Comparison, type Item } from './compare.js';
import { receiptProblems, runProblems, TableProof } from './proof.js';
import type { RunState } from './run.js';
import { Spool } from './spool.js';
import { DynamoRebuildStore } from './store.js';

const TABLE = /^[A-Za-z0-9_.-]{3,255}$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const USAGE =
  'usage: compare-cli.ts <region> <original-table> <rebuilt-table> --control <table> --run-id <run> --claim <file> [--restore] [--work <folder>]\n' +
  '       compare-cli.ts <region> --rebuilt-only <rebuilt-table> --control <table> --run-id <run> --claim <file> [--restore] [--work <folder>]';

export interface ComparePorts {
  /** The whole table, a page at a time. */
  scan(table: string): AsyncIterable<Item[]>;
  /** DynamoDB's own id of the table that has this name now. */
  tableId(table: string): Promise<string | undefined>;
  run(control: string, runId: string): Promise<unknown>;
  schema(control: string, revision: string): Promise<CompiledSchema | undefined>;
  readFile(path: string): Promise<string>;
}

export async function* scanPages(
  doc: DynamoDBDocumentClient,
  table: string,
): AsyncGenerator<Item[]> {
  let cursor: Record<string, unknown> | undefined;
  do {
    const r = await doc.send(
      new ScanCommand({
        TableName: table,
        ConsistentRead: true,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    yield (r.Items ?? []) as Item[];
    cursor = r.LastEvaluatedKey;
  } while (cursor);
}

/** A whole table in memory: for the small ones of a smoke test (restore-compare-cli.ts). */
export async function scanAll(doc: DynamoDBDocumentClient, table: string): Promise<Item[]> {
  const items: Item[] = [];
  for await (const page of scanPages(doc, table)) for (const item of page) items.push(item);
  return items;
}

/**
 * What an error is, without what it says: its kind, and a system error's code. The database client
 * puts a value it cannot read into its message, and a canonical-form error a map's key.
 */
export function errorKind(err: unknown): string {
  const { name, code } = err as { name?: unknown; code?: unknown };
  const kind = typeof name === 'string' && /^[A-Za-z]{1,60}$/.test(name) ? name : 'Error';
  return typeof code === 'string' && /^E[A-Z]{2,20}$/.test(code) ? `${kind} ${code}` : kind;
}

interface Asked {
  region: string;
  work: string;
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
        work: { type: 'string' },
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
    ...{ region, rebuilt, control, runId, claimFile, restore: restore === true },
    work: parsed.values.work ?? tmpdir(),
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
  const { region, original, rebuilt, control, runId, restore } = asked;
  let receipt: unknown;
  try {
    receipt = JSON.parse(await ports.readFile(asked.claimFile));
  } catch {
    receipt = undefined;
  }
  const claim: Claim | undefined = parseClaim(receipt);
  if (!claim) {
    print(`compare: cannot read a run's token and table id in ${asked.claimFile}`);
    return 2;
  }
  // What this answer is about, so that a saved one cannot pass for another run's.
  const about = {
    runId,
    mode: restore ? 'restore' : 'repair',
    region,
    control,
    ...(original !== undefined ? { original } : {}),
    rebuilt,
    targetTableId: claim.targetTableId,
  };
  const refuse = (problems: string[]) => {
    const answer = { run: about, equal: false, problems, problemCount: problems.length };
    print(JSON.stringify(answer, null, 2));
    return 1;
  };
  const want = { runId, region, claim, table: rebuilt, restore, controlTable: control };
  let doing = "read the run's record";
  let spool: Spool | undefined;
  try {
    const [record, tableId] = await Promise.all([
      ports.run(control, runId),
      ports.tableId(rebuilt),
    ]);
    const expected = { ...want, tableId: tableId ?? '' };
    const wrong = [...receiptProblems(receipt, expected), ...runProblems(record, expected)];
    if (wrong.length > 0) return refuse(wrong);
    const run = record as RunState;
    doing = "read the run's schema";
    const schema = await ports.schema(control, run.schemaRevision!);
    if (!schema) return refuse([`the run's schema revision ${run.schemaRevision} is missing`]);

    doing = 'read the tables into temporary files';
    const files = (spool = new Spool(asked.work, runId));
    const heads = new Set<string>();
    // The highest generation of each asset's copied history, which is compared apart from it.
    const historyTop = new Map<string, number>();
    let scanned = 0;
    const read = async (table: string, side: 'old' | 'new') => {
      for await (const page of ports.scan(table))
        for (const item of page) {
          files.add(side, item);
          if (side === 'old') continue;
          scanned++;
          if (item.pk.startsWith('ASSET#') && item.sk === 'HEAD') heads.add(item.pk);
          if (item.pk.startsWith('CHANGE#') && item.runId !== runId) {
            const id = item.pk.slice('CHANGE#'.length);
            historyTop.set(id, Math.max(historyTop.get(id) ?? 0, Number(item.mergeGen) || 0));
          }
        }
    };
    await Promise.all([
      ...(original === undefined ? [] : [read(original, 'old')]),
      read(rebuilt, 'new'),
    ]);

    doing = 'compare the tables';
    const proof = new TableProof(run, schema, heads);
    let compared: Comparison | undefined;
    for (const { old, new: items } of files.parts()) {
      proof.add(items);
      if (original === undefined) continue;
      const part = compareInventories(old, items, { restore, historyTop });
      compared = compared ? addComparison(compared, part) : part;
    }
    const proven = proof.finish();
    const result = compared ?? { equal: true, items: { new: scanned } };
    // Read again: the table scanned must still be the one the run filled.
    doing = "read the rebuilt table's id";
    if ((await ports.tableId(rebuilt)) !== claim.targetTableId)
      return refuse([`${rebuilt} was deleted and made again during the comparison`]);
    const equal = result.equal && proven.count === 0;
    print(
      JSON.stringify(
        {
          run: about,
          ...result,
          equal,
          problems: proven.problems,
          problemCount: proven.count,
          indexEntries: proven.indexEntries,
        },
        null,
        2,
      ),
    );
    return equal ? 0 : 1;
  } catch (err) {
    print(`compare: cannot ${doing}: ${errorKind(err)}`);
    return 2;
  } finally {
    spool?.close();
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
      scan: (t) => scanPages(doc, t),
      tableId: async (t) =>
        (await client.send(new DescribeTableCommand({ TableName: t }))).Table?.TableId,
      run: (control, runId) => reads(control).getRun(runId),
      schema: async (control, revision) =>
        (await reads(control).getSchemaRevision(revision))?.compiled,
      readFile: (path) => readFile(path, 'utf8'),
    },
    console.log,
  ).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.log(`compare: failed: ${errorKind(err)}`);
      process.exit(2);
    },
  );
}
/* v8 ignore stop */
