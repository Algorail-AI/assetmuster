/**
 * The review queue, read-only (web-ui.md §2 `ReviewQueue`; data-model access pattern A10): the
 * open review items newest first, and one item with the report it holds back and the assets that
 * report might belong to. Deciding an item is Phase 3.
 *
 * Review items live in the control table, one partition per month of the occurrence's
 * `receivedAt` (ADR-0017 section 3). There is no status index yet: nothing closes an item until
 * steward decisions arrive, so the list walks the month partitions newest first, back to the
 * month schema version 1 was activated. Ingestion refuses everything until a schema is active,
 * so no item is older (the same bound the rebuild's review check uses, ADR-0017 section 13).
 *
 * Masking is the asset page's: report fields above `internal` sensitivity, and fields the active
 * schema does not define, come back as `{"masked": true}`. Identifiers are shown, because they
 * are why the report was held back; the schema gives identifier types no sensitivity. A
 * namespace taken from a masked field's value is masked with it.
 */
import type { NormalizedObservation } from '@muster/shared';
import type { ParkedSummary } from '../processing/model.js';
import {
  DEFAULT_PAGE,
  MASKED,
  MAX_PAGE,
  assetSummary,
  displayColumns,
  maskedFields,
  type ReadResult,
  type ReadStore,
} from './service.js';

/** A review item as stored (backend/src/processing/store.ts writes it). */
export interface StoredReview {
  pk: string;
  sk: string;
  reviewId: string;
  status: string;
  createdAt?: string;
  updatedAt?: string;
  occurrence: { sourceId: string; observationId: string; instance: string; receivedAt: string };
  parked?: ParkedSummary;
}

/** The hot copy of a report: only the attributes the read role may fetch. */
export interface StoredReport {
  instance?: string;
  receivedAt?: string;
  observation: NormalizedObservation;
}

export interface ReviewStore {
  /** One month's open items, newest first, after the sort key `startAfter`; `last` when the month has more to read. */
  listOpenReviews(
    month: string,
    startAfter: string | undefined,
    limit: number,
  ): Promise<{ items: StoredReview[]; last?: string }>;
  getReview(month: string, sk: string): Promise<StoredReview | undefined>;
  /** The report at its observation key, while it is still in the observations table. */
  getReport(sourceId: string, observationId: string): Promise<StoredReport | undefined>;
  /** When schema version 1 was activated; undefined when no schema ever was. */
  firstActivation(): Promise<string | undefined>;
}

/** Month partitions one list request may read before it hands back a cursor. */
export const MAX_MONTH_QUERIES = 24;
/** The walk starts at the month of now plus this, so a host clock a little behind ingestion's misses nothing. */
const CLOCK_ALLOWANCE_MS = 60_000;

const RECEIVED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const REVIEW_ID = /^R[0-9a-f]{32}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** An item's id in the API: its sort key with `~` for `#`, so it sits in a URL path as is. */
export function itemIdOf(sk: string): string {
  return sk.replace('#', '~');
}

/** The key an item id names, or undefined when it is not one. */
function keyOf(itemId: string): { month: string; sk: string } | undefined {
  const i = itemId.indexOf('~');
  if (i < 0) return undefined;
  const receivedAt = itemId.slice(0, i);
  const reviewId = itemId.slice(i + 1);
  if (!RECEIVED_AT.test(receivedAt) || !REVIEW_ID.test(reviewId)) return undefined;
  return { month: receivedAt.slice(0, 7), sk: `${receivedAt}#${reviewId}` };
}

function previousMonth(month: string): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

interface Position {
  month: string;
  /** Exclusive start within the month; absent for its newest item. */
  after?: string;
}

function encodeCursor(p: Position): string {
  return Buffer.from(
    JSON.stringify({ v: 1, m: p.month, ...(p.after ? { s: p.after } : {}) }),
  ).toString('base64url');
}

/** A cursor names a position only; tampering can move it, never widen what is read. */
function decodeCursor(cursor: string, first: string, top: string): Position | undefined {
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (c.v !== 1 || typeof c.m !== 'string' || !MONTH.test(c.m)) return undefined;
    if (c.m < first || c.m > top) return undefined;
    if (c.s === undefined) return { month: c.m };
    if (typeof c.s !== 'string') return undefined;
    const key = keyOf(itemIdOf(c.s));
    if (!key || key.month !== c.m) return undefined;
    return { month: c.m, after: c.s };
  } catch {
    return undefined;
  }
}

/** A list row: what the item records, without the candidate ids. */
function presentItem(r: StoredReview) {
  const p = r.parked;
  return {
    itemId: itemIdOf(r.sk),
    reviewId: r.reviewId,
    status: r.status,
    ...(r.createdAt ? { createdAt: r.createdAt } : {}),
    sourceId: r.occurrence.sourceId,
    observationId: r.occurrence.observationId,
    receivedAt: r.occurrence.receivedAt,
    reason: p?.reason ?? 'unknown',
    // Exact when every holder set was read; otherwise a lower bound.
    candidateCount: p ? (p.total ?? p.countAtLeast ?? p.candidates.length) : 0,
    ...(p?.truncated ? { candidateCountIsMinimum: true } : {}),
  };
}

