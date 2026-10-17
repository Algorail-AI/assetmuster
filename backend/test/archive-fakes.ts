/**
 * Scripted stand-ins for the archiver's table and S3, with hooks to inject a crash or a race at
 * each step, so every failure point in ADR-0011's verification list can be exercised.
 */
import type { NormalizedObservation } from '@muster/shared';
import { evidenceKeys } from '../src/keys.js';
import { occurrenceArchiveBody } from '../src/occurrence.js';
import type {
  ArchiveEvidence,
  ArchiveItem,
  ArchiveObservationStore,
  ArchiveRead,
  ArchiveWrite,
  ItemKey,
  PendingPage,
  SweepCheckpoint,
  SweepCheckpointStore,
} from '../src/store/types.js';

export interface TableItem {
  receivedAt: string;
  observation: NormalizedObservation;
  instance?: string;
  hotUntil?: number;
  archivePending?: string;
  archivedAt?: string;
  ttl?: number;
}

const id = (k: ItemKey) => `${k.pk}|${k.sk}`;

export function observation(n: number, receivedAt = '2026-09-01T00:00:00.000Z') {
  const o: NormalizedObservation = {
    sourceId: 'example-cmdb',
    observationId: `obs-${String(n).padStart(4, '0')}`,
    observedAt: receivedAt,
    receivedAt,
    assetType: 'virtual_machine',
    observationMode: 'snapshot',
    scope: ['hostname'],
    identifiers: [],
    attributes: { hostname: `host-${n}.example.com`, cpu_count: 2 },
    artifacts: [],
    schemaVersion: '1',
    schemaRevision: '1',
    sourceRegistryVersion: '01J00000000000000000000000',
  };
  return o;
}

/** The version-2 archive object (key and canonical body) for an occurrence of `o`. */
export function archiveObject(o: NormalizedObservation, instance: string, hotUntil: number) {
  return {
    key: evidenceKeys.occurrence(o.sourceId, o.receivedAt, o.observationId, instance),
    body: occurrenceArchiveBody({ observation: o, instance, receivedAt: o.receivedAt, hotUntil }),
  };
}

/** Frozen hot window used by the archive tests: 400 days after receipt. */
export const hotUntilFor = (o: NormalizedObservation) =>
  Date.parse(o.receivedAt) / 1000 + 400 * 86_400;

export const keyOf = (o: NormalizedObservation): ItemKey => ({
  pk: `SRC#${o.sourceId}`,
  sk: `OBS#${o.observationId}`,
});

export class FakeArchiveTable implements ArchiveObservationStore {
  items = new Map<string, TableItem>();
  /** Keys whose index entry has not propagated yet (GSIs are eventually consistent). */
  notYetIndexed = new Set<string>();
  marks = 0;
  /** Runs before the conditional update; throw to simulate a crash, or mutate to race. */
  beforeMark?: (key: ItemKey) => void | Promise<void>;
  /** Runs once after each read; used to change the item between steps. */
  afterRead?: (key: ItemKey) => void | Promise<void>;
  failList?: (shard: string) => boolean;

  put(o: NormalizedObservation, extra: Partial<TableItem> = {}): ItemKey {
    const key = keyOf(o);
    this.items.set(id(key), {
      receivedAt: o.receivedAt,
      observation: structuredClone(o),
      ...extra,
    });
    return key;
  }
  get(key: ItemKey) {
    return this.items.get(id(key));
  }

  async getForArchive(key: ItemKey): Promise<ArchiveItem | undefined> {
    const it = this.items.get(id(key));
    const out = it
      ? {
          key,
          receivedAt: it.receivedAt,
          observation: structuredClone(it.observation),
          ...(it.instance ? { instance: it.instance } : {}),
          ...(it.hotUntil !== undefined ? { hotUntil: it.hotUntil } : {}),
          ...(it.archivedAt ? { archivedAt: it.archivedAt } : {}),
        }
      : undefined;
    await this.afterRead?.(key);
    return out;
  }

