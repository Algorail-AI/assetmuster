/**
 * An in-memory processing store with the same transactional semantics as the DynamoDB store:
 * every plan's conditions are checked first, then all of its writes apply, or none do. Hooks let
 * a test run something just before a commit (a racing worker) or lose a response after it.
 */
import { ChangeLogCollision } from '../src/processing/change-log.js';
import {
  compileSchema,
  type CompiledSchema,
  type InventorySchemaInput,
  type NormalizedObservation,
} from '@muster/shared';
import type { IndexItem } from '../src/field-index.js';
import { evidenceKeys } from '../src/keys.js';
import { occurrenceArchiveBody } from '../src/occurrence.js';
import { processingKeys, type OccurrenceId, type ViewPart } from '../src/processing/keys.js';
import type { Head, HolderRecord, PendingMarker, SourceView } from '../src/processing/model.js';
import type {
  DecisionCommit,
  DecisionSnapshot,
  FrozenSchema,
  MergeCommit,
  ProcessingStore,
  RawObservationItem,
} from '../src/processing/ports.js';
import { emptyView } from '../src/processing/views.js';
import type { SourceRecord } from '../src/store/types.js';

const occKey = (o: OccurrenceId) => `${o.sourceId}|${o.observationId}|${o.instance}`;

interface DecisionItem {
  decision: unknown;
  archivePending?: string;
  archivedAt?: string;
  ttl?: number;
}

export class FakeProcessingStore implements ProcessingStore {
  observations = new Map<string, RawObservationItem>();
  /** To-dos by occurrence, with their receivedAt. */
  todos = new Map<string, string>();
  decisions = new Map<string, DecisionItem>();
  heads = new Map<string, Head & { projectPendingAt?: string; projectPendingShard?: string }>();
  ledger = new Map<string, Record<string, unknown>>();
  pending = new Map<string, Map<number, PendingMarker>>();
  claims = new Map<string, HolderRecord & { version: number }>();
  guards = new Map<string, number>();
  lookups = new Map<string, Map<string, HolderRecord>>();
  typeListings = new Map<string, Set<string>>();
  views = new Map<string, Map<string, Record<ViewPart, { version: number; body: unknown }>>>();
  current = new Map<string, Record<string, unknown>>();
  /** Field-index entries by `pk|sk`. */
  fieldIndex = new Map<string, IndexItem>();
  /** Change-log parts, by `pk|sk` (change-log.ts). */
  changes = new Map<string, Record<string, unknown> & { pk: string; sk: string }>();
  reviews = new Map<string, Record<string, unknown>>();
  decisionObjects = new Map<string, string>();
  /** Occurrence archive objects (observations/…), written by `ingest` as ingestion does. */
  objects = new Map<string, string>();
  schemas = new Map<string, FrozenSchema>();
  registrations = new Map<string, SourceRecord>();
  pointers?: { schemaRevision: string; registryVersion: string };

  /** Runs before each decision commit is checked; a racing worker can act here. */
  beforeCommit?: (c: DecisionCommit) => Promise<void> | void;
  /** When set, the next decision commit applies and then throws, like a lost response. */
  loseNextResponse = false;
  commits = 0;
  cancellations = 0;

  // ----- seeding helpers

  addSchema(revision: number, doc: InventorySchemaInput): CompiledSchema {
    const compiled = compileSchema(doc);
    this.schemas.set(String(revision), {
      revision: String(revision),
      schemaVersion: String(doc.schemaVersion),
      compiled,
    });
    return compiled;
  }

  /** Ingestion's writes: the hot observation item and its to-do. */
  ingest(obs: NormalizedObservation, instance: string, hotUntil = 1_900_000_000): OccurrenceId {
    this.observations.set(`${obs.sourceId}|${obs.observationId}`, {
      observation: structuredClone(obs),
      receivedAt: obs.receivedAt,
      instance,
      hotUntil,
    });
    const occ = { sourceId: obs.sourceId, observationId: obs.observationId, instance };
    this.todos.set(occKey(occ), obs.receivedAt);
    // INV-D7: the occurrence object exists once the occurrence is acknowledged.
    this.objects.set(
      evidenceKeys.occurrence(obs.sourceId, obs.receivedAt, obs.observationId, instance),
      occurrenceArchiveBody({ observation: obs, instance, receivedAt: obs.receivedAt, hotUntil }),
    );
    return occ;
  }

  // ----- reads

