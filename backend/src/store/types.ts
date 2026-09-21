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
  /** Stores a new version and makes it active; returns the version number. */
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

export interface ObservationStore {
  /** Conditional put on (sourceId, observationId). */
  putObservation(
    observation: NormalizedObservation,
    ttlEpochSeconds: number,
  ): Promise<PutObservationResult>;
  /** The committed observation, if any (used to repair a missing archive after a duplicate). */
  getObservation(
    sourceId: string,
    observationId: string,
  ): Promise<NormalizedObservation | undefined>;
  putBatchReceipt(receipt: BatchReceipt): Promise<void>;
}

export interface EvidenceStore {
  putRaw(sourceId: string, receivedAt: string, requestId: string, body: Buffer): Promise<void>;
  putObservation(observation: NormalizedObservation): Promise<void>;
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
