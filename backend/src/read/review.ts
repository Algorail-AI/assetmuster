/**
 * The review queue, read-only (web-ui.md §2 `ReviewQueue`; data-model access pattern A10): the
 * open review items newest first, and one item with the report it holds back and the assets that
 * report might belong to. Deciding an item is Phase 3.
 *
 * Review items live in the control table under `REVIEW#<yyyy-mm>` (ADR-0017 section 3) and carry
 * `status` and `updatedAt`, so they are in the control table's `byStatus` index: the list is the
 * index's `open` partition, newest `updatedAt` first, keeping only review items.
 *
 * The read role can fetch any report still in the observations table by key (IAM cannot tell a
 * held-back one from another); this code asks only for the review item's own occurrence, and
 * masks what it returns. That is the same line the asset routes hold for current records.
 *
 * Masking is the asset page's rule (service.ts `maskedFields`, ADR-0012), with the report's own
 * asset type and its own schema revision deciding every attribute: a field that does not apply
 * to the type, one above the caller's clearance, and a value the revision cannot verify as
 * recorded under the field's current definition (ambiguous) come back as
 * `{"masked": true, "reason": ...}`. A revision that is not one as Muster writes it, in the one
 * canonical range (store/schema-revisions.ts), is left out of the reply rather than copied into
 * it. Identifiers are shown, because they are why
 * the report was held back; the schema gives identifier types no sensitivity. A namespace taken
 * from an attribute's value is masked whenever that attribute would be.
 */
import type { NormalizedObservation, Sensitivity } from '@muster/shared';
import type { ParkedSummary } from '../processing/model.js';
import {
  DEFAULT_PAGE,
  MAX_PAGE,
  assetSummary,
  canonicalRevision,
  displayColumns,
  isObject,
  masked,
  maskedFields,
  type MaskReason,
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

/** A position in the `byStatus` index's `open` partition: an item's index and table keys. */
export interface IndexPosition {
  updatedAt: string;
  pk: string;
  sk: string;
}

export interface ReviewStore {
  /**
   * Open review items, newest `updatedAt` first, after `startAfter`. `limit` counts the open items
   * read, before other kinds are dropped; `last` is where to continue when the index has more.
   */
  listOpenReviews(
    startAfter: IndexPosition | undefined,
    limit: number,
  ): Promise<{ items: StoredReview[]; last?: IndexPosition }>;
  getReview(month: string, sk: string): Promise<StoredReview | undefined>;
  /** The report at its observation key, while it is still in the observations table. */
  getReport(sourceId: string, observationId: string): Promise<StoredReport | undefined>;
}

/**
 * Index reads one list request may make before it hands back a cursor. Every open item is a
 * review item today, so one read fills a page; the bound matters only if other kinds ever share
 * the `open` status in numbers.
 */
export const MAX_INDEX_QUERIES = 10;

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const REVIEW_ID = /^R[0-9a-f]{32}$/;
/** DynamoDB's limit on a sort key value; a partition key's is larger. */
const MAX_KEY_PART = 1024;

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
  if (!TIMESTAMP.test(receivedAt) || !REVIEW_ID.test(reviewId)) return undefined;
  return { month: receivedAt.slice(0, 7), sk: `${receivedAt}#${reviewId}` };
}

function encodeCursor(p: IndexPosition): string {
  return Buffer.from(JSON.stringify({ v: 1, u: p.updatedAt, p: p.pk, s: p.sk })).toString(
    'base64url',
  );
}

const isKeyPart = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_KEY_PART;

/**
 * A cursor names a position in the index's `open` partition: any item's keys there, since a read
 * that stops on its budget can stop on an item of another kind. Tampering can move the position
 * within that partition, never widen what is read: the query names the partition, and the read
 * role may query no other.
 */
function decodeCursor(cursor: string): IndexPosition | undefined {
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (c.v !== 1 || typeof c.u !== 'string' || !TIMESTAMP.test(c.u)) return undefined;
    if (!isKeyPart(c.p) || !isKeyPart(c.s)) return undefined;
    return { updatedAt: c.u, pk: c.p, sk: c.s };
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
): Promise<ReadResult> {
  const limit = parseLimit(query.limit);
  if (typeof limit !== 'number') return limit;
  let pos: IndexPosition | undefined;
  if (query.cursor !== undefined) {
    pos = decodeCursor(query.cursor);
    if (!pos) return badCursor();
  }

  // One more than the page, to tell whether another page exists.
  const found: StoredReview[] = [];
  let next: IndexPosition | undefined;
  for (let queries = 0; ; queries++) {
    if (queries === MAX_INDEX_QUERIES) {
      // Many open items of other kinds: hand back where the read got to. The next page may be empty.
      next = pos;
      break;
    }
    const r = await store.listOpenReviews(pos, limit + 1 - found.length);
    found.push(...r.items);
    if (found.length > limit) {
      const last = found[limit - 1]!;
      next = { updatedAt: last.updatedAt ?? '', pk: last.pk, sk: last.sk };
      break;
    }
    if (!r.last) break;
    pos = r.last;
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

/** Why the report's value of `field` is withheld, if it is: decided by the report's own revision. */
type ReportMask = (field: string) => MaskReason | undefined;

function presentReport(hot: StoredReport, withheld: ReportMask) {
  const o = hot.observation;
  const attributes: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(isObject(o.attributes) ? o.attributes : {})) {
    const reason = withheld(name);
    attributes[name] = reason ? masked(reason) : { value };
  }
  const identifiers = (o.identifiers ?? []).map((i) => ({
    type: i.type,
    strength: i.strength,
    value: i.value,
    ...(i.normalized !== i.value ? { normalized: i.normalized } : {}),
    ...(i.namespace ? { namespace: namespaceShown(i.namespace, withheld) } : {}),
  }));
  return {
    observedAt: o.observedAt,
    ...(hot.receivedAt ? { receivedAt: hot.receivedAt } : {}),
    assetType: o.assetType,
    observationMode: o.observationMode,
    ...(canonicalRevision(o.schemaRevision) !== undefined
      ? { schemaRevision: o.schemaRevision }
      : {}),
    identifiers,
    attributes,
    artifactCount: Array.isArray(o.artifacts) ? o.artifacts.length : 0,
  };
}

/**
 * `attr:<field>#<value>` carries another field's value, so it is masked when that field's value
 * would be. `src:` names a source, and `id:` an identifier of the same report, which is shown
 * anyway; namespace chains are refused by the schema, so an `id:` namespace never wraps an
 * `attr:` one.
 */
function namespaceShown(namespace: string, withheld: ReportMask) {
  if (!namespace.startsWith('attr:')) return namespace;
  const end = namespace.indexOf('#');
  const field = namespace.slice(5, end < 0 ? undefined : end);
  const reason = withheld(field);
  return reason ? masked(reason) : namespace;
}

export async function getReview(
  store: ReadStore & ReviewStore,
  itemId: string,
  clearance: Sensitivity,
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
  const masking = maskedFields(schema, clearance);
  // Another instance at the same key is a different occurrence (ADR-0017 section 1): not this one.
  const report =
    hot && hot.instance === occ.instance
      ? presentReport(hot, (field) =>
          masking.value(hot.observation.assetType, field, () => hot.observation.schemaRevision),
        )
      : undefined;
  const candidates = ids.map((assetId) => {
    const r = records.get(assetId);
    if (!r) return { assetId, pending: true };
    const columns =
      typeof r.assetType === 'string' ? displayColumns(schema.compiled, r.assetType) : [];
    return assetSummary(r, schema, columns, clearance);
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
