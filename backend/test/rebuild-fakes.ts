/**
 * An in-memory rebuild store over a FakeProcessingStore: the live tables and decision archives are
 * the processing fake's, occurrence archives and the target table are raw items here. Pages are
 * deliberately small, so every paging and checkpoint path runs. `inventoryItems` turns the
 * processing fake's state into the items the DynamoDB store would have written, so the two tables
 * can be compared as the smoke test compares the real ones.
 */
import { encodeKeyComponent, type CompiledSchema } from '@muster/shared';
import { observationKeys } from '../src/keys.js';
import { processingKeys, VIEW_PARTS, type OccurrenceId } from '../src/processing/keys.js';
import { OWNER_KEY, type Owner } from '../src/rebuild/claim.js';
import type { HolderRecord, SourceView } from '../src/processing/model.js';
import { byteCompare } from '../src/processing/resolve.js';
import { viewItem } from '../src/processing/store.js';
import { emptyView } from '../src/processing/views.js';
import type { Item } from '../src/rebuild/compare.js';
import type {
  Cursor,
  LedgerEntry,
  RebuildHead,
  RebuildPublish,
  RebuildStore,
  RestoreItem,
  RestoreStore,
  ScannedItem,
} from '../src/rebuild/ports.js';
import {
  ownerOf,
  rebuildStep as step,
  type RebuildDeps,
  type RebuildRequest,
} from '../src/rebuild/run.js';
import { TableProof, type ProofRun } from '../src/rebuild/proof.js';
import type { FakeProcessingStore } from './processing-fakes.js';

/** The proof of a table small enough to hold (rebuild/proof.ts). */
export function tableProblems(items: Item[], run: ProofRun, schema: CompiledSchema) {
  const heads = items.filter((i) => i.pk.startsWith('ASSET#') && i.sk === 'HEAD').map((i) => i.pk);
  const proof = new TableProof(run, schema, new Set(heads));
  proof.add(items);
  return proof.finish();
}

/** The claim the tests' one caller holds (rebuild/claim.ts). */
export const CLAIM = {
  token: 'a1'.repeat(16),
  targetTableId: '11111111-2222-3333-4444-555555555555',
};
/** One invocation by that caller, unless the request carries another claim. */
export const rebuildStep = (d: RebuildDeps, req: RebuildRequest) =>
  step(d, { claim: CLAIM, ...req });

const k = (key: { pk: string; sk: string }) => `${key.pk}\u0000${key.sk}`;
const byKey = (a: { pk: string; sk: string }, b: { pk: string; sk: string }) =>
  byteCompare(a.pk, b.pk) || byteCompare(a.sk, b.sk);

/** Page a sorted list after a `{pk, sk}` cursor. */
function page<T extends { pk: string; sk: string }>(all: T[], size: number, cursor?: Cursor) {
  const sorted = [...all].sort(byKey);
  const start = cursor
    ? sorted.findIndex((i) => byKey(i, cursor as { pk: string; sk: string }) > 0)
    : 0;
  const from = start === -1 ? sorted.length : start;
  const items = sorted.slice(from, from + size);
  const more = from + size < sorted.length;
  return { items, ...(more ? { cursor: { pk: items.at(-1)!.pk, sk: items.at(-1)!.sk } } : {}) };
}

const occOf = (key: string): OccurrenceId => {
  const [sourceId, observationId, instance] = key.split('|') as [string, string, string];
  return { sourceId, observationId, instance };
};

export class FakeRebuildStore implements RebuildStore {
  /** Occurrence archive objects (observations/…) and anything else not a decision archive. */
  objects = new Map<string, string>();
  /** Keys whose bytes are not UTF-8. */
  invalidObjects = new Set<string>();
  target = new Map<string, Item>();
  runs = new Map<string, Record<string, unknown>>();
  activatedAt = new Map<number, string>([[1, '2026-09-01T00:00:00.000Z']]);
  /** When set, the next publish applies and then throws, like a lost response. */
  loseNextPublish = false;
  pageSize = 3;

  constructor(readonly src: FakeProcessingStore) {}

  // ----- Observations table

