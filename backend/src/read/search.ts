/**
 * Search on the asset list (search part 3 of 4; data-model 6.5, ADR-0015): up to MAX_FILTERS
 * filters, all of which must match, each `equals` or `startsWith` on a searchable field, and a
 * sort on one sortable field. Read from the field index, never by scanning records.
 *
 * The planner: with a sort, walk the sort field's index in order; without one, start from the
 * filter likely to be narrowest (an `equals` on an ordinary field, then a `startsWith` on one,
 * then a `lowCardinality` field's). There are no statistics yet (`IDXSTAT` is deferred). Every
 * index entry is a candidate only: its asset's current record is read, and the entry must still
 * be the record's own (the partition and sort key the record's value gives) and every filter must
 * match the record's value. A stale entry costs a read, never a wrong answer, and since a record
 * has one entry per field, an asset never appears twice.
 *
 * Bounded: a request reads at most MAX_CANDIDATES records and starts no new batch after
 * SEARCH_TIME_BUDGET_MS. A page that is not full by then is returned as it is, marked `partial`,
 * with a cursor to continue.
 *
 * Guards (search part 1's security review): a filter or sort on a masked field (service.ts) is
 * refused with 403, and every other problem with 400, all before the index is read. Filter values
 * reach the index only in their indexed form, as expression values. The cursor holds positions,
 * never keys: the server rebuilds each start key, inside the range the request may read.
 */
import { createHash } from 'node:crypto';
import { storedValue, type CompiledSchema, type FieldDefinition } from '@muster/shared';
import {
  encodeIndexValue,
  indexedFields,
  indexPartitions,
  indexPartition,
  indexPrefix,
  indexValue,
  missingSortKey,
  parseSortKey,
  shardOf,
  valueSortKey,
} from '../field-index.js';
import { isUlid } from '../ids.js';
import {
  assetSummary,
  DEFAULT_PAGE,
  displayColumns,
  MAX_PAGE,
  maskedFields,
  typeProblem,
  type ReadResult,
  type ReadStore,
} from './service.js';

export const MAX_FILTERS = 4;
/** Current records one request reads, at most. */
export const MAX_CANDIDATES = 500;
/** No batch of records starts after this; the gateway gives up at 29 seconds. */
export const SEARCH_TIME_BUDGET_MS = 10_000;
/** Entries per index query; they are about 100 bytes each. */
export const INDEX_PAGE = 100;
/** A `where` longer than this is refused before it is parsed. */
const MAX_WHERE_CHARS = 1024;

export interface IndexEntry {
  sk: string;
  assetId: string;
}

export interface SearchStore extends ReadStore {
  /**
   * Entries of one index partition whose sort key begins with `prefix`, in key order (reversed
   * when `descending`), after the sort key `after`, at most `limit`; `done` when none follow.
   */
  queryIndex(
    partition: string,
    prefix: string,
    after: string | undefined,
    descending: boolean,
    limit: number,
  ): Promise<{ entries: IndexEntry[]; done: boolean }>;
}

export interface SearchQuery {
  type?: string;
  where: string[];
  sort?: string;
  order?: string;
  cursor?: string;
  limit?: string;
}

/** True when the list request asks for a search rather than the plain type listing. */
export function isSearch(q: { where: string[]; sort?: string; order?: string }): boolean {
  return q.where.length > 0 || q.sort !== undefined || q.order !== undefined;
}

type Operator = 'equals' | 'startsWith';

interface Filter {
  field: FieldDefinition;
  op: Operator;
  /** The indexed form: a whole value for `equals`, its start for `startsWith`. */
  value: string;
}

interface Plan {
  assetType: string;
  filters: Filter[];
  descending: boolean;
  /** The field whose index is walked. */
  walk: FieldDefinition;
  /** Its partitions: one, or one per shard of a `lowCardinality` field. */
  partitions: string[];
  /** Sort-key prefixes walked in turn: one filter's range, or every value and then none. */
  ranges: string[];
  fingerprint: string;
}

/** Where one partition's walk stands: the range, and the last entry taken from it. */
interface Position {
  range: number;
  after?: string;
}

const bad = (path: string, message: string, statusCode = 400, error = message): ReadResult => ({
  statusCode,
  body: { error, problems: [{ path, message }] },
});

