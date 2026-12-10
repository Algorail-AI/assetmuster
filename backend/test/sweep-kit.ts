/**
 * Shared fixtures for the decision-archive and projection sweep tests: the example schema, a
 * recording logger, report ingestion, and the two indexes read from the fake store as it stands,
 * so an archive or a merge leaves its index at once. `extra` entries model an index that lags
 * behind the table, or keys that are not the shard's kind.
 */
import { readFileSync } from 'node:fs';
import {
  parseConfigText,
  validateObservation,
  type CompiledSchema,
  type InventorySchemaInput,
  type NormalizedObservation,
} from '@muster/shared';
import type { Logger } from '../src/logging.js';
import { processingKeys, type OccurrenceId } from '../src/processing/keys.js';
import type { Decision } from '../src/processing/model.js';
import type { ProjectPendingIndex } from '../src/processing/project-pending-index.js';
import type { PendingEntry, SourceRecord } from '../src/store/types.js';
import type { ShardIndex } from '../src/sweep.js';
import { FakeProcessingStore } from './processing-fakes.js';

export const SCHEMA = parseConfigText(
  readFileSync(new URL('../../config/example-schema.yaml', import.meta.url), 'utf8'),
) as InventorySchemaInput;
export const REGISTRY = '01J00000000000000000000000';
export const MIN = 60_000;

export const source = (sourceId: string): SourceRecord => ({
  sourceId,
  displayName: sourceId,
  enabled: true,
  defaultObservationMode: 'snapshot',
  allowedAssetTypes: [],
  allowedFields: [],
  authoritativeFields: [],
  defaultPriority: 100,
  registryVersion: REGISTRY,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

export const occKey = (o: OccurrenceId) => `${o.sourceId}|${o.observationId}|${o.instance}`;

/** A logger that keeps what it is given. */
export function recordingLog() {
  const lines: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
  const make = (bound: Record<string, unknown>): Logger => ({
    child: (f) => make({ ...bound, ...f }),
    debug: (msg, f) => void lines.push({ level: 'debug', msg, fields: { ...bound, ...f } }),
    info: (msg, f) => void lines.push({ level: 'info', msg, fields: { ...bound, ...f } }),
    warn: (msg, f) => void lines.push({ level: 'warn', msg, fields: { ...bound, ...f } }),
    error: (msg, f) => void lines.push({ level: 'error', msg, fields: { ...bound, ...f } }),
  });
  return { log: make({}), lines };
}

/** A store with the example schema and two sources, and a clock tests move by hand. */
export function world() {
  const store = new FakeProcessingStore();
  const compiled: CompiledSchema = store.addSchema(1, SCHEMA);
  store.pointers = { schemaRevision: '1', registryVersion: REGISTRY };
  for (const s of ['cmdb', 'hv']) store.registrations.set(s, source(s));
  let seq = 0;
  const w = {
    store,
    clock: Date.parse('2026-10-17T12:00:00.000Z'),
    now: () => new Date(w.clock),
    /** Ingest one report received `ageMs` before the clock; `vm` names its asset. */
    ingest(ageMs: number, vm = `vm-${++seq}`, deviceName = `web-${seq}`): OccurrenceId {
      const n = ++seq;
      const receivedAt = new Date(w.clock - ageMs).toISOString();
      const v = validateObservation(
        compiled,
        source('cmdb'),
        {
          sourceId: 'cmdb',
          observationId: `obs-${n}`,
          observedAt: receivedAt,
          assetType: 'virtual-system',
          identifiers: { 'vm-id': vm },
          attributes: { deviceName, hypervisor: 'hv-a', cpuCount: 2 },
        },
        { receivedAt, schemaRevision: '1' },
      );
      if (!v.ok) throw new Error(JSON.stringify(v.problems));
      return store.ingest(
        v.observation as NormalizedObservation,
        // A well-formed ULID, as ingest mints: the sweeps log an occurrence's parts only then.
        `01JKNST${String(n).padStart(19, '0')}`,
      );
    },
    decisionOf: (o: OccurrenceId) =>
      store.decisions.get(occKey(o))?.decision as Decision | undefined,
  };
  return w;
}

const byOrder = (e: PendingEntry) => `${e.receivedAt}\u0000${e.key.pk}\u0000${e.key.sk}`;

function page(all: PendingEntry[], cutoff: string, limit: number, start?: Record<string, unknown>) {
  let rows = all.filter((e) => e.receivedAt < cutoff).sort((a, b) => cmp(byOrder(a), byOrder(b)));
  if (start) {
    const after = `${String(start.at)}\u0000${String(start.pk)}\u0000${String(start.sk)}`;
    rows = rows.filter((e) => byOrder(e) > after);
  }
  const entries = rows.slice(0, limit);
  const last = entries.at(-1);
  return {
    entries,
    ...(rows.length > limit && last
      ? { next: { at: last.receivedAt, pk: last.key.pk, sk: last.key.sk } }
      : {}),
  };
}
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The `D` shards of `byArchivePending`: decisions still carrying `archivePending`. */
export class FakeDecisionIndex implements ShardIndex {
  extra: (PendingEntry & { shard: string })[] = [];
  failQueries = 0;
  queries = 0;
  constructor(private readonly store: FakeProcessingStore) {}

  entries(shard: string): PendingEntry[] {
    const out: PendingEntry[] = this.extra.filter((e) => e.shard === shard);
    for (const item of this.store.decisions.values()) {
      if (item.archivePending !== shard) continue;
      const d = item.decision as Decision;
      out.push({ key: processingKeys.decision(d), receivedAt: d.receivedAt });
    }
    return out;
  }

  async listPending(shard: string, cutoff: string, limit: number, start?: Record<string, unknown>) {
    this.queries++;
    if (this.failQueries > 0) {
      this.failQueries--;
      throw new Error('index query refused');
    }
    return page(this.entries(shard), cutoff, limit, start);
  }

  resumeAfter(_shard: string, e: PendingEntry) {
    return { at: e.receivedAt, pk: e.key.pk, sk: e.key.sk };
  }
}

/** The `Q` shards of `byProjectPending`: heads carrying `projectPendingShard`. */
export class FakeProjectIndex implements ProjectPendingIndex {
  extra: (PendingEntry & { shard: string })[] = [];
  failOldest = false;
  constructor(private readonly store: FakeProcessingStore) {}

  entries(shard: string): PendingEntry[] {
    const out: PendingEntry[] = this.extra.filter((e) => e.shard === shard);
    for (const h of this.store.heads.values())
      if (h.projectPendingShard === shard && h.projectPendingAt !== undefined)
        out.push({ key: processingKeys.head(h.assetId), receivedAt: h.projectPendingAt });
    return out;
  }

  async listPending(shard: string, cutoff: string, limit: number, start?: Record<string, unknown>) {
    return page(this.entries(shard), cutoff, limit, start);
  }

  resumeAfter(_shard: string, e: PendingEntry) {
    return { at: e.receivedAt, pk: e.key.pk, sk: e.key.sk };
  }

  async oldestPending(shard: string) {
    if (this.failOldest) throw new Error('oldest read refused');
    return this.entries(shard).sort((a, b) => cmp(byOrder(a), byOrder(b)))[0]?.receivedAt;
  }
}
