/**
 * What the repair rebuild (ADR-0017 section 13) needs from storage. Like the pipeline's own
 * store, it is expressed as plans rather than raw DynamoDB expressions: the DynamoDB store turns
 * each into requests the rebuild role is allowed to make, and the tests' in-memory store applies
 * the same semantics.
 *
 * Reads come from the live tables and the evidence bucket; writes go only to the fresh target
 * inventory table and the run's own checkpoint item.
 */
import type { IndexItem } from '../field-index.js';
import type { Owner } from './claim.js';
import type { ChangeItem } from '../processing/change-log.js';
import type { BoundedObject } from '../store/bounded-object.js';
import type { SourceRecord } from '../store/types.js';
import type { OccurrenceId } from '../processing/keys.js';
import type { HolderRecord, MergeState, SourceView } from '../processing/model.js';
import type { FrozenSchema, RawObservationItem } from '../processing/ports.js';

/** One item of the observations scan, limited to the attributes the rebuild role may read. */
export interface ScannedItem {
  pk: string;
  sk: string;
  instance?: unknown;
  receivedAt?: unknown;
  decision?: unknown;
}

export type Cursor = Record<string, unknown>;

/** Most ledger entries in one page, and so most pieces of evidence folded from memory at once. */
export const LEDGER_PAGE = 32;

export { MAX_OBJECT_BYTES } from '../store/bounded-object.js';

/** An open or closed review item, as far as the rebuild reads it. */
export interface ReviewItem {
  pk: string;
  sk: string;
  status?: unknown;
  occurrence?: unknown;
}

/**
 * One entry of a `TYPE#<assetType>` partition, as stored: its key and the asset id it holds,
 * which the run checks before it uses or saves it.
 */
export interface TypeListingEntry {
  pk: string;
  sk: string;
  assetId?: unknown;
}

/** One ledger entry of the target table, in sort-key order. */
export interface LedgerEntry {
  sk: string;
  gen?: number;
  occurrence: OccurrenceId & { receivedAt: string; observedAt: string };
}

/** The rebuild-specific publish of one asset (section 13, phase 9). */
export interface RebuildPublish {
  assetId: string;
  runId: string;
  state: MergeState;
  blocked: boolean;
  current: Record<string, unknown>;
  /** The pointers the run started with; the publish is conditional on them being unchanged. */
  pointers: { schemaRevision: string; registryVersion: string };
  /** The record's field-index entries; the target is fresh, so there is nothing to delete. */
  index: IndexItem[];
  /** The generation this publish commits: one above the highest copied history entry. */
  mergeGen: number;
  /**
   * The run's own change-log entry at `mergeGen` (`rebuild` or `restore`), each part put only
   * where its key is absent.
   */
  changes: ChangeItem[];
}

export interface RebuildHead {
  assetId: string;
  assetType: string;
  headShard: string;
  sources: string[];
  assignGen: number;
}

export interface RebuildStore {
  // ----- Observations table (read-only)
  /**
   * One strongly consistent page of the observations scan, projected to `ScannedItem`: of the
   * whole table, or of one segment of a parallel scan.
   */
  scanObservations(
    cursor?: Cursor,
    segment?: { segment: number; of: number },
  ): Promise<{ items: ScannedItem[]; cursor?: Cursor }>;
  /** Strong read of the hot observation item at this occurrence's key. */
  getObservationItem(o: OccurrenceId): Promise<RawObservationItem | undefined>;
  /** Strong read: does an automated decision item exist at exactly this key? */
  decisionItemExists(key: { pk: string; sk: string }): Promise<boolean>;