function parseLimit(raw: string | undefined): number | ReadResult {
  if (raw === undefined) return DEFAULT_PAGE;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE)
    return {
      statusCode: 400,
      body: { error: 'invalid limit', problems: [{ path: 'limit', message: `1 to ${MAX_PAGE}` }] },
    };
  return n;
}

export async function listReviews(
  store: ReviewStore,
  query: { cursor?: string; limit?: string },
  now: Date,
): Promise<ReadResult> {
  const limit = parseLimit(query.limit);
  if (typeof limit !== 'number') return limit;
  const activated = await store.firstActivation();
  const top = new Date(now.getTime() + CLOCK_ALLOWANCE_MS).toISOString().slice(0, 7);
  const first = activated?.slice(0, 7);
  if (!first || !MONTH.test(first)) {
    if (query.cursor !== undefined) return badCursor();
    return { statusCode: 200, body: { items: [] } };
  }
  let pos: Position = { month: top };
  if (query.cursor !== undefined) {
    const decoded = decodeCursor(query.cursor, first, top);
    if (!decoded) return badCursor();
    pos = decoded;
  }

  // One more than the page, to tell whether another page exists.
  const found: StoredReview[] = [];
  let next: Position | undefined;
  for (let queries = 0; ; queries++) {
    if (queries === MAX_MONTH_QUERIES) {
      // Many empty or closed months: hand back where the walk got to. The next page may be empty.
      next = pos;
      break;
    }
    const r = await store.listOpenReviews(pos.month, pos.after, limit + 1 - found.length);
    found.push(...r.items);
    if (found.length > limit) {
      const last = found[limit - 1]!;
      next = { month: last.sk.slice(0, 7), after: last.sk };
      break;
    }
    if (r.last) pos = { month: pos.month, after: r.last };
    else if (pos.month > first) pos = { month: previousMonth(pos.month) };
    else break;
  }
  return {
    statusCode: 200,
    body: {
      items: found.slice(0, limit).map(presentItem),
      ...(next ? { nextCursor: encodeCursor(next) } : {}),
    },
  };
}

function badCursor(): ReadResult {
  return {
    statusCode: 400,
    body: {
      error: 'invalid cursor',
      problems: [{ path: 'cursor', message: 'not a cursor for this list' }],
    },
  };
}

function presentReport(hot: StoredReport, isMasked: (field: string) => boolean) {
  const o = hot.observation;
  const attributes: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(o.attributes ?? {}))
    attributes[name] = isMasked(name) ? MASKED : { value };
  const identifiers = (o.identifiers ?? []).map((i) => ({
    type: i.type,
    strength: i.strength,
    value: i.value,
    ...(i.normalized !== i.value ? { normalized: i.normalized } : {}),
    ...(i.namespace ? { namespace: namespaceShown(i.namespace, isMasked) } : {}),
  }));
  return {
    observedAt: o.observedAt,
    ...(hot.receivedAt ? { receivedAt: hot.receivedAt } : {}),
    assetType: o.assetType,
    observationMode: o.observationMode,
    schemaRevision: o.schemaRevision,
    identifiers,
    attributes,
    artifactCount: Array.isArray(o.artifacts) ? o.artifacts.length : 0,
  };
}

/**
 * `attr:<field>#<value>` carries another field's value, so it is masked when that field is.
 * `src:` names a source, and `id:` an identifier of the same report, which is shown anyway;
 * namespace chains are refused by the schema, so an `id:` namespace never wraps an `attr:` one.
 */
function namespaceShown(namespace: string, isMasked: (field: string) => boolean) {
  if (!namespace.startsWith('attr:')) return namespace;
  const end = namespace.indexOf('#');
  const field = namespace.slice(5, end < 0 ? undefined : end);
  return isMasked(field) ? MASKED : namespace;
}

export async function getReview(
  store: ReadStore & ReviewStore,
  itemId: string,
): Promise<ReadResult> {
  const notFound = { statusCode: 404, body: { error: `review item '${itemId}' not found` } };
  const key = keyOf(itemId);
  if (!key) return notFound;
  const schema = await store.getActiveSchema();
  if (!schema) return { statusCode: 404, body: { error: 'no active schema' } };
  const item = await store.getReview(key.month, key.sk);
  if (!item) return notFound;
  const occ = item.occurrence;
  const ids = item.parked?.candidates ?? [];
  const [hot, records] = await Promise.all([
    store.getReport(occ.sourceId, occ.observationId),
    store.getCurrent(ids),
  ]);
  const isMasked = maskedFields(schema);
  // Another instance at the same key is a different occurrence (ADR-0017 section 1): not this one.
  const report = hot && hot.instance === occ.instance ? presentReport(hot, isMasked) : undefined;
  const candidates = ids.map((assetId) => {
    const r = records.get(assetId);
    if (!r) return { assetId, pending: true };
    return assetSummary(r, schema, displayColumns(schema, String(r.assetType)));
  });
  return {
    statusCode: 200,
    body: {
      item: {
        ...presentItem(item),
        instance: occ.instance,
        ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
        rules: item.parked?.rules ?? [],
      },
      ...(report ? { report } : { reportUnavailable: true }),
      candidates,
    },
  };
}