  async markArchived(key: ItemKey, instance: string, expiry: number, archivedAt: string) {
    await this.beforeMark?.(key);
    const it = this.items.get(id(key));
    if (!it || it.instance !== instance || it.archivedAt) return 'conditionFailed' as const;
    it.ttl = expiry;
    it.archivedAt = archivedAt;
    delete it.archivePending;
    this.marks++;
    return 'marked' as const;
  }

  private pending(shard: string) {
    return [...this.items.entries()]
      .filter(([k, it]) => it.archivePending === shard && !this.notYetIndexed.has(k))
      .map(([k, it]) => ({ k, it }))
      .sort((a, b) => (a.it.receivedAt + a.k < b.it.receivedAt + b.k ? -1 : 1));
  }

  async listPending(
    shard: string,
    cutoff: string,
    limit: number,
    startKey?: Record<string, unknown>,
  ): Promise<PendingPage> {
    if (this.failList?.(shard)) throw new Error('simulated query failure');
    const after = startKey ? String(startKey.receivedAt) + String(startKey.id) : '';
    const rows = this.pending(shard).filter(
      ({ k, it }) => it.receivedAt < cutoff && it.receivedAt + k > after,
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const entries = page.map(({ k, it }) => {
      const [pk, sk] = k.split('|') as [string, string];
      return {
        key: { pk, sk },
        receivedAt: it.receivedAt,
        ...(it.instance ? { instance: it.instance } : {}),
      };
    });
    // Like DynamoDB, a full page returns a resume key even if nothing follows it.
    return {
      entries,
      ...(page.length === limit && last
        ? { next: { receivedAt: last.it.receivedAt, id: last.k } }
        : {}),
    };
  }

  resumeAfter(_shard: string, entry: { key: ItemKey; receivedAt: string }) {
    return { receivedAt: entry.receivedAt, id: `${entry.key.pk}|${entry.key.sk}` };
  }

  async oldestPending(shard: string) {
    return this.pending(shard)[0]?.it.receivedAt;
  }
  /** Simulate a count that runs out of time. */
  countRunsOut = false;
  async countPending(shard: string) {
    return { count: this.pending(shard).length, complete: !this.countRunsOut };
  }
}

type ReadOverride = ArchiveRead | Error;
type WriteOverride = ArchiveWrite | Error | ((key: string, body: string) => ArchiveWrite);

export class FakeArchiveS3 implements ArchiveEvidence {
  objects = new Map<string, string>();
  reads = 0;
  writes = 0;
  /** Queued results that replace the next reads/writes, in order. */
  readScript: ReadOverride[] = [];
  writeScript: WriteOverride[] = [];

  async readObservation(objectKey: string): Promise<ArchiveRead> {
    this.reads++;
    const o = this.readScript.shift();
    if (o instanceof Error) throw o;
    if (o) return o;
    const body = this.objects.get(objectKey);
    return body === undefined ? { kind: 'missing' } : { kind: 'found', body };
  }

  async writeObservationOnce(objectKey: string, body: string): Promise<ArchiveWrite> {
    this.writes++;
    const o = this.writeScript.shift();
    if (o instanceof Error) throw o;
    if (typeof o === 'function') return o(objectKey, body);
    if (o) return o;
    if (this.objects.has(objectKey)) return 'exists';
    this.objects.set(objectKey, body);
    return 'written';
  }
}

export class FakeCheckpoints implements SweepCheckpointStore {
  saved = new Map<string, SweepCheckpoint>();
  startShard = 0;
  async getStartShard() {
    return this.startShard;
  }
  async putStartShard(i: number) {
    this.startShard = i;
  }
  async getCheckpoint(shard: string) {
    return structuredClone(this.saved.get(shard));
  }
  async putCheckpoint(shard: string, c: SweepCheckpoint) {
    this.saved.set(shard, structuredClone(c));
  }
}