  // ----- Evidence bucket (read-only)
  /** Decision archive keys under `decisions/auto/`, in key order, after `startAfter`. */
  listDecisionKeys(
    startAfter: string | undefined,
    max: number,
  ): Promise<{ keys: string[]; more: boolean }>;
  /** A bounded, strictly decoded evidence object (store/bounded-object.ts). */
  readObject(key: string): Promise<BoundedObject>;
  /**
   * Up to `max` units after `after`, in key order: the prefixes `observations/<date>/<source>/`
   * of the occurrence archives, each one day of one source (ADR-0018 section 8).
   */
  nextUnits(after: string | undefined, max: number): Promise<string[]>;
  /** One unit's occurrence archive keys after `startAfter`, in key order. */
  listUnitKeys(
    unit: string,
    startAfter: string | undefined,
    max: number,
  ): Promise<{ keys: string[]; more: boolean }>;

  // ----- Control table (read-only, except the run's checkpoint)
  getSchemaRevision(revision: string): Promise<FrozenSchema | undefined>;
  /** When schema revision `n` was activated; reviews cannot be older than revision 1's. */
  schemaActivatedAt(n: number): Promise<string | undefined>;
  getPointers(): Promise<{ schemaRevision: string; registryVersion: string } | undefined>;
  getRegistration(sourceId: string, registryVersion: string): Promise<SourceRecord | undefined>;
  reviewExists(key: { pk: string; sk: string }): Promise<boolean>;
  /** One page of a `REVIEW#<yyyy-mm>` partition, strongly consistent. */
  listReviews(month: string, cursor?: Cursor): Promise<{ items: ReviewItem[]; cursor?: Cursor }>;
  getRun(runId: string): Promise<unknown>;
  /**
   * Create the run's checkpoint, only where there is none. With `owner`, together with the target
   * table's owner item, in one transaction, which also needs that to be absent.
   */
  createRun(
    runId: string,
    run: Record<string, unknown>,
    owner?: Owner,
  ): Promise<'ok' | 'conflict' | 'contended'>;
  /**
   * A restore's claim of its target: replace exactly the unclaimed checkpoint read (its token,
   * table id, phase and `updatedAt`, not stopped) with `run`, and create the owner item, in one
   * transaction.
   */
  claimRun(
    runId: string,
    run: Record<string, unknown>,
    owner: Owner,
    read: { phase: string; updatedAt: string },
  ): Promise<'ok' | 'conflict' | 'contended'>;
  /** Write the run's checkpoint, only while the stored run is still in `expectedPhase`. */
  putRun(
    runId: string,
    run: Record<string, unknown>,
    expectedPhase: string,
  ): Promise<'ok' | 'conflict'>;
  /** One shard's checkpoint. */
  getShard(runId: string, shard: number): Promise<unknown>;
  /**
   * Write one shard's checkpoint under the invocation's lease. Claiming (`claimSeq` given): only
   * while the stored checkpoint is still the one read (absent when `claimSeq` is null, else at that
   * `seq`) and its lease is free, expired before `now`, or this one. Otherwise: only while the
   * stored checkpoint holds this lease. `lost` when the condition fails.
   */
  putShard(
    runId: string,
    shard: number,
    state: Record<string, unknown>,
    lease: { token: string; now: string; claimSeq?: number | null },
  ): Promise<'ok' | 'lost'>;

  // ----- The live inventory table: a repair rebuild's belief history only (section 13, phase 8)
  /** One page of an asset's change-log items in the live table, in key order, strongly. */
  queryLiveChanges(
    assetId: string,
    cursor?: Cursor,
  ): Promise<{ items: ChangeItem[]; cursor?: Cursor }>;
  /** Strong read of an asset's current record in the live table, for the rebuilt entry's diff. */
  getLiveCurrent(assetId: string): Promise<Record<string, unknown> | undefined>;

