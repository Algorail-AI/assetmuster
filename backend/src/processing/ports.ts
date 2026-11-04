/**
 * What the processing pipeline needs from storage, as plans rather than raw DynamoDB
 * expressions. The DynamoDB store turns each plan into one conditional transaction; the tests'
 * in-memory store applies the same plan semantics, so the pipeline's logic is tested against the
 * guarantees it relies on, not against expression strings.
 */
import type { CompiledSchema } from '@muster/shared';
import type { BoundedObject } from '../store/bounded-object.js';
import type { IndexItem, IndexKey } from '../field-index.js';
import type { ChangeItem } from './change-log.js';
import type { SourceRecord } from '../store/types.js';
import type { OccurrenceId } from './keys.js';
import type { Decision, HolderRecord, MergeState, PendingMarker, SourceView } from './model.js';
import type { ResolveReads } from './resolve.js';

export interface RawObservationItem {
  observation?: unknown;
  receivedAt?: unknown;
  instance?: unknown;
  hotUntil?: unknown;
}

export interface FrozenSchema {
  revision: string;
  schemaVersion: string;
  compiled: CompiledSchema;
}

/** Writes of one assigned decision (section 3). */
export interface AssignedPlan {
  assetId: string;
  assetType: string;
  newAsset: boolean;
  /** The head's `assignGen` as read (0 for a new asset); the new generation is this + 1. */
  readAssignGen: number;
  /** Whether this source is new to the asset (added to `sources`). */
  sourceIsNew: boolean;
  headShard: string;
  projectPendingShard: string;
  ledgerSk: string;
  claims: {
    idPk: string;
    action: 'put' | 'update' | 'check';
    /** For update and check: the version read. */
    readVersion?: number;
    raws: string[];
    rawOverflow?: true;
  }[];
  lookups: {
    idPk: string;
    action: 'put' | 'update' | 'none';
    raws: string[];
    rawOverflow?: true;
    /** Guard generation read before the holders. */
    guardRead: number;
    /** Bump the guard (a holder or spelling changed), or only check it (consulted, unchanged). */
    guard: 'bump' | 'check' | 'none';
  }[];
}

/** Writes of one parked decision (section 3). */
export interface ParkedPlan {
  review: { pk: string; sk: string; reviewId: string };
  guardChecks: { idPk: string; generation: number }[];
  /** Every claim read: its version, or absent. */
  claimChecks: { idPk: string; version?: number }[];
  /** Heads whose source limit was consulted, at the `assignGen` read. */
  headChecks: { assetId: string; assignGen: number }[];
}

export interface DecisionCommit {
  occurrence: OccurrenceId;
  decision: Decision;
  /** Decision item's archive shard, `D00` to `D15`. */
  archiveShard: string;
  assigned?: AssignedPlan;
  parked?: ParkedPlan;
}

/** A decision item as the decision-archive sweep reads it: the payload unvalidated. */
export interface DecisionArchiveItem {
  decision: unknown;
  archivePending?: string;
  archivedAt?: string;
}

/** The atomic snapshot read after a cancellation or lost response (section 3). */
export interface DecisionSnapshot {
  /** The decision item's payload, unvalidated; absent when there is no decision. */
  decision?: unknown;
  todo: boolean;
  /** The to-do's `receivedAt`, which locates the occurrence's archive object. */
  todoReceivedAt?: string;
}

export interface ProcessingStore extends ResolveReads {
  /** Strong read of the hot observation item at this occurrence's key, unvalidated. */
  getObservationItem(o: OccurrenceId): Promise<RawObservationItem | undefined>;
  /** A bounded evidence object, for an occurrence no longer hot (ADR-0018 section 6). */
  readObject(key: string): Promise<BoundedObject>;
  /** Strong read of an immutable schema revision. */
  getSchemaRevision(revision: string): Promise<FrozenSchema | undefined>;
  commitDecision(c: DecisionCommit): Promise<'committed' | 'cancelled'>;
  snapshot(o: OccurrenceId): Promise<DecisionSnapshot>;
  /** Strong read of the deterministic review key: does it exist? */
  reviewExists(key: { pk: string; sk: string }): Promise<boolean>;
  /** After a corrupt "decision and to-do both present": delete the to-do, checking the decision exists. */
  deleteTodoGivenDecision(o: OccurrenceId): Promise<'deleted' | 'cancelled'>;