  async getClaim(idPk: string) {
    const c = this.claims.get(idPk);
    return c ? structuredClone(c) : undefined;
  }
  async getGuard(idPk: string) {
    return this.guards.get(idPk) ?? 0;
  }
  async probeHolders(idPk: string, limit: number) {
    const m = this.lookups.get(idPk);
    if (!m) return [];
    return [...m.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .slice(0, limit)
      .map(([, h]) => structuredClone(h));
  }
  async getHead(assetId: string) {
    const h = this.heads.get(assetId);
    if (!h) return undefined;
    const head: Partial<typeof h> = structuredClone(h);
    delete head.projectPendingAt;
    delete head.projectPendingShard;
    return { ...(head as Head), sources: [...h.sources].sort() };
  }
  async getObservationItem(o: OccurrenceId) {
    const it = this.observations.get(`${o.sourceId}|${o.observationId}`);
    return it ? structuredClone(it) : undefined;
  }
  async getSchemaRevision(revision: string) {
    return this.schemas.get(revision);
  }
  async readObject(key: string) {
    const body = this.decisionObjects.get(key) ?? this.objects.get(key);
    return body === undefined ? { kind: 'missing' as const } : { kind: 'found' as const, body };
  }

  // ----- the decision transaction

  async commitDecision(c: DecisionCommit): Promise<'committed' | 'cancelled'> {
    await this.beforeCommit?.(c);
    const o = c.occurrence;
    const k = occKey(o);
    const ok = (() => {
      if (!this.todos.has(k) || this.decisions.has(k)) return false;
      if (c.assigned) {
        const a = c.assigned;
        const head = this.heads.get(a.assetId);
        if (a.newAsset ? head : !head || head.assignGen !== a.readAssignGen) return false;
        for (const cl of a.claims) {
          const cur = this.claims.get(cl.idPk);
          if (
            cl.action === 'put'
              ? cur
              : !cur || cur.assetId !== a.assetId || cur.version !== cl.readVersion
          )
            return false;
        }
        for (const lk of a.lookups) {
          const has = this.lookups.get(lk.idPk)?.has(a.assetId) ?? false;
          if (lk.action === 'put' && has) return false;
          if (lk.action === 'update' && !has) return false;
          if (lk.guard !== 'none' && (this.guards.get(lk.idPk) ?? 0) !== lk.guardRead) return false;
        }
      }
      if (c.parked) {
        const p = c.parked;
        if (this.reviews.has(`${p.review.pk}|${p.review.sk}`)) return false;
        for (const g of p.guardChecks)
          if ((this.guards.get(g.idPk) ?? 0) !== g.generation) return false;
        for (const cl of p.claimChecks)
          if (this.claims.get(cl.idPk)?.version !== cl.version) return false;
        for (const h of p.headChecks)
          if (this.heads.get(h.assetId)?.assignGen !== h.assignGen) return false;
      }
      return true;
    })();
    if (!ok) {
      this.cancellations++;
      return 'cancelled';
    }
    this.commits++;
    const d = c.decision;
    this.todos.delete(k);
    this.decisions.set(k, { decision: structuredClone(d), archivePending: c.archiveShard });
    if (c.assigned) {
      const a = c.assigned;
      const gen = a.readAssignGen + 1;
      if (a.newAsset) {
        this.heads.set(a.assetId, {
          assetId: a.assetId,
          assetType: a.assetType,
          headShard: a.headShard,
          sources: [o.sourceId],
          assignGen: 1,
          foldedGen: 0,
          viewsVersion: 0,
          mergeGen: 0,
          projectPendingShard: a.projectPendingShard,
          projectPendingAt: d.decidedAt,
        });
        const list = this.typeListings.get(a.assetType) ?? new Set();
        list.add(a.assetId);
        this.typeListings.set(a.assetType, list);
      } else {
        const h = this.heads.get(a.assetId)!;
        h.assignGen = gen;
        h.projectPendingShard = a.projectPendingShard;
        h.projectPendingAt ??= d.decidedAt;
        if (a.sourceIsNew && !h.sources.includes(o.sourceId)) h.sources.push(o.sourceId);
      }
      const ref = { ...o, receivedAt: d.receivedAt, observedAt: d.observedAt };
      this.ledger.set(`${a.assetId}|${a.ledgerSk}`, { gen, occurrence: ref });
      const markers = this.pending.get(a.assetId) ?? new Map();
      markers.set(gen, { gen, sourceId: o.sourceId, occurrence: ref });
      this.pending.set(a.assetId, markers);
      for (const cl of a.claims) {
        if (cl.action === 'check') continue;
        const prev = this.claims.get(cl.idPk);
        this.claims.set(cl.idPk, {
          assetId: a.assetId,
          version: (prev?.version ?? 0) + 1,
          raws: cl.raws,
          ...(cl.rawOverflow ? { rawOverflow: true as const } : {}),
        });
      }
      for (const lk of a.lookups) {
        if (lk.action !== 'none') {
          const m = this.lookups.get(lk.idPk) ?? new Map();
          m.set(a.assetId, {
            assetId: a.assetId,
            raws: lk.raws,
            ...(lk.rawOverflow ? { rawOverflow: true as const } : {}),
          });
          this.lookups.set(lk.idPk, m);
        }
        if (lk.guard === 'bump') this.guards.set(lk.idPk, lk.guardRead + 1);
      }
    }
    if (c.parked) {
      this.reviews.set(`${c.parked.review.pk}|${c.parked.review.sk}`, {
        reviewId: c.parked.review.reviewId,
        status: 'open',
        occurrence: o,
      });
    }
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw new Error('simulated lost response');
    }
    return 'committed';
  }

