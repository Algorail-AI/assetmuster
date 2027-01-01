/**
 * Prove what a finished run left in its target table, from that table and the run's record alone
 * (ADR-0017 section 13, acceptance). The comparison with the original (compare.ts) cannot say
 * whether an asset's search entries are right when the original was merged under older rules, and
 * it does not know which run wrote a table. So, whatever the original holds:
 *
 * - the run is finished, and the table and its owner item are the run's own (claim.ts);
 * - every head was published by this run, under the rules the run froze when it began, with the
 *   run's own whole history entry at the head's generation;
 * - every current record (or blocked envelope) carries the stamps of those same rules and its
 *   head's type;
 * - there are as many assets and ledger entries as the run counted while it made them, every asset
 *   is listed once under its type, by exactly the item a reader follows to it, and no item belongs
 *   to an asset that is not there, or is of a kind the rebuild does not make;
 * - after a restore, which begins the history afresh, there is no other history entry;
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
import { MERGE_ENGINE_VERSION } from '../processing/model.js';
import { OWNER_KEY, parseClaim, RUN_VERSION, sameClaim, type Claim, type Owner } from './claim.js';
import { processingKeys } from '../processing/keys.js';
import { assetName, itemName, wholeEntry, type Item } from './compare.js';
import type { RunState } from './run.js';

export interface ExpectedRun {
  runId: string;
  region: string;
  claim: Claim;
  /** The rebuilt table's name, and its id as DynamoDB gives it now. */
  table: string;
  tableId: string;
  restore: boolean;
  /** The control table its record was read from. */
  controlTable: string;
}

/**
 * Why the caller's receipt (scripts/rebuild.sh, `claim.json`) is not for the comparison asked for;
 * empty when it is. A repair's record does not name its control table, so without this a copy of
 * that table made elsewhere could stand in for it.
 */
export function receiptProblems(raw: unknown, want: ExpectedRun): string[] {
  const receipt = raw as Record<string, unknown>;
  return (
    [
      ['runId', want.runId],
      ['region', want.region],
      ['mode', want.restore ? 'restore' : 'repair'],
      ['control', want.controlTable],
      ['target', want.table],
    ] as const
  )
    .filter(([name, value]) => receipt[name] !== value)
    .map(([name, value]) => `the receipt is for another run or table: its ${name} is not ${value}`);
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
  check(run.phase === 'done', 'it is not finished');
  check(
    (run.mode === 'restore') === want.restore,
    `it is not a ${want.restore ? 'restore' : 'repair'}`,
  );
  check(run.targetTable === want.table, `it does not fill ${want.table}`);
  check(
    want.tableId === want.claim.targetTableId,
    `${want.table} was deleted and made again since`,
  );
  check(
    !want.restore || run.controlTable === want.controlTable,
    `its control table is not ${want.controlTable}`,
  );
  check(
    typeof run.schemaRevision === 'string' && typeof run.registryVersion === 'string',
    'it names no schema revision or registry version',
  );
  if (typeof run.schemaRevision === 'string' && typeof run.registryVersion === 'string') {
    const mine = targetKeyOf(run.schemaRevision, run.registryVersion);
    check(
      run.targetKey === mine,
      `it did not run under the rules this comparison knows (${MERGE_ENGINE_VERSION}): use the version of Muster that ran it`,
    );
  }
  return out.map((p) => `run ${want.runId}: ${p}`);
}

const MAX_PROBLEMS = 50;

/** The items checked by themselves; every other kind a rebuild makes belongs to an asset. */
const KNOWN = (i: Item) =>
  (i.pk.startsWith('ASSET#') && (i.sk === 'HEAD' || i.sk === 'CURRENT')) ||
  i.pk.startsWith('TYPE#') ||
  i.pk.startsWith('IDX#') ||
  (i.pk === OWNER_KEY.pk && i.sk === OWNER_KEY.sk);

export type ProofRun = Pick<
  RunState,
  | 'runId'
  | 'token'
  | 'targetTableId'
  | 'schemaRevision'
  | 'registryVersion'
  | 'targetKey'
  | 'mode'
  | 'counts'
>;

/** What the merge writes beside the rules about a source's value (processing/merge.ts). */
const SOURCED = [
  'sourceId',
  'observationId',
  'instance',
  'receivedAt',
  'observedAt',
  'rule',
  'frozenSchemaRevision',
  'frozenSchemaVersion',
];

const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Set);
/** Both parts of a key, apart: the two run together could also be another key's. */
const keyOf = (k: { pk: string; sk: string }) => JSON.stringify([k.pk, k.sk]);
const idOf = (pk: string) => pk.slice(pk.indexOf('#') + 1);
const nameOf = (pk: string) => assetName(idOf(pk));