export async function searchAssets(
  store: SearchStore,
  query: SearchQuery,
  clock: () => number = Date.now,
): Promise<ReadResult> {
  const schema = await store.getActiveSchema();
  if (!schema) return { statusCode: 404, body: { error: 'no active schema' } };
  const refused = typeProblem(schema, query.type);
  if (refused) return refused;
  const assetType = query.type!;

  let limit = DEFAULT_PAGE;
  if (query.limit !== undefined) {
    const n = Number(query.limit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE)
      return bad('limit', `1 to ${MAX_PAGE}`, 400, 'invalid limit');
    limit = n;
  }
  const plan = planSearch(schema, assetType, query);
  if ('statusCode' in plan) return plan;

  let positions: (Position | 'done')[] = plan.partitions.map(() => ({ range: 0 }));
  if (query.cursor !== undefined) {
    const decoded = decodeCursor(query.cursor, plan);
    if (!decoded) return bad('cursor', 'not a cursor for this search', 400, 'invalid cursor');
    positions = decoded;
  }
  return runSearch(store, schema, plan, positions, limit, clock);
}

/** The plan for a request, or the refusal; reads nothing. */
function planSearch(
  schema: CompiledSchema,
  assetType: string,
  query: SearchQuery,
): Plan | ReadResult {
  if (query.where.length > MAX_FILTERS)
    return bad('where', `at most ${MAX_FILTERS} filters, all of which must match`);
  const isMasked = maskedFields(schema);
  const applicable = new Map(
    (schema.fieldsByAssetType.get(assetType) ?? []).map((f) => [f.name, f]),
  );
  const indexed = new Set(indexedFields(schema, assetType).map((f) => f.name));
  // Checked in this order, so the reply never says more about a field than its name.
  const field = (path: string, name: string): FieldDefinition | ReadResult => {
    const f = applicable.get(name);
    if (!f) return bad(path, `'${name.slice(0, 64)}' is not a field of ${assetType}`);
    if (isMasked(name)) return bad(path, `you may not search on '${name}'`, 403);
    return f;
  };

  const filters: Filter[] = [];
  for (const [i, where] of query.where.entries()) {
    const path = `where[${i}]`;
    if (where.length > MAX_WHERE_CHARS)
      return bad(path, `longer than ${MAX_WHERE_CHARS} characters`);
    const m = /^([^:]+):(equals|startsWith):([\s\S]*)$/.exec(where);
    if (!m) return bad(path, 'write a filter as field:equals:value or field:startsWith:text');
    const f = field(path, m[1]!);
    if ('statusCode' in f) return f;
    if (!f.searchable || !indexed.has(f.name))
      return bad(path, `'${f.name}' is not searchable in the active schema`);
    const op = m[2] as Operator;
    const value = op === 'equals' ? equalsValue(f, m[3]!) : prefixValue(f, m[3]!);
    if (typeof value !== 'string') return bad(path, value.problem);
    filters.push({ field: f, op, value });
  }

  let sort: FieldDefinition | undefined;
  if (query.sort !== undefined) {
    const f = field('sort', query.sort);
    if ('statusCode' in f) return f;
    if (!f.sortable || !indexed.has(f.name))
      return bad('sort', `'${f.name}' is not sortable in the active schema`);
    sort = f;
  }
  if (query.order !== undefined && query.order !== 'asc' && query.order !== 'desc')
    return bad('order', 'asc or desc');
  if (query.order !== undefined && !sort) return bad('order', 'an order needs a sort');
  const descending = query.order === 'desc';

  let walk: FieldDefinition;
  let ranges: string[];
  if (sort) {
    const sortName = sort.name;
    walk = sort;
    // A filter on the sort field narrows the walk to its range; otherwise every value, then
    // the assets with none, which sort last either way.
    const own = filters.find((f) => f.field.name === sortName);
    ranges = own ? [rangeOf(own)] : ['=', '~'];
  } else {
    if (filters.length === 0) return bad('where', 'a search needs a filter or a sort');
    const rank = (f: Filter) => (f.field.lowCardinality ? 2 : 0) + (f.op === 'equals' ? 0 : 1);
    const first = filters.reduce((a, b) => (rank(b) < rank(a) ? b : a));
    walk = first.field;
    ranges = [rangeOf(first)];
  }
  const partitions = indexPartitions(assetType, walk);
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        assetType,
        filters.map((f) => [f.field.name, f.op, f.value]),
        sort?.name ?? null,
        descending,
        partitions,
        ranges,
      ]),
    )
    .digest('base64url')
    .slice(0, 22);
  return { assetType, filters, descending, walk, partitions, ranges, fingerprint };
}

