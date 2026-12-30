/**
 * Prove what a finished run left in its target table, from that table and the run's record alone
 * (ADR-0017 section 13, acceptance). The comparison with the original (compare.ts) cannot say
 * whether an asset's search entries are right when the original was merged under older rules, and
 * it does not know which run wrote a table. So, whatever the original holds:
 *
 * - the run is finished, and the table and its owner item are the run's own (claim.ts);
 * - every head was published by this run, under the rules the run froze when it began, with the
 *   run's own whole history entry at the head's generation;
 * - there are as many assets and ledger entries as the run counted while it made them, every asset
 *   is listed once under its type, and no item belongs to an asset that is not there, or is of a
 *   kind the rebuild does not make;
 * - the field-index entries are exactly those the production builder (field-index.ts) derives from
 *   every rebuilt record under those rules: none missing, none extra, none left without a record.
 *
 * What it cannot see without the original or the evidence: a source view or an identifier claim
 * that is missing or holds the wrong content. A repair is compared with the original for those.
 *
 * Problems name items by reference (itemName), never by a key, which holds inventory values.
 * It describes the table as it was read. Only a runner that can no longer write makes that last:
 * scripts/rebuild.sh stops the runner and waits before it asks.
 */
import type { CompiledSchema } from '@muster/shared';
import { indexItems } from '../field-index.js';
import { targetKeyOf } from '../processing/merge.js';
import { OWNER_KEY, parseClaim, RUN_VERSION, sameClaim, type Claim, type Owner } from './claim.js';
import { processingKeys } from '../processing/keys.js';
import { assetName, itemName, wholeEntry, type Item } from './compare.js';
import type { RunState } from './run.js';

export interface ExpectedRun {
  runId: string;
  claim: Claim;
  /** The rebuilt table's name, and its id as DynamoDB gives it now. */
  table: string;
  tableId: string;
  restore: boolean;
  /** A restore's control table: the one its record was read from. */
  controlTable: string;
}

/** Why the run's record is not that of the finished run asked about; empty when it is. */
export function runProblems(raw: unknown, want: ExpectedRun): string[] {
  const run = raw as Partial<RunState> | undefined;
  if (typeof run !== 'object' || run === null)
    return [`run ${want.runId} is not in the control table`];
  const out: string[] = [];
  const check = (good: boolean, problem: string) => void (good || out.push(problem));
  check(run.version === RUN_VERSION, 'it was started by another version of the rebuild');
  check(run.runId === want.runId, 'its record names another run');
  const claim = parseClaim(run);
  check(
    !!claim && sameClaim(claim, want.claim),
    'it was started by another caller, or fills another table',
  );
  check(run.claimed === true, 'it never claimed its target table');
  check(run.stopped === undefined, 'it stopped for an operator');
  check(run.phase === 'done', `it is not finished (phase ${String(run.phase)})`);
  check(
    (run.mode === 'restore') === want.restore,
    `it is not a ${want.restore ? 'restore' : 'repair'}`,
  );
  check(run.targetTable === want.table, `it fills ${String(run.targetTable)}`);
  check(
    want.tableId === want.claim.targetTableId,
    `${want.table} was deleted and made again since`,
  );
  check(
    !want.restore || run.controlTable === want.controlTable,
    `its control table is ${String(run.controlTable)}`,
  );
  check(
    typeof run.schemaRevision === 'string' && typeof run.registryVersion === 'string',
    'it names no schema revision or registry version',
  );
  return out.map((p) => `run ${want.runId}: ${p}`);
}

const MAX_PROBLEMS = 50;

/** The items checked by themselves; every other kind a rebuild makes belongs to an asset. */
const KNOWN = (i: Item) =>
  (i.pk.startsWith('ASSET#') && (i.sk === 'HEAD' || i.sk === 'CURRENT')) ||
  i.pk.startsWith('TYPE#') ||
  i.pk.startsWith('IDX#') ||
  (i.pk === OWNER_KEY.pk && i.sk === OWNER_KEY.sk);