  async scanObservations(cursor?: Cursor, segment?: { segment: number; of: number }) {
    let all: ScannedItem[] = [];
    for (const it of this.src.observations.values()) {
      const o = it.observation as { sourceId: string; observationId: string };
      all.push({
        ...observationKeys.observation(o.sourceId, o.observationId),
        instance: it.instance,
        receivedAt: it.receivedAt,
      });
    }
    for (const [t, receivedAt] of this.src.todos) {
      const o = occOf(t);
      all.push({ ...observationKeys.todo(o.sourceId, o.observationId, o.instance), receivedAt });
    }
    for (const [key, d] of this.src.decisions) {
      const dec = d.decision as { receivedAt: string };
      all.push({
        ...processingKeys.decision(occOf(key)),
        receivedAt: dec.receivedAt,
        decision: structuredClone(d.decision),
      });
    }
    // A parallel scan's segment: a fixed partition of the items, by key.
    if (segment && segment.of > 1)
      all = all.filter((i) => ownerOf(k(i), segment.of) === segment.segment);
    return page(all, this.pageSize, cursor);
  }

  async getObservationItem(o: OccurrenceId) {
    return this.src.getObservationItem(o);
  }

  async decisionItemExists(key: { pk: string; sk: string }) {
    for (const d of this.src.decisions.keys())
      if (k(processingKeys.decision(occOf(d))) === k(key)) return true;
    return false;
  }

  // ----- Evidence bucket

  async listDecisionKeys(startAfter: string | undefined, max: number) {
    const keys = [...this.src.decisionObjects.keys()]
      .filter((x) => x.startsWith('decisions/auto/'))
      .sort(byteCompare)
      .filter((x) => startAfter === undefined || byteCompare(x, startAfter) > 0);
    const size = Math.min(max, this.pageSize);
    return { keys: keys.slice(0, size), more: keys.length > size };
  }

  /** Every occurrence archive key, here and in the processing fake, in key order. */
  private occurrenceKeys(): string[] {
    const keys = new Set([...this.objects.keys(), ...this.src.objects.keys()]);
    return [...keys].filter((x) => x.startsWith('observations/')).sort(byteCompare);
  }

  async nextUnits(after: string | undefined, max: number) {
    const units = [
      ...new Set(this.occurrenceKeys().map((x) => x.split('/').slice(0, 3).join('/') + '/')),
    ].sort(byteCompare);
    return units.filter((u) => after === undefined || byteCompare(u, after) > 0).slice(0, max);
  }

  async listUnitKeys(unit: string, startAfter: string | undefined, max: number) {
    const keys = this.occurrenceKeys().filter(
      (x) => x.startsWith(unit) && (startAfter === undefined || byteCompare(x, startAfter) > 0),
    );
    const size = Math.min(max, this.pageSize);
    return { keys: keys.slice(0, size), more: keys.length > size };
  }

  async readObject(key: string): ReturnType<RebuildStore['readObject']> {
    if (this.invalidObjects.has(key)) return { kind: 'invalid' as const };
    const body =
      this.src.decisionObjects.get(key) ?? this.objects.get(key) ?? this.src.objects.get(key);
    return body === undefined ? { kind: 'missing' as const } : { kind: 'found' as const, body };
  }

  // ----- Control table