/** The sort-key prefix of a filter's entries: a whole value ends at its `#`. */
function rangeOf(f: Filter): string {
  return `=${encodeIndexValue(f.value)}${f.op === 'equals' ? '#' : ''}`;
}

/** A filter's value as the index holds it: parsed by type, then stored and indexed as ingestion would. */
function equalsValue(f: FieldDefinition, text: string): string | { problem: string } {
  let raw: unknown = text;
  if (f.type === 'number' || f.type === 'integer') {
    if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(text)) return { problem: `expected a ${f.type}` };
    raw = Number(text);
  } else if (f.type === 'boolean') {
    if (text !== 'true' && text !== 'false') return { problem: 'expected true or false' };
    raw = text === 'true';
  }
  const stored = storedValue(f, raw);
  if (stored.problem !== undefined) return { problem: stored.problem };
  const v = indexValue(f.type, stored.stored, f.normalization);
  return v === undefined ? { problem: `'${f.name}' cannot be searched by value` } : v;
}

function prefixValue(f: FieldDefinition, text: string): string | { problem: string } {
  if (text === '') return { problem: 'startsWith needs some text' };
  const v = indexPrefix(f.type, text);
  return v === undefined ? { problem: `'${f.name}' is a ${f.type}; use equals` } : v;
}

interface Cursor {
  v: 2;
  t: string;
  q: string;
  /** Per partition: 0 when finished, else [range] or [range, value or null for none, assetId]. */
  p: (0 | [number] | [number, string | null, string])[];
}