  async snapshot(o: OccurrenceId): Promise<DecisionSnapshot> {
    const d = this.decisions.get(occKey(o));
    return {
      ...(d ? { decision: structuredClone(d.decision) } : {}),
      todo: this.todos.has(occKey(o)),
      ...(this.todos.has(occKey(o)) ? { todoReceivedAt: this.todos.get(occKey(o))! } : {}),
    };
  }
  async reviewExists(key: { pk: string; sk: string }) {
    // Like DynamoDB, refuse a key carrying anything but its key attributes: callers must not rely
    // on the store stripping them.
    if (Object.keys(key).some((k) => k !== 'pk' && k !== 'sk'))
      throw new Error('The provided key element does not match the schema');
    return this.reviews.has(`${key.pk}|${key.sk}`);
  }
  async deleteTodoGivenDecision(o: OccurrenceId) {
    if (!this.decisions.has(occKey(o)) || !this.todos.has(occKey(o))) return 'cancelled' as const;
    this.todos.delete(occKey(o));
    return 'deleted' as const;
  }

  // ----- decision archive

  async putDecisionObject(
    key: string,
    body: string,
  ): Promise<'written' | 'exists' | 'conflict' | 'forbidden'> {
    if (this.decisionObjects.has(key)) return 'exists' as const;
    this.decisionObjects.set(key, body);
    return 'written' as const;
  }
  async readDecisionObject(key: string) {
    const body = this.decisionObjects.get(key);
    return body === undefined ? { kind: 'missing' as const } : { kind: 'found' as const, body };
  }
  async markDecisionArchived(o: OccurrenceId, shard: string, hotUntil: number, archivedAt: string) {
    const d = this.decisions.get(occKey(o));
    if (!d || d.archivedAt || d.archivePending !== shard) return 'conditionFailed' as const;
    d.archivedAt = archivedAt;
    d.ttl = hotUntil;
    delete d.archivePending;
    return 'marked' as const;
  }
  async decisionArchived(o: OccurrenceId) {
    return !!this.decisions.get(occKey(o))?.archivedAt;
  }
  async getDecisionForArchive(o: OccurrenceId) {
    const d = this.decisions.get(occKey(o));
    if (!d) return undefined;
    return {
      decision: structuredClone(d.decision),
      ...(d.archivePending !== undefined ? { archivePending: d.archivePending } : {}),
      ...(d.archivedAt !== undefined ? { archivedAt: d.archivedAt } : {}),
    };
  }

  // ----- projection sweep

  async projectionPending(assetId: string) {
    const h = this.heads.get(assetId);
    if (!h) return 'absent' as const;
    return h.projectPendingAt !== undefined ? ('pending' as const) : ('clear' as const);
  }

  // ----- fold