/**
 * What is wrong with the rebuilt table's items, given the finished run's record and its schema.
 * The items come in parts, each holding everything of the assets in it but their ledger entries and
 * the history that is not this run's, which may be in any part (spool.ts); `heads` names every asset that has a head in the table.
 */
export class TableProof {
  private readonly problems: string[] = [];
  private count = 0;
  private owned = false;
  private headCount = 0;
  private ledger = 0;
  private strayListings = 0;
  private indexEntries = 0;

  constructor(
    private readonly run: ProofRun,
    private readonly schema: CompiledSchema,
    private readonly heads: ReadonlySet<string>,
  ) {}

  private note(p: string) {
    this.count++;
    if (this.problems.length < MAX_PROBLEMS) this.problems.push(p);
  }

  /** Whether a current record or blocked envelope is one this run could have published. */
  private recordProblem(record: Item, head: Item | undefined): string | undefined {
    if (`ASSET#${String(record.assetId)}` !== record.pk) return 'names another asset';
    if (head && record.assetType !== head.assetType) return "is not of its head's type";
    const stamps: Record<string, unknown> = {
      schemaRevision: this.run.schemaRevision,
      schemaVersion: this.schema.document.schemaVersion,
      registryVersion: this.run.registryVersion,
      mergeEngineVersion: MERGE_ENGINE_VERSION,
    };
    const under = (item: Record<string, unknown>, names: string[]) =>
      names.every((n) => item[n] === stamps[n]);
    if (!under(record, ['schemaRevision', 'registryVersion', 'mergeEngineVersion']))
      return "was not merged under the run's rules";
    const blocked = record.blocked === true;
    if (head && blocked !== (head.mergeBlocked !== undefined))
      return 'and its head do not agree whether its merge was blocked';
    if (blocked)
      return record.attributes === undefined &&
        isMap(record.sizes) &&
        Object.keys(record.sizes).length === 1 &&
        Number.isSafeInteger(record.sizes.record) &&
        (record.sizes.record as number) > 0
        ? undefined
        : 'is malformed';
    if (record.blocked !== undefined || !isMap(record.attributes)) return 'is malformed';
    if (!under(record, ['schemaVersion'])) return "was not merged under the run's rules";
    for (const [name, field] of Object.entries(record.attributes)) {
      if (!isMap(field) || !isMap(field.provenance) || field.value === undefined)
        return 'is malformed';
      const from = field.provenance;
      // A schema's default, or a source's value: exactly what the merge writes for each.
      const isDefault = 'default' in from;
      if (!under(from, isDefault ? ['schemaRevision'] : Object.keys(stamps)))
        return "has a value not merged under the run's rules";
      const whole = isDefault
        ? from.default === true && from.rule === `default:${name}` && Object.keys(from).length === 3
        : SOURCED.every((n) => typeof from[n] === 'string') &&
          Object.keys(from).length === SOURCED.length + Object.keys(stamps).length;
      if (!whole) return 'has a value without its whole origin';
    }
    return undefined;
  }