  async getSchemaRevision(revision: string) {
    return this.src.getSchemaRevision(revision);
  }
  async schemaActivatedAt(n: number) {
    return this.activatedAt.get(n);
  }
  async getPointers() {
    return this.src.getPointers();
  }
  async getRegistration(sourceId: string, registryVersion: string) {
    return this.src.getRegistration(sourceId, registryVersion);
  }
  async reviewExists(key: { pk: string; sk: string }) {
    return this.src.reviewExists({ pk: key.pk, sk: key.sk });
  }
  async listReviews(month: string, cursor?: Cursor) {
    const all = [...this.src.reviews.entries()]
      .map(([key, r]) => {
        const [pk, sk] = key.split('|') as [string, string];
        return { pk, sk, status: r.status, occurrence: r.occurrence };
      })
      .filter((r) => r.pk === `REVIEW#${month}`);
    return page(all, 2, cursor);
  }
  async getRun(runId: string) {
    const r = this.runs.get(runId);
    return r ? structuredClone(r) : undefined;
  }
  /** When set, the next claim or creation of a run applies and then throws, like a lost response. */
  loseNextClaim = false;
  /** Runs before a claim or creation is checked; a competing caller can act here. */
  beforeClaim?: () => void;
  private claimed() {
    if (!this.loseNextClaim) return 'ok' as const;
    this.loseNextClaim = false;
    throw new Error('simulated lost response');
  }
  private putOwner(owner: Owner) {
    this.putItem({ ...OWNER_KEY, kind: 'rebuild-owner', ...owner });
  }
  async createRun(runId: string, run: Record<string, unknown>, owner?: Owner) {
    this.beforeClaim?.();
    if (this.runs.has(runId) || (owner && this.getItem(OWNER_KEY))) return 'conflict' as const;
    this.runs.set(runId, JSON.parse(JSON.stringify(run)) as Record<string, unknown>);
    if (owner) this.putOwner(owner);
    return this.claimed();
  }
  async claimRun(
    runId: string,
    run: Record<string, unknown>,
    owner: Owner,
    read: { phase: string; updatedAt: string },
  ): Promise<'ok' | 'conflict' | 'contended'> {
    this.beforeClaim?.();
    const r = this.runs.get(runId);
    if (
      r?.claimed !== false ||
      r.token !== owner.token ||
      r.targetTableId !== owner.targetTableId ||
      r.phase !== read.phase ||
      r.updatedAt !== read.updatedAt ||
      r.stopped !== undefined ||
      this.getItem(OWNER_KEY)
    )
      return 'conflict' as const;
    this.runs.set(runId, JSON.parse(JSON.stringify(run)) as Record<string, unknown>);
    this.putOwner(owner);
    return this.claimed();
  }
  /** The id of the table there now; a test that makes the table again changes it. */
  tableId: string | undefined = CLAIM.targetTableId;
  async targetTableId() {
    return this.tableId;
  }
  async getOwner() {
    return structuredClone(this.getItem(OWNER_KEY));
  }
  async putRun(runId: string, run: Record<string, unknown>, expectedPhase: string) {
    if (this.runs.get(runId)?.phase !== expectedPhase) return 'conflict' as const;
    // Through JSON, as DynamoDB would store it: nothing that cannot be stored survives.
    this.runs.set(runId, JSON.parse(JSON.stringify(run)) as Record<string, unknown>);
    return 'ok' as const;
  }
  shardStates = new Map<string, Record<string, unknown>>();
  async getShard(runId: string, shard: number) {
    const r = this.shardStates.get(`${runId}|${shard}`);
    return r ? structuredClone(r) : undefined;
  }
  async putShard(
    runId: string,
    shard: number,
    state: Record<string, unknown>,
    lease: { token: string; now: string; claimSeq?: number | null },
  ) {
    const stored = this.shardStates.get(`${runId}|${shard}`);
    const held = stored?.lease as { token: string; until: string } | undefined;
    if (lease.claimSeq === undefined) {
      if (held?.token !== lease.token) return 'lost' as const;
    } else if (lease.claimSeq === null) {
      if (stored) return 'lost' as const;
    } else if (
      stored?.seq !== lease.claimSeq ||
      (held && held.token !== lease.token && !(held.until < lease.now))
    ) {
      return 'lost' as const;
    }
    this.shardStates.set(`${runId}|${shard}`, JSON.parse(JSON.stringify(state)));
    return 'ok' as const;
  }

  // ----- Target table

  private getItem(key: { pk: string; sk: string }) {
    return this.target.get(k(key));
  }
  private putItem(item: Item) {
    this.target.set(k(item), structuredClone(item));
  }