  // ----- The fresh target inventory table (the only table it writes)
  /** DynamoDB's own id of the table that has the target's name now. */
  targetTableId(): Promise<string | undefined>;
  /** Strong read of the target's owner item. */
  getOwner(): Promise<unknown>;
  /**
   * Copy one change-log item unchanged: a standalone put, only where its key is absent. `exists`
   * when the key is taken; the runner then reads it back and compares.
   */
  putChange(item: ChangeItem): Promise<'written' | 'exists'>;
  /** Strong read of one change-log item of the target. */
  getChange(key: { pk: string; sk: string }): Promise<ChangeItem | undefined>;
  /** Set the head's merge generation to the highest copied history entry's. */
  setMergeGen(assetId: string, mergeGen: number): Promise<void>;
  /** Create the head with its type, or confirm an existing head has the same type. */
  ensureHead(assetId: string, assetType: string): Promise<'ok' | 'type-conflict'>;
  getHolder(key: { pk: string; sk: string }): Promise<HolderRecord | undefined>;
  /**
   * Write a claim or lookup by compare-and-swap: only if it still holds exactly `read` (or is
   * still absent, when `read` is undefined), so concurrent shards merge rather than overwrite.
   */
  putHolder(
    key: { pk: string; sk: string },
    holder: HolderRecord,
    read: HolderRecord | undefined,
  ): Promise<'ok' | 'conflict'>;
  putTypeListing(assetType: string, assetId: string): Promise<void>;
  putLedger(assetId: string, entry: LedgerEntry): Promise<void>;
  /**
   * One page of an asset's ledger entries, in sort-key order: at most `LEDGER_PAGE`, because the
   * run holds the evidence of every entry of a page in memory while it folds them.
   */
  queryLedger(
    assetId: string,
    cursor?: Cursor,
  ): Promise<{ entries: LedgerEntry[]; cursor?: Cursor }>;
  setLedgerGen(assetId: string, sk: string, gen: number): Promise<void>;
  /**
   * Write a source view's three items in one transaction. Any of them may be read back to go on
   * folding, so what is read is always a view that was whole: with only some items new, a value
   * could name an origin the stored view does not hold.
   */
  putView(assetId: string, view: SourceView): Promise<void>;
  getAllViews(assetId: string): Promise<SourceView[]>;
  /** Write the head's identity and generations: `assignGen = foldedGen`, views folded. */
  putHead(head: RebuildHead): Promise<void>;
  /** One page of a `TYPE#<assetType>` partition: its entries in key order, unchecked. */
  listTypeAssets(
    assetType: string,
    cursor?: Cursor,
  ): Promise<{ entries: TypeListingEntry[]; cursor?: Cursor }>;
  /**
   * Publish, conditional on the head not yet carrying `rebuiltBy` and the pointers unchanged:
   * `conflict` when a condition failed, `contended` when only a concurrent transaction on the same
   * items cancelled it (another shard publishing at the same moment), which a retry resolves.
   */
  publish(p: RebuildPublish): Promise<'ok' | 'conflict' | 'contended'>;
  /** Strong read of the target head's generations and `rebuiltBy`. */
  getHead(
    assetId: string,
  ): Promise<
    (RebuildHead & { viewsVersion: number; mergeGen: number; rebuiltBy?: string }) | undefined
  >;
}

/** A table item as written: its key and every attribute. */
export type RestoreItem = Record<string, unknown> & { pk: string; sk: string };

/**
 * What an evidence restore (ADR-0018 section 5) writes, besides the rebuild's own reads: items in
 * the fresh observations and control generations, each only where its key is absent. A key that
 * is present answers `exists`, and the runner reads it back and compares it with what it would
 * have written. Nothing here can overwrite, update or delete.
 */
export interface RestoreStore {
  /**
   * Put a hot observation item, decision item or to-do into the fresh observations table, as a
   * standalone put conditioned on the key being absent. `occ` names the occurrence it belongs to.
   */
  putObservationsItem(item: RestoreItem, occ: OccurrenceId): Promise<'written' | 'exists'>;
  /** Strong read of one item of the fresh observations table. */
  getObservationsItem(key: { pk: string; sk: string }): Promise<RestoreItem | undefined>;
  /** Put a review into the fresh control table: a one-item transaction, conditioned on absence. */
  putReview(item: RestoreItem): Promise<'written' | 'exists'>;
  /** Strong read of one review or run item of the fresh control table. */
  getControlItem(key: { pk: string; sk: string }): Promise<RestoreItem | undefined>;
}
