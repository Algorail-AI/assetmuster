/**
 * Storage interfaces the services depend on. Real implementations wrap the AWS
 * SDK; tests use in-memory fakes. Keeping the interfaces small is what makes the
 * ingestion logic testable without AWS.
 */
import type { CompiledSchema, NormalizedObservation, SourceRegistration } from '@muster/shared';

export interface SourceRecord extends SourceRegistration {
  displayName: string;
  description?: string;
  owner?: string;
  expectedAssetCoverage?: string;
  expectedUpdateFrequencyHours?: number;
  defaultPriority: number;
  /** Fields this source is authoritative for (feeds merge rules later). */
  authoritativeFields: string[];
  createdAt: string;
  updatedAt: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
}

export interface CollectorRecord {
  collectorId: string;
  /** Registry version this record was written under (ISO timestamp). */
  registryVersion: string;
  displayName: string;
  /** Sources this collector may submit observations for. */
  sourceIds: string[];
  /** Cognito app client id the collector authenticates with. */
  clientId: string;
  enabled: boolean;
  /**
   * Set (with enabled=false) when a deletion has claimed this record. Ordinary updates are
   * refused from then on, so nothing can re-enable a collector whose credentials are being
   * revoked; only a (possibly retried) deletion can finish it.
   */
  deleting?: true;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveSchema {
  version: number;
  activatedAt: string;
  document: unknown;
  compiled: CompiledSchema;
}

export interface ControlStore {
  getSource(sourceId: string): Promise<SourceRecord | undefined>;
  /**
   * Writes the current record, an immutable copy under a freshly allocated registry version,
   * and advances the registry pointer, all in one transaction (data-model.md 6.3). The pointer
   * only ever moves forward: a write that loses a race to a newer version retries with a newer
   * one, so history is append-only in version order. Returns the committed version, which is
   * also set on `record.registryVersion`.
   */
  putSource(record: SourceRecord): Promise<string>;
  listSources(): Promise<SourceRecord[]>;
  getCollector(collectorId: string): Promise<CollectorRecord | undefined>;
  getCollectorByClientId(clientId: string): Promise<CollectorRecord | undefined>;
  /**
   * Creates a collector and its client link atomically; throws CollectorExistsError if either
   * the collector id or the client id is already taken (no partial registration).
   */
  createCollector(record: CollectorRecord): Promise<string>;
  /**
   * Replaces an existing collector record; versioned like putSource. `record.registryVersion` and
   * `record.clientId` must match the stored record (the version it was read at, and the client it
   * was created with) and must not be in deletion, otherwise ConcurrentUpdateError: a partial
   * update can never silently undo a change that landed in between, can never touch a re-created
   * collector of the same id, and can never replace a deletion claim. (The claim itself is an
   * ordinary put that sets `deleting`.)
   */
  putCollector(record: CollectorRecord): Promise<string>;
  /**
   * Removes the collector record and its client link, leaving a tombstone in its history; returns
   * the committed version. Conditioned like putCollector, so a stale delete cannot remove a
   * re-created collector.
   */
  deleteCollector(record: CollectorRecord): Promise<string>;
  listCollectors(): Promise<CollectorRecord[]>;
  getActiveSchema(): Promise<ActiveSchema | undefined>;
  /**
   * Stores a new version and makes it active; returns the version number. A pointer that is not
   * a positive whole number throws SchemaUnavailable (503) before anything is written.
   */
  putSchema(document: unknown, activatedAt: string): Promise<number>;
  /** Monotonic registry version (an ISO timestamp), bumped on any source or collector change. */
  getRegistryVersion(): Promise<string>;
  /** Current registry version (an ISO timestamp): the version of the most recent source or collector change. */
  getRegistryVersion(): Promise<string>;
  /** Record that a source submitted successfully or failed, for health. */
  touchSource(sourceId: string, at: string, ok: boolean): Promise<void>;
}

export type PutObservationResult = 'created' | 'duplicate';

export interface BatchReceipt {
  sourceId: string;
  requestId: string;
  receivedAt: string;
  collectorId: string;
  accepted: number;
  duplicate: number;
  rejected: number;
}

/** A write was conditioned on the record version it was read at, and that version has moved on. */
export class ConcurrentUpdateError extends Error {
  constructor(message = 'record changed since it was read; re-read and retry') {
    super(message);
    this.name = 'ConcurrentUpdateError';
  }
}

export class CollectorExistsError extends Error {
  constructor(message = 'collector or client already registered') {
    super(message);
    this.name = 'CollectorExistsError';
  }
}

/**
 * Housekeeping attributes written beside a new observation (ADR-0011). Neither is evidence: they
 * live outside the `observation` map and exist so the archiver can confirm this exact occurrence.
 */
export interface ArchiveHousekeeping {
  /** A fresh ULID per created item, so a replacement at the same key is distinguishable. */
  instance: string;
  /** Shard label (`P00` to `P15`) in the sparse `byArchivePending` index, until archival is confirmed. */
  archivePending: string;
  /**
   * Epoch seconds until which the observation stays in DynamoDB: `receivedAt` plus the hot window
   * configured at ingestion, frozen there (ADR-0017 section 1). The archiver sets `ttl` to it.
   */
  hotUntil: number;
}

/**
 * One occurrence of an observation, `(sourceId, observationId, instance)`, with everything its
 * version-2 archive object holds (ADR-0017 section 1).
 */
export interface Occurrence {
  observation: NormalizedObservation;
  instance: string;
  receivedAt: string;
  hotUntil: number;
}

/** What is stored at an observation key. `instance` and `hotUntil` are absent only on items written before ADR-0017. */
export interface StoredObservation {
  observation: NormalizedObservation;
  receivedAt: string;
  instance?: string;
  hotUntil?: number;
}

export interface ObservationStore {
  /**
   * The observation and its to-do in one transaction, both conditional on the observation key
   * being free: a resubmission is `duplicate`, and the observation never exists without its to-do
   * (ADR-0017 section 2). No `ttl`: confirmed archival sets it (ADR-0011).
   */
  putObservation(
    observation: NormalizedObservation,
    housekeeping: ArchiveHousekeeping,
  ): Promise<PutObservationResult>;
  /** The committed observation, if any (used to repair a missing archive after a duplicate). */
  getObservation(sourceId: string, observationId: string): Promise<StoredObservation | undefined>;
  putBatchReceipt(receipt: BatchReceipt): Promise<void>;
}

export interface EvidenceStore {
  putRaw(sourceId: string, receivedAt: string, requestId: string, body: Buffer): Promise<void>;
  /** The occurrence's version-2 archive object, write-once (a second write is a no-op). */
  putOccurrence(occurrence: Occurrence): Promise<void>;
}

export interface CollectorCredentials {
  clientId: string;
  clientSecret: string;
}

/** Cognito operations the admin service needs. */
export interface CollectorIdentity {
  createClient(collectorId: string): Promise<CollectorCredentials>;
  /** Must be idempotent: a client that is already gone counts as deleted. */
  deleteClient(clientId: string): Promise<void>;
}

// ----- Archival (ADR-0011) ----------------------------------------------------------------

export interface ItemKey {
  pk: string;
  sk: string;
}

/** What the archiver reads of an observation item. */
export interface ArchiveItem {
  key: ItemKey;
  receivedAt: string;
  observation: NormalizedObservation;
  instance?: string;
  hotUntil?: number;
  archivedAt?: string;
}

/** One entry of the `byArchivePending` index (keys-only plus `instance`). */
export interface PendingEntry {
  key: ItemKey;
  receivedAt: string;
  instance?: string;
}

export interface PendingPage {
  entries: PendingEntry[];
  /** Where the next page starts; absent when the shard has nothing more below the cutoff. */
  next?: Record<string, unknown>;
}

/** The archiver's view of the observations table. */
export interface ArchiveObservationStore {
  /** Strongly consistent read. */
  getForArchive(key: ItemKey): Promise<ArchiveItem | undefined>;
  /**
   * The single permitted mutation of an observation item: `SET ttl, archivedAt REMOVE
   * archivePending`, conditioned on the same instance and not yet archived.
   */
  markArchived(
    key: ItemKey,
    instance: string,
    expiryEpochSeconds: number,
    archivedAt: string,
  ): Promise<'marked' | 'conditionFailed'>;
  /** Pending entries of one shard received strictly before `cutoff`, oldest first. */
  listPending(
    shard: string,
    cutoff: string,
    limit: number,
    startKey?: Record<string, unknown>,
  ): Promise<PendingPage>;
  /** The start key that resumes a shard's listing just after `entry`. */
  resumeAfter(shard: string, entry: PendingEntry): Record<string, unknown>;
  /** `receivedAt` of the oldest pending entry in a shard, if any. */
  oldestPending(shard: string): Promise<string | undefined>;
  /**
   * Pending entries in a shard. Stops paging at `stopAtMs` (epoch milliseconds), if given, so a
   * huge backlog cannot run the function out of time; `complete` is false when it stopped early.
   */
  countPending(shard: string, stopAtMs?: number): Promise<{ count: number; complete: boolean }>;
}

export type ArchiveRead =
  /** `malformed` when the object is not valid UTF-8; it can never match an expected body. */
  | { kind: 'found'; body: string; malformed?: true }
  | { kind: 'missing' }
  /** The read was refused: not proof the object is missing (ADR-0011 decision 2). */
  | { kind: 'forbidden' };

/** `exists` is a 412 (someone wrote it first); `conflict` a 409 (a concurrent write in flight). */
export type ArchiveWrite = 'written' | 'exists' | 'conflict' | 'forbidden';

export interface ArchiveEvidence {
  readObservation(objectKey: string): Promise<ArchiveRead>;
  /** PutObject with `If-None-Match: *`; never overwrites. */
  writeObservationOnce(objectKey: string, body: string): Promise<ArchiveWrite>;
}

/**
 * Per-shard sweep state, kept in the control table under the sweep's own partition
 * (`SWEEP#archive`, `SWEEP#process-todo`).
 */
export interface SweepCheckpoint {
  /** Set while a pass is part-way through: the pass's fixed cutoff and where to resume. */
  cutoff?: string;
  cursor?: Record<string, unknown>;
  lastPassCompletedAt?: string;
  lastRunAt: string;
  /** Entries to try first on the shard's next turn (the to-do sweep's retry list). */
  retry?: ItemKey[];
}

export interface SweepCheckpointStore {
  getCheckpoint(shard: string): Promise<SweepCheckpoint | undefined>;
  putCheckpoint(shard: string, checkpoint: SweepCheckpoint): Promise<void>;
  /** Index of the shard the next run starts with (0 when never set). */
  getStartShard(): Promise<number>;
  putStartShard(index: number): Promise<void>;
}