function encodeCursor(plan: Plan, positions: (Position | 'done')[]): string {
  const p = positions.map((pos): Cursor['p'][number] => {
    if (pos === 'done') return 0;
    if (pos.after === undefined) return [pos.range];
    const at = parseSortKey(pos.after)!;
    return [pos.range, at.value ?? null, at.assetId];
  });
  const c: Cursor = { v: 2, t: plan.assetType, q: plan.fingerprint, p };
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

/**
 * The positions a cursor names, rebuilt as sort keys inside the plan's ranges, or undefined. A
 * tampered cursor can move a position within what the request may read, never outside it.
 */
function decodeCursor(cursor: string, plan: Plan): (Position | 'done')[] | undefined {
  let c: Record<string, unknown>;
  try {
    c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (c?.v !== 2 || c.t !== plan.assetType || c.q !== plan.fingerprint) return undefined;
  if (!Array.isArray(c.p) || c.p.length !== plan.partitions.length) return undefined;
  const out: (Position | 'done')[] = [];
  for (const p of c.p as unknown[]) {
    if (p === 0) {
      out.push('done');
      continue;
    }
    if (!Array.isArray(p) || (p.length !== 1 && p.length !== 3)) return undefined;
    const range = p[0] as unknown;
    if (
      !Number.isInteger(range) ||
      (range as number) < 0 ||
      (range as number) >= plan.ranges.length
    )
      return undefined;
    if (p.length === 1) {
      out.push({ range: range as number });
      continue;
    }
    const [, value, assetId] = p as unknown[];
    if (typeof assetId !== 'string' || !isUlid(assetId)) return undefined;
    if (value !== null && (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 256))
      return undefined;
    const after = value === null ? missingSortKey(assetId) : valueSortKey(value, assetId);
    if (!after.startsWith(plan.ranges[range as number]!)) return undefined;
    out.push({ range: range as number, after });
  }
  return out;
}

/** UTF-8 byte order, which is DynamoDB's order for string sort keys. */
const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

interface Walk {
  partition: string;
  /** What has been taken; the cursor resumes from here. */
  taken: Position | 'done';
  /** What has been fetched and not yet taken, each with its range. */
  buffer: { range: number; sk: string; assetId: string }[];
  fetchRange: number;
  fetchAfter?: string;
  /** No more entries in fetchRange beyond what is buffered. */
  rangeDone: boolean;
  done: boolean;
}

async function runSearch(
  store: SearchStore,
  schema: CompiledSchema,
  plan: Plan,
  positions: (Position | 'done')[],
  limit: number,
  clock: () => number,
): Promise<ReadResult> {
  const started = clock();
  const walks: Walk[] = plan.partitions.map((partition, i) => {
    const pos = positions[i]!;
    return pos === 'done'
      ? { partition, taken: 'done', buffer: [], fetchRange: 0, rangeDone: true, done: true }
      : {
          partition,
          taken: pos,
          buffer: [],
          fetchRange: pos.range,
          ...(pos.after !== undefined ? { fetchAfter: pos.after } : {}),
          rangeDone: false,
          done: false,
        };
  });

  /** Fill a walk's buffer until it has an entry or is finished. */
  const fill = async (w: Walk) => {
    while (w.buffer.length === 0 && !w.done) {
      if (w.rangeDone) {
        w.fetchRange++;
        delete w.fetchAfter;
        w.rangeDone = false;
        if (w.fetchRange >= plan.ranges.length) w.done = true;
        continue;
      }
      const page = await store.queryIndex(
        w.partition,
        plan.ranges[w.fetchRange]!,
        w.fetchAfter,
        plan.descending,
        INDEX_PAGE,
      );
      for (const e of page.entries) w.buffer.push({ range: w.fetchRange, ...e });
      const last = page.entries.at(-1);
      if (last) w.fetchAfter = last.sk;
      w.rangeDone = page.done;
    }
  };
  // Earlier range first; within one, key order (reversed for a descending sort).
  const before = (a: Walk['buffer'][number], b: Walk['buffer'][number]) =>
    a.range !== b.range
      ? a.range < b.range
      : (plan.descending ? -byteOrder(a.sk, b.sk) : byteOrder(a.sk, b.sk)) < 0;
  const next = (): Walk | undefined => {
    let best: Walk | undefined;
    for (const w of walks)
      if (w.buffer.length && (!best || before(w.buffer[0]!, best.buffer[0]!))) best = w;
    return best;
  };

  await Promise.all(walks.map(fill));
  const columns = displayColumns(schema, plan.assetType);
  const found: unknown[] = [];
  let read = 0;
  let partial = false;
  while (found.length < limit) {
    if (read >= MAX_CANDIDATES || clock() - started >= SEARCH_TIME_BUDGET_MS) {
      partial = true;
      break;
    }
    // Take the next candidates in order; any left unexamined go back where they came from.
    const size = Math.min(MAX_CANDIDATES - read, 100, Math.max(limit - found.length, 25));
    const batch: { walk: Walk; entry: Walk['buffer'][number] }[] = [];
    while (batch.length < size) {
      const w = next();
      if (!w) break;
      batch.push({ walk: w, entry: w.buffer.shift()! });
      await fill(w);
    }
    if (batch.length === 0) break;
    const records = await store.getCurrent([...new Set(batch.map((b) => b.entry.assetId))]);
    read += batch.length;
    let i = 0;
    for (; i < batch.length && found.length < limit; i++) {
      const { walk, entry } = batch[i]!;
      walk.taken = { range: entry.range, after: entry.sk };
      const r = records.get(entry.assetId);
      if (!r || !matches(r, walk.partition, entry.sk, plan)) continue;
      found.push({
        ...assetSummary(r, schema, columns),
        assetId: entry.assetId,
        assetType: plan.assetType,
      });
    }
    for (let j = batch.length - 1; j >= i; j--) batch[j]!.walk.buffer.unshift(batch[j]!.entry);
  }

  for (const w of walks) if (w.buffer.length === 0 && w.done) w.taken = 'done';
  const more = walks.some((w) => w.taken !== 'done');
  return {
    statusCode: 200,
    body: {
      assets: found,
      columns,
      ...(more
        ? {
            nextCursor: encodeCursor(
              plan,
              walks.map((w) => w.taken),
            ),
          }
        : {}),
      ...(partial && more ? { partial: true } : {}),
    },
  };
}

/** The entry is still the record's own, and the record matches every filter. */
function matches(
  record: Record<string, unknown>,
  partition: string,
  sk: string,
  plan: Plan,
): boolean {
  if (record.assetType !== plan.assetType) return false;
  const at = parseSortKey(sk);
  if (!at || at.assetId !== record.assetId) return false;
  const walk = plan.walk;
  const own = walk.lowCardinality ? shardOf(at.assetId) : undefined;
  if (partition !== indexPartition(plan.assetType, walk.name, own)) return false;
  const attributes = (record.attributes ?? {}) as Record<string, { value?: unknown } | undefined>;
  const valueOf = (f: FieldDefinition) =>
    indexValue(f.type, attributes[f.name]?.value, f.normalization);
  if (valueOf(walk) !== at.value) return false;
  return plan.filters.every((f) => {
    const v = valueOf(f.field);
    if (v === undefined) return false;
    return f.op === 'equals' ? v === f.value : v.startsWith(f.value);
  });
}
