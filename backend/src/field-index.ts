/**
 * The field index (data-model 6.5): for every searchable or sortable scalar field of an asset's
 * type, one item whose sort key starts with the field's value, so a query of the field's
 * partition returns assets sorted by it and `begins_with` gives equality and prefix search.
 *
 * The index is derived state like the current record: the merge writes it in the same
 * transaction (processing/project.ts), and the repair rebuild and the evidence restore write it
 * on publish, from the same function, so a rebuild reproduces it item for item (INV-D2).
 *
 * Keys:
 * - partition `IDX#<type>#<field>`, with `#<0-7>` appended for `lowCardinality` fields, which
 *   spreads their few values over eight partitions by asset id;
 * - sort key `=<value>#ASSET#<assetId>` for a value, and `~#ASSET#<assetId>` for a sortable field
 *   with none, so assets without a value sort last.
 *
 * Values: put through the field's own normalization first (ingestion's `normalizeScalar`), so a
 * schema default, which the merge copies as written, and a person's search text index like a
 * reported value; then text is folded to lower case, so matching ignores case (the record keeps
 * the stored spelling); numbers become 16 hex digits whose byte order is numeric order; dates
 * and datetimes are fixed-width once normalized and sort as they are. A value is cut at 256
 * bytes, the indexed-value limit at ingestion, so a value stored before its field was indexed
 * still gets an entry. Lists, objects and artifacts are not indexed.
 */
import { createHash } from 'node:crypto';
import {
  encodeKeyComponent,
  normalizeScalar,
  type CompiledSchema,
  type FieldDefinition,
  type FieldType,
  type Normalization,
} from '@muster/shared';

/** One index entry. `assetId` lets a reader and the rebuild compare tie it to its asset. */
export interface IndexItem {
  pk: string;
  sk: string;
  assetId: string;
}

export interface IndexKey {
  pk: string;
  sk: string;
}

/** Partitions a `lowCardinality` field's entries are spread over. */
export const INDEX_SHARDS = 8;
/** The longest indexed value, in UTF-8 bytes (shared LIMITS.maxIndexableValueBytes). */
export const MAX_INDEXED_VALUE_BYTES = 256;

const INDEXED_TYPES: ReadonlySet<FieldType> = new Set([
  'string',
  'email',
  'uri',
  'hostname',
  'ipAddress',
  'enum',
  'date',
  'datetime',
  'number',
  'integer',
  'boolean',
]);
const FOLDED_TYPES: ReadonlySet<FieldType> = new Set([
  'string',
  'email',
  'uri',
  'hostname',
  'enum',
]);

/** The fields of a type the index covers, in schema order. */
export function indexedFields(schema: CompiledSchema, assetType: string): FieldDefinition[] {
  return (schema.fieldsByAssetType.get(assetType) ?? []).filter(
    (f) => (f.searchable || f.sortable) && INDEXED_TYPES.has(f.type),
  );
}

/** The shard of an asset's entries in a `lowCardinality` field: the first SHA-256 byte, mod 8. */
export function shardOf(assetId: string): number {
  return createHash('sha256').update(assetId).digest()[0]! % INDEX_SHARDS;
}

/** A field's partition; `shard` only for a `lowCardinality` field. */
export function indexPartition(assetType: string, field: string, shard?: number): string {
  return `IDX#${encodeKeyComponent(assetType)}#${field}${shard === undefined ? '' : `#${shard}`}`;
}

/** Every partition a field's entries can be in: one, or one per shard. */
export function indexPartitions(assetType: string, field: FieldDefinition): string[] {
  if (!field.lowCardinality) return [indexPartition(assetType, field.name)];
  return Array.from({ length: INDEX_SHARDS }, (_, s) => indexPartition(assetType, field.name, s));
}

/** 16 hex digits of the IEEE-754 bits, sign bit flipped for positives and all bits for negatives. */
function numberKey(n: number): string {
  const buf = Buffer.alloc(8);
  buf.writeDoubleBE(n === 0 ? 0 : n);
  if (buf[0]! & 0x80) for (let i = 0; i < 8; i++) buf[i] = ~buf[i]! & 0xff;
  else buf[0] = buf[0]! | 0x80;
  return buf.toString('hex');
}

/** Cut at `max` UTF-8 bytes without splitting a character. */
function cut(text: string, max: number): string {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > max) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/**
 * The indexed form of a value, or undefined when it has none (absent, null, or a kind the index
 * does not cover). The read side applies the same function to a filter's value.
 */
export function indexValue(
  type: FieldType,
  value: unknown,
  normalization: Normalization = 'exact',
): string | undefined {
  const v = foldedValue(type, value, normalization);
  return v === undefined ? undefined : cut(v, MAX_INDEXED_VALUE_BYTES);
}