  add(items: Item[]): void {
    const { run } = this;
    const kind = run.mode === 'restore' ? 'restore' : 'rebuild';
    const history = new Map<string, Item[]>();
    const listed = new Map<string, Item>();
    const heads = new Map<string, Item>();
    const records = new Map<string, Item>();
    for (const i of items) {
      if (i.pk === OWNER_KEY.pk && i.sk === OWNER_KEY.sk) {
        const owner = parseClaim(i);
        this.owned = !!owner && sameClaim(owner, run) && (i as Partial<Owner>).runId === run.runId;
      } else if (i.pk.startsWith('CHANGE#')) {
        const at = `${i.pk}@${String(i.mergeGen)}`;
        const parts = history.get(at);
        if (parts) parts.push(i);
        else history.set(at, [i]);
        // The history of a restore begins with it: one entry each, the first.
        if (
          run.mode === 'restore' &&
          (i.kind !== kind || i.runId !== run.runId || i.mergeGen !== 1)
        )
          this.note(`a restore makes no such history: ${itemName(i)}`);
      } else if (i.pk.startsWith('TYPE#')) listed.set(keyOf(i), i);
      else if (i.pk.startsWith('ASSET#') && i.sk === 'HEAD') heads.set(i.pk, i);
      else if (i.pk.startsWith('ASSET#') && i.sk === 'CURRENT') records.set(i.pk, i);
      else if (i.pk.startsWith('ASSET#') && i.sk.startsWith('LEDGER#')) this.ledger++;
      this.belongs(i);
    }

    for (const [pk, head] of heads) {
      this.headCount++;
      const id = idOf(pk);
      const gen = Number(head.mergeGen);
      if (head.assetId !== id) this.note(`${nameOf(pk)}: its head names another asset`);
      if (head.rebuiltBy !== run.runId)
        this.note(`${nameOf(pk)} was not published by run ${run.runId}`);
      if ((head.mergedState as { targetKey?: unknown } | undefined)?.targetKey !== run.targetKey)
        this.note(`${nameOf(pk)} was not merged under the run's rules (${run.targetKey})`);
      const entry = history.get(`CHANGE#${id}@${String(head.mergeGen)}`) ?? [];
      const own = (p: Item) =>
        p.kind === kind &&
        p.runId === run.runId &&
        p.assetId === id &&
        p.sk === processingKeys.change(id, gen, Number(p.part)).sk;
      if (!wholeEntry(entry) || !entry.every(own))
        this.note(
          `${nameOf(pk)} has no whole history entry of run ${run.runId} at its own generation`,
        );
      if (!records.has(pk)) this.note(`${nameOf(pk)} has no current record`);
      const key = processingKeys.typeListing(String(head.assetType), id);
      const listing = listed.get(keyOf(key));
      if (!listing) this.note(`${nameOf(pk)} is not listed under its type`);
      // A reader follows the item's assetId, not its key.
      else if (listing.assetId !== id || Object.keys(listing).length !== 3)
        this.note(`its listing is not the one a rebuild makes: ${itemName(listing)}`);
      listed.delete(keyOf(key));
    }
    this.strayListings += listed.size;

    // Every entry the records should have, by its whole key, with the asset it names.
    const expected = new Map<string, string>();
    for (const [pk, record] of records) {
      if (!heads.has(pk)) this.note(`${nameOf(pk)} has a current record but no head`);
      const wrong = this.recordProblem(record, heads.get(pk));
      if (wrong) this.note(`${nameOf(pk)}: its record ${wrong}`);
      // Not even readable: nothing can be said of its entries.
      if (wrong === 'is malformed') continue;
      for (const e of indexItems(record, this.schema)) expected.set(keyOf(e), e.assetId);
    }
    this.indexEntries += expected.size;
    for (const i of items) {
      if (!i.pk.startsWith('IDX#')) continue;
      const key = keyOf(i);
      const assetId = expected.get(key);
      if (assetId === undefined) this.note(`no record gives this: ${itemName(i)}`);
      else if (i.assetId !== assetId) this.note(`names another asset: ${itemName(i)}`);
      expected.delete(key);
    }
    for (const key of expected.keys()) {
      const [pk, sk] = JSON.parse(key) as [string, string];
      this.note(`is missing: ${itemName({ pk, sk })}`);
    }
  }

  /** An item that names an asset with no head, or of a kind the rebuild does not make. */
  private belongs(i: Item) {
    let asset: string | undefined;
    if (i.pk.startsWith('ASSET#') && /^(LEDGER#|SRC#)/.test(i.sk)) asset = i.pk;
    else if (i.pk.startsWith('CHANGE#')) asset = `ASSET#${idOf(i.pk)}`;
    else if (i.pk.startsWith('ID#') && i.sk === 'CLAIM') asset = `ASSET#${String(i.assetId)}`;
    else if (i.pk.startsWith('ID#') && i.sk.startsWith('ASSET#')) asset = i.sk;
    else if (!KNOWN(i)) this.note(`a rebuild makes no such item: ${itemName(i)}`);
    if (asset !== undefined && !this.heads.has(asset))
      this.note(`its asset is not there: ${itemName(i)}`);
  }

  finish(): { problems: string[]; count: number; indexEntries: number } {
    if (!this.owned) this.note(`the table does not name run ${this.run.runId} as its owner`);
    // Nothing lost since the run counted it. Each asset is counted once when its head is made, and
    // once more when it is published.
    const counted = (name: string) => this.run.counts?.[name] ?? 0;
    const published = counted('published') + counted('blocked') + counted('alreadyPublished');
    if (this.headCount !== counted('assets') || this.headCount !== published)
      this.note(
        `the table has ${this.headCount} assets; the run made ${counted('assets')} and published ${published}`,
      );
    if (this.ledger !== counted('ledgerEntries'))
      this.note(
        `the table has ${this.ledger} ledger entries; the run made ${counted('ledgerEntries')}`,
      );
    if (this.strayListings > 0)
      this.note(`${this.strayListings} type listing entries name no asset of that type`);
    return { problems: this.problems, count: this.count, indexEntries: this.indexEntries };
  }
}
