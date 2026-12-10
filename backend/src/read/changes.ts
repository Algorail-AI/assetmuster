/**
 * An asset's change history (ADR-0015 `/changes`; ADR-0017 section 8): `GET
 * /v1/assets/{assetId}/changes`, newest first, with an opaque cursor. Every role that can read the
 * asset may read its history (maintainer decision, 2026-11-03, #76).
 *
 * Masking is the record's rule (service.ts `maskedFields`, ADR-0012), for the caller's clearance
 * and under the active schema at read time: a field masked now is masked in every entry, whatever
 * it was when the entry was written. A masked change keeps its field name, as the record does,
 * and the reason, and nothing else.
 * - **The asset's type** comes from its current record, which is stored apart from the change
 *   log. An asset's type never changes, so an entry without a header (part 0) takes it from the
 *   record. An entry whose header names another type, or any entry of an asset whose record gives
 *   no type, has every change masked as `not-applicable`. Each entry is judged on its own, so an
 *   entry reads the same whatever page it is on.
 * - **Each side** of a change is judged on its own provenance, as the record's value would be.
 *   An absent side (no value) is fine; a side that is present without provenance naming an
 *   observation or a genuine default, or that the rule withholds, withholds the whole change.
 *
 * An entry's parts are read together. A page holds whole entries only: at most `limit` of them,
 * and it stops early once about 1 MB of entries has been read, always after at least one. Reads
 * are strongly consistent, and an entry found missing a part (one a merge may be committing at
 * that moment, since a query can see some of a transaction's items before others) is read once
 * more before the page moves past it; still incomplete then, it is shown flagged `incomplete`.
 */
import type { Sensitivity } from '@muster/shared';
import { isUlid } from '../ids.js';
import { MAX_CHANGE_PARTS } from '../processing/change-log.js';
import { estimateItemBytes } from '../store/item-size.js';
import {
  isObject,
  maskedFields,
  provenanceKind,
  valueRevision,
  type Masking,
  type MaskReason,
  type ReadResult,
  type ReadSchema,
  type ReadStore,
} from './service.js';

export type ChangeItem = Record<string, unknown> & { pk: string; sk: string };
export type ChangeCursor = Record<string, unknown>;

export interface ChangeStore extends ReadStore {
  /**
   * One page of an asset's change-log items, newest first (generation, then part, both
   * descending), of generations below `below` when given, from `start` when given, at most
   * `limit` items; `next` when more follow.
   */
  queryChanges(
    assetId: string,
    below: number | undefined,
    start: ChangeCursor | undefined,
    limit: number,
  ): Promise<{ items: ChangeItem[]; next?: ChangeCursor }>;
}

export const DEFAULT_CHANGES = 25;
/** The largest generation a 12-digit key holds (processing/keys.ts `gen12`). */
const MAX_GENERATION = 999_999_999_999;
export const MAX_CHANGES = 100;
/** A page stops once this much has been read, so a few very large entries cannot overrun it. */
export const PAGE_BYTES = 1024 * 1024;

function encodeCursor(assetId: string, mergeGen: number): string {
  return Buffer.from(JSON.stringify({ v: 1, a: assetId, g: mergeGen })).toString('base64url');
}

/** A cursor names a position in one asset's history only; tampering can move it, never widen. */
function decodeCursor(cursor: string, assetId: string): number | undefined {
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    // Generations are 12 digits in the key; a larger one is no position in any history.
    const g = c.g as number;
    if (c.v !== 1 || c.a !== assetId || !Number.isSafeInteger(g) || g < 1 || g > MAX_GENERATION)
      return undefined;
    return c.g as number;
  } catch {
    return undefined;
  }
}

const HEADER = [
  'mergeGen',
  'at',
  'kind',
  'runId',
  'created',
  'blocked',
  'curationState',
  'sources',
  'artifacts',
  'rules',
  'truncated',
  'changedFields',
  'changedFieldsOmitted',
] as const;

/** Every part of one entry, each once: parts 0 to `parts - 1` of one generation. */
function whole(parts: ChangeItem[]): boolean {
  const sorted = [...parts].sort((a, b) => Number(a.part) - Number(b.part));
  const n = Number(sorted[0]?.parts);
  return (
    sorted.length === n &&
    sorted.every((p, i) => Number(p.part) === i && p.mergeGen === sorted[0]!.mergeGen)
  );
}

/**
 * The type one entry's changes are judged under: the asset's own, from its current record, which
 * is stored apart from the change log. An entry with a part that names another type, or an asset
 * whose record gives no type, gets none, so every change in it is masked. Each entry is judged on
 * its own, so it reads the same whatever else is on its page.
 */
export function entryAssetType(
  parts: ChangeItem[],
  recordType: string | undefined,
): string | undefined {
  if (recordType === undefined) return undefined;
  return parts.every((p) => p.assetType === undefined || p.assetType === recordType)
    ? recordType
    : undefined;
}