  async ensureHead(assetId: string, assetType: string) {
    const key = processingKeys.head(assetId);
    const head = this.getItem(key);
    if (head && head.assetType !== assetType) return 'type-conflict' as const;
    this.putItem({ ...(head ?? key), assetId, assetType });
    return 'ok' as const;
  }
  async getHolder(key: { pk: string; sk: string }): Promise<HolderRecord | undefined> {
    const it = this.getItem(key);
    if (!it) return undefined;
    return {
      assetId: String(it.assetId),
      raws: it.raws as string[],
      ...(it.rawOverflow === true ? { rawOverflow: true as const } : {}),
      ...(typeof it.version === 'number' ? { version: it.version } : {}),
    };
  }
  /** Runs before each holder write is checked; a racing shard can act here. */
  beforeHolderWrite?: (key: { pk: string; sk: string }) => Promise<void> | void;
  holderConflicts = 0;
  async putHolder(key: { pk: string; sk: string }, h: HolderRecord, read?: HolderRecord) {
    await this.beforeHolderWrite?.(key);
    const now = await this.getHolder(key);
    const same =
      now === undefined
        ? read === undefined
        : read !== undefined &&
          now.assetId === read.assetId &&
          JSON.stringify(now.raws) === JSON.stringify(read.raws) &&
          !!now.rawOverflow === !!read.rawOverflow;
    if (!same) {
      this.holderConflicts++;
      return 'conflict' as const;
    }
    this.putItem({
      ...key,
      assetId: h.assetId,
      ...(h.version !== undefined ? { version: h.version } : {}),
      raws: h.raws,
      ...(h.rawOverflow ? { rawOverflow: true } : {}),
    });
    return 'ok' as const;
  }
  async putTypeListing(assetType: string, assetId: string) {
    this.putItem({ ...processingKeys.typeListing(assetType, assetId), assetId });
  }
  async putLedger(assetId: string, e: LedgerEntry) {
    this.putItem({
      pk: `ASSET#${assetId}`,
      sk: e.sk,
      ...(e.gen !== undefined ? { gen: e.gen } : {}),
      occurrence: e.occurrence,
    });
  }
  async queryLedger(assetId: string, cursor?: Cursor) {
    const all = [...this.target.values()].filter(
      (i) => i.pk === `ASSET#${assetId}` && i.sk.startsWith('LEDGER#'),
    );
    const p = page(all, 2, cursor);
    return {
      entries: p.items.map((i) => ({
        sk: i.sk,
        ...(typeof i.gen === 'number' ? { gen: i.gen } : {}),
        occurrence: i.occurrence as LedgerEntry['occurrence'],
      })),
      ...(p.cursor ? { cursor: p.cursor } : {}),
    };
  }
  async setLedgerGen(assetId: string, sk: string, gen: number) {
    const it = this.getItem({ pk: `ASSET#${assetId}`, sk });
    if (!it) throw new Error('ConditionalCheckFailedException');
    this.putItem({ ...it, gen });
  }
  /** Runs before each view is written, whole; it may throw. */
  beforeViewWrite?: (view: SourceView) => void;
  async putView(assetId: string, view: SourceView) {
    const items = VIEW_PARTS.map((part) => viewItem(assetId, view, part, 1));
    this.beforeViewWrite?.(view);
    for (const item of items) this.putItem(structuredClone(item));
  }
  async getAllViews(assetId: string) {
    const views = new Map<string, SourceView>();
    for (const it of this.target.values()) {
      if (it.pk !== `ASSET#${assetId}` || !it.sk.startsWith('SRC#')) continue;
      const s = String(it.sourceId);
      const v = views.get(s) ?? emptyView(s);
      const version = Number(it.version);
      if (it.part === 'VALUES') {
        v.values = it.values as SourceView['values'];
        v.versions.VALUES = version;
      } else if (it.part === 'ORIGINS') {
        v.origins = it.origins as SourceView['origins'];
        if (typeof it.latest === 'string') v.latest = it.latest;
        v.versions.ORIGINS = version;
      } else {
        if (it.artifacts) v.artifacts = it.artifacts as SourceView['artifacts'];
        v.versions.ARTIFACTS = version;
      }
      views.set(s, v);
    }
    return structuredClone([...views.values()]);
  }
  async putHead(h: RebuildHead) {
    const key = processingKeys.head(h.assetId);
    const head = this.getItem(key);
    if (!head || head.assetType !== h.assetType) throw new Error('ConditionalCheckFailedException');
    this.putItem({
      ...head,
      headShard: h.headShard,
      sources: new Set(h.sources),
      assignGen: h.assignGen,
      foldedGen: h.assignGen,
      viewsVersion: 1,
      mergeGen: 0,
    });
  }
  async listTypeAssets(assetType: string, cursor?: Cursor) {
    const all = [...this.target.values()].filter(
      (i) => i.pk === `TYPE#${encodeKeyComponent(assetType)}`,
    );
    const p = page(all, 2, cursor);
    return {
      entries: p.items.map((i) => ({
        pk: i.pk,
        sk: i.sk,
        ...(i.assetId !== undefined ? { assetId: i.assetId } : {}),
      })),
      ...(p.cursor ? { cursor: p.cursor } : {}),
    };
  }
  async getHead(assetId: string) {
    const it = this.getItem(processingKeys.head(assetId));
    if (!it) return undefined;
    return {
      assetId,
      assetType: String(it.assetType),
      headShard: String(it.headShard),
      sources: [...((it.sources as Set<string>) ?? [])].sort(),
      assignGen: Number(it.assignGen ?? 0),
      viewsVersion: Number(it.viewsVersion ?? 0),
      mergeGen: Number(it.mergeGen ?? 0),
      ...(typeof it.rebuiltBy === 'string' ? { rebuiltBy: it.rebuiltBy } : {}),
    };
  }

