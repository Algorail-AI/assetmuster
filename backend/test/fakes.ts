/** In-memory stand-ins for the store interfaces, so services are tested without AWS. */
import { compileSchema, type NormalizedObservation } from '@muster/shared';
import { newRecordId } from '../src/ids.js';
import { CollectorExistsError } from '../src/store/types.js';
import type { Logger } from '../src/logging.js';
import type {
  ActiveSchema,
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
    const version = newRecordId();
    if (!(version > this.registryVersion)) throw new Error('registry pointer would move backwards');
    const key = `${kind} ${id} ${version}`;
    if (this.history.has(key)) throw new Error(`history already has ${key}`);
    this.history.set(key, record);
    this.registryVersion = version;
    return version;
  }

  async getSource(id: string) {
    return this.sources.get(id);
  }
  async putSource(r: SourceRecord) {
    r.registryVersion = this.commit('source', r.sourceId, r);
    this.sources.set(r.sourceId, r);
    return r.registryVersion;
  }
  async listSources() {
    return [...this.sources.values()];
  }
  async getCollector(id: string) {
    return this.collectors.get(id);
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
    r.registryVersion = this.commit('collector', r.collectorId, r);
    this.collectors.set(r.collectorId, r);
    return r.registryVersion;
  }
  async putCollector(r: CollectorRecord) {
    if (!this.collectors.has(r.collectorId)) throw new Error('collector does not exist');
    r.registryVersion = this.commit('collector', r.collectorId, r);
    this.collectors.set(r.collectorId, r);
    return r.registryVersion;
  }
  async deleteCollector(r: CollectorRecord) {
    const v = this.commit('collector', r.collectorId, { deleted: true, record: r });
    this.collectors.delete(r.collectorId);
    return v;
  }
  async listCollectors() {
    return [...this.collectors.values()];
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
  items = new Map<string, { observation: NormalizedObservation; ttl: number }>();
  receipts: BatchReceipt[] = [];
  failNext = false;
  async putObservation(
    observation: NormalizedObservation,
    ttl: number,
  ): Promise<PutObservationResult> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('simulated DynamoDB failure');
    }
    const key = `${observation.sourceId} ${observation.observationId}`;
    if (this.items.has(key)) return 'duplicate';
    this.items.set(key, { observation, ttl });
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