/**
 * `indexValue` before the 256-byte cut: what a search compares. Two values that differ only past
 * the cut share an index entry's value, so a reader matches on this, not on the entry.
 */
export function foldedValue(
  type: FieldType,
  value: unknown,
  normalization: Normalization = 'exact',
): string | undefined {
  if (!INDEXED_TYPES.has(type)) return undefined;
  // By the declared type: a value of another kind (never stored; validated at ingestion) has none.
  if (type === 'number' || type === 'integer')
    return typeof value === 'number' && Number.isFinite(value) ? numberKey(value) : undefined;
  if (type === 'boolean') return typeof value === 'boolean' ? String(value) : undefined;
  if (typeof value !== 'string') return undefined;
  const stored = normalizeScalar(type, normalization, value);
  if (typeof stored !== 'string') return undefined;
  return FOLDED_TYPES.has(type) ? stored.toLowerCase() : stored;
}

/** A folded value cut to what an index entry holds. */
export const cutIndexValue = (v: string) => cut(v, MAX_INDEXED_VALUE_BYTES);

/** Field types a "starts with" search applies to: those indexed as text. */
export const PREFIX_TYPES: ReadonlySet<FieldType> = new Set([
  ...FOLDED_TYPES,
  'ipAddress',
  'date',
  'datetime',
]);

/**
 * The folded form of the start of a value, for a "starts with" search, or undefined for a type
 * that is not indexed as text. Only folded: a field's normalization is for whole values, and can
 * change a partial one (a trailing dot or space is dropped). IP addresses are folded too, which
 * is safe: their stored form is already lower case. Never cut: a caller refuses one longer than
 * an index entry's value, rather than search for something shorter than was asked.
 */
export function foldedPrefix(type: FieldType, text: string): string | undefined {
  if (!PREFIX_TYPES.has(type)) return undefined;
  return FOLDED_TYPES.has(type) || type === 'ipAddress' ? text.toLowerCase() : text;
}

/**
 * A value as it appears in a sort key. Every character up to `%` is escaped, so the `#` that
 * ends the value sorts before any continuation of it ("web" before "web 2" before "web-01"),
 * and escaping character by character keeps prefixes prefixes.
 */
export function encodeIndexValue(v: string): string {
  return v.replace(
    /[\u0000-\u0025]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

/** The value `encodeIndexValue` escaped. */
export function decodeIndexValue(encoded: string): string {
  return encoded.replace(/%([0-9A-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

/**
 * An entry's position: its indexed value (undefined for a "no value" entry) and asset id, or
 * undefined when the sort key is not an entry's.
 */
export function parseSortKey(sk: string): { value?: string; assetId: string } | undefined {
  const at = sk.indexOf('#ASSET#');
  if (at < 0) return undefined;
  const head = sk.slice(0, at);
  const assetId = sk.slice(at + '#ASSET#'.length);
  if (head === '~') return { assetId };
  if (!head.startsWith('=')) return undefined;
  return { value: decodeIndexValue(head.slice(1)), assetId };
}

export const valueSortKey = (v: string, assetId: string) =>
  `=${encodeIndexValue(v)}#ASSET#${assetId}`;
export const missingSortKey = (assetId: string) => `~#ASSET#${assetId}`;

/**
 * The entries of a current record (or blocked envelope) under the schema it was merged with. A
 * blocked envelope has no attributes, so it has only "no value" entries for sortable fields.
 */
export function indexItems(record: Record<string, unknown>, schema: CompiledSchema): IndexItem[] {
  const assetId = String(record.assetId);
  const assetType = String(record.assetType);
  const attributes = (record.attributes ?? {}) as Record<string, { value?: unknown } | undefined>;
  const out: IndexItem[] = [];
  for (const f of indexedFields(schema, assetType)) {
    const pk = indexPartition(assetType, f.name, f.lowCardinality ? shardOf(assetId) : undefined);
    const v = indexValue(f.type, attributes[f.name]?.value, f.normalization);
    if (v !== undefined) out.push({ pk, sk: valueSortKey(v, assetId), assetId });
    else if (f.sortable) out.push({ pk, sk: missingSortKey(assetId), assetId });
  }
  return out;
}

/** What turns the old entries into the new: entries to delete and entries to put. */
export function indexChanges(
  before: IndexItem[],
  after: IndexItem[],
): { put: IndexItem[]; delete: IndexKey[] } {
  const key = (i: IndexKey) => `${i.pk}\u0000${i.sk}`;
  const had = new Set(before.map(key));
  const has = new Set(after.map(key));
  return {
    put: after.filter((i) => !had.has(key(i))),
    delete: before.filter((i) => !has.has(key(i))).map(({ pk, sk }) => ({ pk, sk })),
  };
}