  // ----- Decision archive (section 10)
  putDecisionObject(
    key: string,
    body: string,
  ): Promise<'written' | 'exists' | 'conflict' | 'forbidden'>;
  readDecisionObject(
    key: string,
  ): Promise<{ kind: 'found'; body: string } | { kind: 'missing' | 'forbidden' }>;
  markDecisionArchived(
    o: OccurrenceId,
    shard: string,
    hotUntil: number,
    archivedAt: string,
  ): Promise<'marked' | 'conditionFailed'>;
  /** After a failed housekeeping condition: does the decision already carry `archivedAt`? */
  decisionArchived(o: OccurrenceId): Promise<boolean>;
  /** Strong read of the decision item, for the decision-archive sweep; undefined when absent. */
  getDecisionForArchive(o: OccurrenceId): Promise<DecisionArchiveItem | undefined>;

  // ----- Projection sweep (section 12)
  /**
   * Strong read of the head: `absent` (no head), `pending` (it carries `projectPendingAt`, so a
   * decision since its last merge is not yet merged) or `clear`.
   */
  projectionPending(assetId: string): Promise<'absent' | 'pending' | 'clear'>;

  // ----- Fold (section 6)
  queryPending(assetId: string, fromGen: number, toGen: number): Promise<PendingMarker[]>;
  /** Atomic read of a source view's three items. */
  getView(assetId: string, sourceId: string): Promise<SourceView>;
  /**
   * All three view items, each on its read version (or absent), plus `ADD viewsVersion 1` on the
   * head, conditioned on `foldedGen = :folded`: the whole view or nothing.
   */
  writeView(assetId: string, view: SourceView, folded: number): Promise<'ok' | 'conflict'>;
  /** Strong `GetItem` of one weak lookup, `ID#…` / `ASSET#<assetId>`. */
  getLookup(idPk: string, assetId: string): Promise<HolderRecord | undefined>;
  advanceFolded(assetId: string, from: number, to: number): Promise<'ok' | 'conflict'>;
  /** Delete markers, in a transaction that checks `head.foldedGen >= max(gens)`. */
  deleteMarkers(assetId: string, gens: number[]): Promise<void>;

  // ----- Merge (section 6)
  /** Every source view; `beforeNextPage` runs before each page after the first, and may throw. */
  getAllViews(assetId: string, beforeNextPage?: () => void): Promise<SourceView[]>;
  getPointers(): Promise<{ schemaRevision: string; registryVersion: string } | undefined>;
  /** The latest registration at or before `registryVersion` (the source-registration read). */
  getRegistration(sourceId: string, registryVersion: string): Promise<SourceRecord | undefined>;
  /** Strong read of the published current record (or blocked envelope), whole. */
  getCurrent(assetId: string): Promise<Record<string, unknown> | undefined>;
  commitMerge(m: MergeCommit): Promise<'ok' | 'conflict'>;
}

export interface MergeCommit {
  assetId: string;
  /** Head values read: the transaction is conditional on all of them. */
  read: { mergeGen: number; viewsVersion: number; assignGen: number };
  state: MergeState;
  blocked: boolean;
  current: Record<string, unknown>;
  /** Pointers the merge read: checked in the transaction. */
  pointers: { schemaRevision: string; registryVersion: string };
  /** Field-index entries to put and delete, in the same transaction (field-index.ts). */
  index: { put: IndexItem[]; delete: IndexKey[] };
  /**
   * The change-log entry's parts (change-log.ts), at most three, each put only where its key is
   * absent: a history entry is never overwritten. Empty when only housekeeping changed.
   */
  changes: ChangeItem[];
}