  // ----- The live inventory table's history: the processing fake's change log
  liveHistoryReads = 0;
  async queryLiveChanges(assetId: string, cursor?: Cursor) {
    this.liveHistoryReads++;
    const all = [...this.src.changes.values()].filter((i) => i.pk === `CHANGE#${assetId}`);
    const p = page(all, 2, cursor);
    return { items: structuredClone(p.items), ...(p.cursor ? { cursor: p.cursor } : {}) };
  }
  async getLiveCurrent(assetId: string) {
    const r = this.src.current.get(assetId);
    return r ? structuredClone(r) : undefined;
  }
  async putChange(item: Item) {
    if (this.target.has(k(item))) return 'exists' as const;
    this.putItem(item);
    return 'written' as const;
  }
  async getChange(key: { pk: string; sk: string }) {
    const it = this.getItem(key);
    return it ? structuredClone(it) : undefined;
  }
  async setMergeGen(assetId: string, mergeGen: number) {
    const head = this.getItem(processingKeys.head(assetId));
    if (!head || head.rebuiltBy !== undefined) throw new Error('ConditionalCheckFailedException');
    this.putItem({ ...head, mergeGen });
  }

  publishes = 0;
  /** Publishes still to be cancelled by a concurrent transaction, before any applies. */
  contendNext = 0;
  async publish(p: RebuildPublish) {
    if (this.contendNext > 0) {
      this.contendNext--;
      return 'contended' as const;
    }
    const key = processingKeys.head(p.assetId);
    const head = this.getItem(key);
    const ptr = this.src.pointers;
    if (
      !head ||
      head.rebuiltBy !== undefined ||
      Number(head.mergeGen ?? 0) !== p.mergeGen - 1 ||
      p.changes.some((c) => this.target.has(k(c))) ||
      ptr?.schemaRevision !== p.pointers.schemaRevision ||
      ptr?.registryVersion !== p.pointers.registryVersion
    )
      return 'conflict' as const;
    const next: Item = { ...head, mergeGen: p.mergeGen, mergedState: p.state, rebuiltBy: p.runId };
    if (p.blocked) next.mergeBlocked = p.state;
    else delete next.mergeBlocked;
    this.putItem(next);
    this.putItem({ ...processingKeys.current(p.assetId), ...p.current });
    for (const item of p.index) this.putItem({ ...item });
    for (const item of p.changes) this.putItem(item);
    this.publishes++;
    if (this.loseNextPublish) {
      this.loseNextPublish = false;
      throw new Error('simulated lost response');
    }
    return 'ok' as const;
  }

  /** The target's items, for comparison. */
  targetItems(): Item[] {
    return [...this.target.values()].map((i) => structuredClone(i));
  }
}

/**
 * An evidence restore's store (ADR-0018): `fresh` is the processing fake standing for the fresh
 * observations and control generations, sharing the original's evidence maps (the bucket
 * survives). Each restore write is kept as the raw item written and also applied to `fresh`, so
 * the worker and the inventory stage read it as they would the real tables.
 */
export class FakeRestoreStore extends FakeRebuildStore implements RestoreStore {
  /** The fresh observations table's items, as written. */
  observationItems = new Map<string, RestoreItem>();
  /** The fresh control table's items in document form: the copy, the marker, written reviews. */
  controlItems = new Map<string, RestoreItem>();
  /** When set, the next observations write applies and then throws, like a lost response. */
  loseNextWrite = false;
  writes = 0;

