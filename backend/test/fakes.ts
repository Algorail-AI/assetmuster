/** In-memory stand-ins for the store interfaces, so services are tested without AWS. */
import { compileSchema, type NormalizedObservation } from '@muster/shared';
import { newRecordIdAfter } from '../src/ids.js';
import { CollectorExistsError, ConcurrentUpdateError } from '../src/store/types.js';
import type { Logger } from '../src/logging.js';
import type {
  ActiveSchema,
  ArchiveHousekeeping,
  BatchReceipt,
  CollectorCredentials,
  CollectorIdentity,
  CollectorRecord,
  ControlStore,
  EvidenceStore,
  ObservationStore,
  PutObservationResult,
  SourceRecord,
} from '../src/store/types.js';

export class FakeControlStore implements ControlStore {
  sources = new Map<string, SourceRecord>();
  collectors = new Map<string, CollectorRecord>();
  schemas: { version: number; activatedAt: string; document: unknown }[] = [];
  registryVersion = '0';
  touches: { sourceId: string; at: string; ok: boolean }[] = [];
  /** Versioned copies written in the same "transaction" as the record, keyed `kind id version`. */
  history = new Map<string, unknown>();
  /** Allocate a version and commit history + pointer, forward-only like the real store. */
  private commit(kind: string, id: string, record: unknown): string {
    const version = newRecordIdAfter(this.registryVersion);
    if (!(version > this.registryVersion)) throw new Error('registry pointer would move backwards');
    const key = `${kind} ${id} ${version}`;
    if (this.history.has(key)) throw new Error(`history already has ${key}`);
    this.history.set(key, structuredClone(record)); // history is immutable: never the caller's object
    this.registryVersion = version;
    return version;
  }
  /** The real store's condition: still the version we read, still the client it was created with. */
  private unchangedSince(r: CollectorRecord, notDeleting = false) {
    const stored = this.collectors.get(r.collectorId);
    if (!stored || stored.registryVersion !== r.registryVersion || stored.clientId !== r.clientId)
      throw new ConcurrentUpdateError();
    if (notDeleting && stored.deleting) throw new ConcurrentUpdateError();
  }

  async getSource(id: string) {
    return structuredClone(this.sources.get(id));
  }
  async putSource(r: SourceRecord) {
    r.registryVersion = this.commit('source', r.sourceId, { ...r, registryVersion: 'next' });
    this.history.set(`source ${r.sourceId} ${r.registryVersion}`, structuredClone(r));
    this.sources.set(r.sourceId, structuredClone(r));
    return r.registryVersion;
  }
  async listSources() {
    return structuredClone([...this.sources.values()]);
  }
  async getCollector(id: string) {
    return structuredClone(this.collectors.get(id));
  }
  async getCollectorByClientId(clientId: string) {
    const c = [...this.collectors.values()].find((x) => x.clientId === clientId);
    return c?.clientId === clientId ? c : undefined;
  }
  async createCollector(r: CollectorRecord) {
    if (
      this.collectors.has(r.collectorId) ||
      [...this.collectors.values()].some((c) => c.clientId === r.clientId)
    ) {
      throw new CollectorExistsError();
    }
    r.registryVersion = this.commitCollector(r);
    return r.registryVersion;
  }
  async putCollector(r: CollectorRecord) {
    this.unchangedSince(r, true);
    r.registryVersion = this.commitCollector(r);
    return r.registryVersion;
  }
  /** Commit the record with the version it is committed under, as the real store does. */
  private commitCollector(r: CollectorRecord): string {
    const v = this.commit('collector', r.collectorId, r);
    const committed = { ...r, registryVersion: v };
    this.history.set(`collector ${r.collectorId} ${v}`, structuredClone(committed));
    this.collectors.set(r.collectorId, committed);
    return v;
  }
  async deleteCollector(r: CollectorRecord) {
    this.unchangedSince(r);
    const v = this.commit('collector', r.collectorId, { deleted: true, record: r });
    this.collectors.delete(r.collectorId);
    return v;
  }
  async listCollectors() {
    return structuredClone([...this.collectors.values()]);
  }
  async getActiveSchema(): Promise<ActiveSchema | undefined> {
    const last = this.schemas[this.schemas.length - 1];
    return last ? { ...last, compiled: compileSchema(last.document) } : undefined;
  }
  async putSchema(document: unknown, activatedAt: string) {
    const version = this.schemas.length + 1;
    this.schemas.push({ version, activatedAt, document });
    return version;
  }
  async getRegistryVersion() {
    return this.registryVersion;
  }
  async touchSource(sourceId: string, at: string, ok: boolean) {
    this.touches.push({ sourceId, at, ok });
  }
}

export class FakeObservationStore implements ObservationStore {
  items = new Map<
    string,
    { observation: NormalizedObservation; instance: string; archivePending: string }
  >();
  receipts: BatchReceipt[] = [];
  failNext = false;
  async putObservation(
    observation: NormalizedObservation,
    housekeeping: ArchiveHousekeeping,
  ): Promise<PutObservationResult> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('simulated DynamoDB failure');
    }
    const key = `${observation.sourceId} ${observation.observationId}`;
    if (this.items.has(key)) return 'duplicate';
    this.items.set(key, { observation, ...housekeeping });
    return 'created';
  }
  async getObservation(sourceId: string, observationId: string) {
    return this.items.get(`${sourceId} ${observationId}`)?.observation;
  }
  async putBatchReceipt(receipt: BatchReceipt) {
    this.receipts.push(receipt);
  }
}

export class FakeEvidenceStore implements EvidenceStore {
  raw: { sourceId: string; requestId: string; bytes: number }[] = [];
  observations: NormalizedObservation[] = [];
  failArchiveNext = false;
  async putRaw(sourceId: string, _receivedAt: string, requestId: string, body: Buffer) {
    this.raw.push({ sourceId, requestId, bytes: body.byteLength });
  }
  async putObservation(o: NormalizedObservation) {
    if (this.failArchiveNext) {
      this.failArchiveNext = false;
      throw new Error('simulated S3 failure');
    }
    // Write-once: keep the first copy, like IfNoneMatch on S3.
    if (
      !this.observations.some(
        (x) => x.sourceId === o.sourceId && x.observationId === o.observationId,
      )
    ) {
      this.observations.push(o);
    }
  }
}

export class FakeIdentity implements CollectorIdentity {
  created: string[] = [];
  deleted: string[] = [];
  async createClient(collectorId: string): Promise<CollectorCredentials> {
    this.created.push(collectorId);
    return { clientId: `client-${collectorId}`, clientSecret: `secret-${collectorId}` };
  }
  async deleteClient(clientId: string) {
    this.deleted.push(clientId);
  }
}

export const silentLog: Logger = {
  child: () => silentLog,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