/** One field change as shown: whole, or masked with the reason its first withheld part gave. */
function presentChange(change: unknown, masking: Masking, assetType: string | undefined) {
  // A change that names no field cannot be judged or shown.
  if (!isObject(change) || typeof change.field !== 'string') return [];
  const name = change.field;
  const withheld = (reason: MaskReason) => [{ field: name, masked: true, reason }];
  const reason = masking.field(assetType, name);
  if (reason) return withheld(reason);
  for (const side of ['before', 'after'] as const) {
    if (!Object.hasOwn(change, side) || change[side] === undefined) continue;
    const s = change[side];
    // Present without provenance naming an observation or a genuine default: nothing says where
    // it came from, or which definition it was recorded under. Checked on every field, before
    // either side is shown.
    if (!isObject(s) || !provenanceKind(s.provenance)) return withheld('ambiguous');
    const r = masking.value(assetType, name, () => valueRevision(s.provenance));
    if (r) return withheld(r);
  }
  return [change];
}

/**
 * One entry from its parts, masked as an asset of `assetType` (entryAssetType). `incomplete` if a
 * part is missing: never expected.
 */
export function presentEntry(
  parts: ChangeItem[],
  schema: ReadSchema,
  clearance: Sensitivity,
  assetType: string | undefined,
) {
  const masking = maskedFields(schema, clearance);
  const sorted = [...parts].sort((a, b) => Number(a.part) - Number(b.part));
  const head = sorted[0]!;
  const out: Record<string, unknown> = {};
  for (const k of HEADER) if (head[k] !== undefined) out[k] = head[k];
  out.fields = sorted.flatMap((p) =>
    (Array.isArray(p.fields) ? (p.fields as unknown[]) : []).flatMap((f) =>
      presentChange(f, masking, assetType),
    ),
  );
  if (!whole(sorted)) out.incomplete = true;
  return out;
}

export async function getChanges(
  store: ChangeStore,
  assetId: string,
  query: { cursor?: string; limit?: string },
  clearance: Sensitivity,
): Promise<ReadResult> {
  if (!isUlid(assetId)) return { statusCode: 404, body: { error: `asset '${assetId}' not found` } };
  let limit = DEFAULT_CHANGES;
  if (query.limit !== undefined) {
    const n = Number(query.limit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_CHANGES)
      return {
        statusCode: 400,
        body: {
          error: 'invalid limit',
          problems: [{ path: 'limit', message: `1 to ${MAX_CHANGES}` }],
        },
      };
    limit = n;
  }
  let below: number | undefined;
  if (query.cursor !== undefined) {
    below = decodeCursor(query.cursor, assetId);
    if (below === undefined)
      return {
        statusCode: 400,
        body: {
          error: 'invalid cursor',
          problems: [{ path: 'cursor', message: 'not a cursor for this history' }],
        },
      };
  }
  const schema = await store.getActiveSchema();
  if (!schema) return { statusCode: 404, body: { error: 'no active schema' } };

  // Items arrive newest first, part 2 before part 0, so an entry is whole at its part 0.
  const entries: ChangeItem[][] = [];
  let group: ChangeItem[] = [];
  let bytes = 0;
  let start: ChangeCursor | undefined;
  let more = false;
  read: for (;;) {
    const page = await store.queryChanges(assetId, below, start, limit * 3);
    for (const item of page.items) {
      if (group.length && group[0]!.mergeGen !== item.mergeGen) {
        // A part 0 went missing: show what there is, flagged, rather than merge two entries.
        entries.push(group);
        group = [];
      }
      group.push(item);
      bytes += estimateItemBytes(item);
      if (Number(item.part) === 0) {
        entries.push(group);
        group = [];
      }
      if (entries.length >= limit || (bytes >= PAGE_BYTES && entries.length > 0)) {
        more = group.length > 0 || item !== page.items.at(-1) || page.next !== undefined;
        break read;
      }
    }
    if (!page.next) break;
    start = page.next;
  }
  if (group.length && !more) entries.push(group);
  // A part missing now may be a commit in progress: read that generation again, once.
  for (let i = 0; i < entries.length; i++) {
    const gen = entries[i]![0]!.mergeGen;
    if (whole(entries[i]!) || !Number.isSafeInteger(gen)) continue;
    const again = await store.queryChanges(
      assetId,
      (gen as number) + 1,
      undefined,
      MAX_CHANGE_PARTS,
    );
    const parts = again.items.filter((x) => x.mergeGen === gen);
    if (parts.length) entries[i] = parts;
  }
  const lastGen = Number(entries.at(-1)?.[0]?.mergeGen);
  // The asset's type, from its record: the change log's headers are checked against it, never
  // trusted on their own. Read strongly, as the entries were: the first merge commits the record
  // and the entry together, and both must be seen.
  const record = (await store.getCurrent([assetId], undefined, { consistent: true })).get(assetId);
  // No history: an asset that exists but has not changed since history began, or none at all.
  if (entries.length === 0 && below === undefined && !record)
    return { statusCode: 404, body: { error: `asset '${assetId}' not found` } };
  const recordType = typeof record?.assetType === 'string' ? record.assetType : undefined;
  return {
    statusCode: 200,
    body: {
      assetId,
      changes: entries.map((parts) =>
        presentEntry(parts, schema, clearance, entryAssetType(parts, recordType)),
      ),
      ...(more && Number.isSafeInteger(lastGen)
        ? { nextCursor: encodeCursor(assetId, lastGen) }
        : {}),
    },
  };
}