/** What is wrong with the rebuilt table's items, given the finished run's record and its schema. */
export function tableProblems(
  items: Item[],
  run: Pick<
    RunState,
    'runId' | 'token' | 'targetTableId' | 'schemaRevision' | 'registryVersion' | 'mode' | 'counts'
  >,
  schema: CompiledSchema,
): { problems: string[]; count: number; indexEntries: number } {
  const problems: string[] = [];
  let count = 0;
  const note = (p: string) => {
    count++;
    if (problems.length < MAX_PROBLEMS) problems.push(p);
  };
  const owner = items.find((i) => i.pk === OWNER_KEY.pk && i.sk === OWNER_KEY.sk);
  const owned = parseClaim(owner);
  if (!owned || !sameClaim(owned, run) || (owner as Partial<Owner>).runId !== run.runId)
    note(`the table does not name run ${run.runId} as its owner`);

  const of = (pk: string) => assetName(pk.slice('ASSET#'.length));
  const targetKey = targetKeyOf(run.schemaRevision!, run.registryVersion!);
  const kind = run.mode === 'restore' ? 'restore' : 'rebuild';
  const history = new Map<string, Item[]>();
  for (const i of items) {
    if (!i.pk.startsWith('CHANGE#')) continue;
    const at = `${i.pk}@${String(i.mergeGen)}`;
    history.set(at, [...(history.get(at) ?? []), i]);
  }
  const heads = new Set<string>();
  const records = new Map<string, Item>();
  for (const i of items) {
    if (!i.pk.startsWith('ASSET#')) continue;
    if (i.sk === 'CURRENT') records.set(i.pk, i);
    if (i.sk !== 'HEAD') continue;
    heads.add(i.pk);
    if (i.rebuiltBy !== run.runId) note(`${of(i.pk)} was not published by run ${run.runId}`);
    if ((i.mergedState as { targetKey?: unknown } | undefined)?.targetKey !== targetKey)
      note(`${of(i.pk)} was not merged under the run's rules (${targetKey})`);
    const entry = history.get(`CHANGE#${i.pk.slice('ASSET#'.length)}@${String(i.mergeGen)}`) ?? [];
    if (!wholeEntry(entry) || entry.some((p) => p.kind !== kind || p.runId !== run.runId))
      note(`${of(i.pk)} has no whole history entry of run ${run.runId} at its own generation`);
  }
  for (const pk of heads) if (!records.has(pk)) note(`${of(pk)} has no current record`);

  // Nothing lost since the run counted it. Each asset is counted once when its head is made, and
  // once more when it is published.
  const counted = (name: string) => run.counts?.[name] ?? 0;
  const published = counted('published') + counted('blocked') + counted('alreadyPublished');
  if (heads.size !== counted('assets') || heads.size !== published)
    note(
      `the table has ${heads.size} assets; the run made ${counted('assets')} and published ${published}`,
    );
  const ledger = items.filter((i) => i.pk.startsWith('ASSET#') && i.sk.startsWith('LEDGER#'));
  if (ledger.length !== counted('ledgerEntries'))
    note(`the table has ${ledger.length} ledger entries; the run made ${counted('ledgerEntries')}`);
  const listed = new Set(items.filter((i) => i.pk.startsWith('TYPE#')).map((i) => i.pk + i.sk));
  for (const i of items) {
    if (i.pk.startsWith('ASSET#') && i.sk === 'HEAD') {
      const key = processingKeys.typeListing(String(i.assetType), i.pk.slice('ASSET#'.length));
      if (!listed.delete(key.pk + key.sk)) note(`${of(i.pk)} is not listed under its type`);
    }
  }
  if (listed.size > 0) note(`${listed.size} type listing entries name no asset of that type`);
  for (const i of items) {
    let asset: string | undefined;
    if (i.pk.startsWith('ASSET#') && /^(LEDGER#|SRC#)/.test(i.sk)) asset = i.pk;
    else if (i.pk.startsWith('CHANGE#')) asset = `ASSET#${i.pk.slice('CHANGE#'.length)}`;
    else if (i.pk.startsWith('ID#') && i.sk === 'CLAIM') asset = `ASSET#${String(i.assetId)}`;
    else if (i.pk.startsWith('ID#') && i.sk.startsWith('ASSET#')) asset = i.sk;
    else if (!KNOWN(i)) note(`a rebuild makes no such item: ${itemName(i)}`);
    if (asset !== undefined && !heads.has(asset)) note(`its asset is not there: ${itemName(i)}`);
  }

  // Every entry the records should have, by its whole key, with the asset it names.
  const expected = new Map<string, string>();
  for (const [pk, record] of records) {
    if (!heads.has(pk)) note(`${of(pk)} has a current record but no head`);
    if (`ASSET#${String(record.assetId)}` !== pk) note(`${of(pk)}: its record names another asset`);
    for (const e of indexItems(record, schema))
      expected.set(JSON.stringify([e.pk, e.sk]), e.assetId);
  }
  const indexEntries = expected.size;
  for (const i of items) {
    if (!i.pk.startsWith('IDX#')) continue;
    const key = JSON.stringify([i.pk, i.sk]);
    const assetId = expected.get(key);
    if (assetId === undefined) note(`no record gives this: ${itemName(i)}`);
    else if (i.assetId !== assetId) note(`names another asset: ${itemName(i)}`);
    expected.delete(key);
  }
  for (const key of expected.keys()) {
    const [pk, sk] = JSON.parse(key) as [string, string];
    note(`is missing: ${itemName({ pk, sk })}`);
  }
  return { problems, count, indexEntries };
}