  constructor(readonly fresh: FakeProcessingStore) {
    super(fresh);
  }

  async putObservationsItem(item: RestoreItem, o: OccurrenceId) {
    if (this.observationItems.has(k(item))) return 'exists' as const;
    this.observationItems.set(k(item), structuredClone(item));
    this.writes++;
    const occ = `${o.sourceId}|${o.observationId}|${o.instance}`;
    if (item.pk.startsWith('SRC#'))
      this.fresh.observations.set(`${o.sourceId}|${o.observationId}`, {
        observation: structuredClone(item.observation),
        receivedAt: item.receivedAt,
        instance: item.instance,
        hotUntil: item.hotUntil,
      });
    else if (item.pk.startsWith('TODO#')) this.fresh.todos.set(occ, String(item.receivedAt));
    else
      this.fresh.decisions.set(occ, {
        decision: structuredClone(item.decision),
        archivedAt: String(item.archivedAt),
        ttl: Number(item.ttl),
      });
    if (this.loseNextWrite) {
      this.loseNextWrite = false;
      throw new Error('simulated lost response');
    }
    return 'written' as const;
  }
  async getObservationsItem(key: { pk: string; sk: string }) {
    const it = this.observationItems.get(k(key));
    return it ? structuredClone(it) : undefined;
  }
  async putReview(item: RestoreItem) {
    if (this.controlItems.has(k(item))) return 'exists' as const;
    this.controlItems.set(k(item), structuredClone(item));
    const { pk, sk, ...review } = structuredClone(item);
    this.fresh.reviews.set(`${pk}|${sk}`, review);
    return 'written' as const;
  }
  async getControlItem(key: { pk: string; sk: string }) {
    const it = this.controlItems.get(k(key));
    return it ? structuredClone(it) : undefined;
  }
}

/** The processing fake's inventory state as the items the DynamoDB store writes. */
export function inventoryItems(s: FakeProcessingStore): Item[] {
  const out: Item[] = [];
  for (const h of s.heads.values()) {
    const { sources, ...rest } = h;
    out.push({
      ...processingKeys.head(h.assetId),
      ...structuredClone(rest),
      sources: new Set(sources),
    });
  }
  for (const [type, ids] of s.typeListings)
    for (const id of ids) out.push({ ...processingKeys.typeListing(type, id), assetId: id });
  for (const [key, entry] of s.ledger) {
    const i = key.indexOf('|');
    out.push({ pk: `ASSET#${key.slice(0, i)}`, sk: key.slice(i + 1), ...structuredClone(entry) });
  }
  for (const [assetId, markers] of s.pending)
    for (const m of markers.values())
      out.push({ ...processingKeys.pending(assetId, m.gen), ...structuredClone(m) });
  for (const [idPk, c] of s.claims)
    out.push({ ...processingKeys.claim(idPk), ...structuredClone(c) });
  for (const [idPk, g] of s.guards) out.push({ ...processingKeys.guard(idPk), generation: g });
  for (const [idPk, m] of s.lookups)
    for (const [assetId, h] of m)
      out.push({ ...processingKeys.lookup(idPk, assetId), ...structuredClone(h) });
  for (const [assetId, bySource] of s.views)
    for (const [sourceId, parts] of bySource) {
      const view = emptyView(sourceId);
      const origins = parts.ORIGINS?.body as
        { origins: SourceView['origins']; latest?: string } | undefined;
      view.values = (parts.VALUES?.body as SourceView['values']) ?? {};
      view.origins = origins?.origins ?? {};
      if (origins?.latest) view.latest = origins.latest;
      if (parts.ARTIFACTS?.body) view.artifacts = parts.ARTIFACTS.body as SourceView['artifacts'];
      for (const part of VIEW_PARTS)
        out.push(structuredClone(viewItem(assetId, view, part, parts[part]?.version ?? 0)));
    }
  for (const [assetId, record] of s.current)
    out.push({ ...processingKeys.current(assetId), ...structuredClone(record) });
  for (const item of s.fieldIndex.values()) out.push({ ...item });
  for (const item of s.changes.values()) out.push(structuredClone(item));
  return out;
}