  async queryPending(assetId: string, from: number, to: number) {
    return [...(this.pending.get(assetId)?.values() ?? [])]
      .filter((m) => m.gen >= from && m.gen <= to)
      .map((m) => structuredClone(m));
  }
  async getView(assetId: string, sourceId: string): Promise<SourceView> {
    const stored = this.views.get(assetId)?.get(sourceId);
    const view = emptyView(sourceId);
    if (!stored) return view;
    const v = structuredClone(stored);
    view.values = (v.VALUES?.body as SourceView['values']) ?? {};
    const origins = v.ORIGINS?.body as
      { origins: SourceView['origins']; latest?: string } | undefined;
    view.origins = origins?.origins ?? {};
    if (origins?.latest) view.latest = origins.latest;
    const art = v.ARTIFACTS?.body as SourceView['artifacts'] | undefined;
    if (art) view.artifacts = art;
    view.versions = {
      VALUES: v.VALUES?.version ?? 0,
      ORIGINS: v.ORIGINS?.version ?? 0,
      ARTIFACTS: v.ARTIFACTS?.version ?? 0,
    };
    return view;
  }
  viewWrites = 0;
  async getLookup(idPk: string, assetId: string) {
    const h = this.lookups.get(idPk)?.get(assetId);
    return h ? structuredClone(h) : undefined;
  }
  async writeView(assetId: string, view: SourceView, folded: number) {
    const parts: ViewPart[] = ['VALUES', 'ORIGINS', 'ARTIFACTS'];
    const head = this.heads.get(assetId);
    const byAsset = this.views.get(assetId) ?? new Map();
    const stored =
      byAsset.get(view.sourceId) ?? ({} as Record<ViewPart, { version: number; body: unknown }>);
    if (!head || head.foldedGen !== folded) return 'conflict' as const;
    for (const p of parts)
      if ((stored[p]?.version ?? 0) !== view.versions[p]) return 'conflict' as const;
    for (const p of parts) {
      const body =
        p === 'VALUES'
          ? view.values
          : p === 'ORIGINS'
            ? { origins: view.origins, ...(view.latest ? { latest: view.latest } : {}) }
            : view.artifacts;
      stored[p] = { version: view.versions[p] + 1, body: structuredClone(body) };
    }
    byAsset.set(view.sourceId, stored);
    this.views.set(assetId, byAsset);
    head.viewsVersion += 1;
    this.viewWrites++;
    return 'ok' as const;
  }
  async advanceFolded(assetId: string, from: number, to: number) {
    const head = this.heads.get(assetId);
    if (!head || head.foldedGen !== from || head.assignGen < to) return 'conflict' as const;
    head.foldedGen = to;
    return 'ok' as const;
  }
  async deleteMarkers(assetId: string, gens: number[]) {
    const head = this.heads.get(assetId);
    if (!head || head.foldedGen < Math.max(...gens)) return;
    for (const g of gens) this.pending.get(assetId)?.delete(g);
  }

  // ----- merge

  async getAllViews(assetId: string) {
    return Promise.all(
      [...(this.views.get(assetId)?.keys() ?? [])].map((s) => this.getView(assetId, s)),
    );
  }
  async getPointers() {
    return this.pointers;
  }
  async getRegistration(sourceId: string, _registryVersion: string) {
    return this.registrations.get(sourceId);
  }
  async getCurrent(assetId: string) {
    const record = this.current.get(assetId);
    return record ? structuredClone(record) : undefined;
  }
  merges = 0;
  async commitMerge(m: MergeCommit) {
    const head = this.heads.get(m.assetId);
    if (
      !head ||
      head.mergeGen !== m.read.mergeGen ||
      head.viewsVersion !== m.read.viewsVersion ||
      head.assignGen !== m.read.assignGen ||
      head.foldedGen !== m.read.assignGen ||
      this.pointers?.schemaRevision !== m.pointers.schemaRevision ||
      this.pointers?.registryVersion !== m.pointers.registryVersion
    )
      return 'conflict' as const;
    // DynamoDB refuses a transaction that names one key twice, before applying any of it.
    const keys = [...m.index.delete, ...m.index.put].map((i) => `${i.pk}|${i.sk}`);
    if (new Set(keys).size !== keys.length) throw new Error('two operations on one item');
    for (const c of m.changes)
      if (this.changes.has(`${c.pk}|${c.sk}`))
        throw new ChangeLogCollision(m.assetId, m.read.mergeGen + 1);
    head.mergeGen += 1;
    head.mergedState = m.state;
    if (m.blocked) head.mergeBlocked = m.state;
    else delete head.mergeBlocked;
    delete head.projectPendingAt;
    delete head.projectPendingShard;
    this.current.set(m.assetId, structuredClone(m.current));
    for (const k of m.index.delete) this.fieldIndex.delete(`${k.pk}|${k.sk}`);
    for (const i of m.index.put) this.fieldIndex.set(`${i.pk}|${i.sk}`, structuredClone(i));
    for (const c of m.changes) this.changes.set(`${c.pk}|${c.sk}`, structuredClone(c));
    this.merges++;
    return 'ok' as const;
  }
}

export { processingKeys };
