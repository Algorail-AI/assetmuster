/**
 * Search on the inventory list (search part 4 of 4; the API is search part 3, data-model 6.5).
 * A search is up to four filters, all of which must match, and an optional sort. It lives in the
 * page address after the inventory screen's `?`, so it can be bookmarked and shared; that text is
 * untrusted, so it is read defensively and checked against the schema before anything is sent.
 * The checks here are a convenience: the API repeats every one of them.
 */
import { withheld, type FieldSummary } from './schemaDoc.js';

export type Operator = 'equals' | 'startsWith';

export interface Filter {
  field: string;
  op: Operator;
  value: string;
}

/** A filter from an address that Muster cannot read, kept as its text so it is never dropped. */
export interface Unreadable {
  unreadable: string;
}

export type Entry = Filter | Unreadable;

export const isUnreadable = (e: Entry): e is Unreadable => 'unreadable' in e;

export interface Search {
  filters: Entry[];
  sort?: string;
  order?: 'asc' | 'desc';
}

export const MAX_FILTERS = 4;
/**
 * The search part of an address, at most. The API gateway takes 10,240 bytes of request line and
 * headers, a limit AWS will not raise, and the access token uses part of that.
 */
export const MAX_SEARCH_CHARS = 6000;
/** What sign-in keeps of a search address over MAX_SEARCH_CHARS, so the screen can say so. */
export const TOO_LONG = 'too-long';
/** The API's limits: a whole filter, and a prefix once lower-cased. */
const MAX_FILTER_CHARS = 1024;
const MAX_PREFIX_BYTES = 256;

/** The field types the index holds, and those of them the API accepts `startsWith` for. */
const INDEXED_KINDS = new Set([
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
const PREFIX_KINDS = new Set([
  'string',
  'email',
  'uri',
  'hostname',
  'enum',
  'ipAddress',
  'date',
  'datetime',
]);

export const TOO_LONG_MESSAGE = `This search is too long to send; shorten a value. A search may be at most ${MAX_SEARCH_CHARS.toLocaleString('en-US')} characters in the page address.`;

/** The search as the page address and the API both take it; `order` only with a sort. */
export function writeSearch(s: Search): string {
  const q = new URLSearchParams();
  for (const f of s.filters)
    q.append('where', isUnreadable(f) ? f.unreadable : `${f.field}:${f.op}:${f.value}`);
  if (s.sort) {
    q.set('sort', s.sort);
    if (s.order === 'desc') q.set('order', 'desc');
  }
  return q.toString();
}

export const isEmpty = (s: Search) => s.filters.length === 0 && !s.sort;

/**
 * A search read from an address, as written: every filter, readable or not, and the sort. The
 * problems are those of the address as a whole; checkSearch finds the rest. Nothing is dropped or
 * corrected here, so a search that cannot run as written is shown as written.
 */
export interface ReadSearch {
  search: Search;
  problems: string[];
}

export function readSearch(text: string): ReadSearch {
  if (text === TOO_LONG || text.length > MAX_SEARCH_CHARS)
    return { search: { filters: [] }, problems: [TOO_LONG_MESSAGE] };
  const q = new URLSearchParams(text);
  const filters: Entry[] = q.getAll('where').map((where) => {
    const m = /^([^:]+):(equals|startsWith):([\s\S]*)$/.exec(where);
    return m ? { field: m[1]!, op: m[2] as Operator, value: m[3]! } : { unreadable: where };
  });
  const problems: string[] = [];
  const sorts = q.getAll('sort');
  const orders = q.getAll('order');
  const sort = sorts[0] || undefined;
  const order = orders[0];
  if (sorts.length > 1) problems.push('The address names more than one sort; choose one.');
  if (sorts.length === 1 && !sort) problems.push('The address asks for a sort but names no field.');
  if (orders.length > 1) problems.push('The address gives more than one order; choose one.');
  if (order !== undefined && order !== 'asc' && order !== 'desc')
    problems.push(`“${shorten(order)}” is not an order; choose A→Z or Z→A.`);
  else if (order !== undefined && !sort) problems.push('The address gives an order but no sort.');
  return {
    search: {
      filters,
      ...(sort ? { sort } : {}),
      ...(sort && order === 'desc' ? { order: 'desc' as const } : {}),
    },
    problems,
  };
}

export function shorten(text: string): string {
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

/** Why a field is listed but cannot be used, or undefined when it can be. */
export function unusable(f: FieldSummary, purpose: 'search' | 'sort'): string | undefined {
  const verb = purpose === 'search' ? 'searched' : 'sorted';
  if (withheld(f)) return `${capital(f.sensitivity!)}: no role may search or sort on it yet.`;
  if (!INDEXED_KINDS.has(f.kind)) return `Lists and structured values can't be ${verb}.`;
  return undefined;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const acceptsPrefix = (f: FieldSummary) => PREFIX_KINDS.has(f.kind);

/** The fields a search may list: they apply to the type and are flagged for the purpose. */
export function searchFields(
  fields: FieldSummary[],
  assetType: string,
  purpose: 'search' | 'sort',
) {
  const flag = purpose === 'search' ? 'searchable' : 'sortable';
  return fields.filter(
    (f) => (f.appliesTo.length === 0 || f.appliesTo.includes(assetType)) && f.flags.includes(flag),
  );
}

export interface SearchCheck {
  /** One entry per filter: what is wrong with it, if anything. */
  filters: (string | undefined)[];
  sort?: string;
  /** Problems with the search as a whole. */
  general: string[];
}

export const passes = (c: SearchCheck) =>
  c.general.length === 0 && !c.sort && c.filters.every((p) => p === undefined);

/** Everything the screen can tell is wrong with a search before sending it. */
export function checkSearch(
  search: Search,
  fields: FieldSummary[],
  assetType: string,
  typeLabel: string,
): SearchCheck {
  const byName = new Map(fields.map((f) => [f.name, f]));
  const applies = (f: FieldSummary) => f.appliesTo.length === 0 || f.appliesTo.includes(assetType);
  const general: string[] = [];
  if (search.filters.length > MAX_FILTERS)
    general.push(
      `This search has ${search.filters.length} filters; a search may have at most ${MAX_FILTERS}. Remove some, then search.`,
    );
  if (writeSearch(search).length > MAX_SEARCH_CHARS) general.push(TOO_LONG_MESSAGE);
  const filters = search.filters.map((filter) => {
    if (isUnreadable(filter))
      return `“${shorten(filter.unreadable)}” is not a filter Muster can read. Remove it, then add the one you meant.`;
    const f = byName.get(filter.field);
    if (!f || !applies(f)) return `“${shorten(filter.field)}” is not a field of ${typeLabel}.`;
    const blocked = unusable(f, 'search');
    if (blocked) return blocked;
    if (!f.flags.includes('searchable')) return `${f.label} is not searchable.`;
    if (filter.op === 'startsWith' && !acceptsPrefix(f))
      return `${f.label} is a ${f.kind}; use “is”.`;
    return valueProblem(f, filter);
  });
  let sort: string | undefined;
  if (search.sort !== undefined) {
    const f = byName.get(search.sort);
    if (!f || !applies(f)) sort = `“${shorten(search.sort)}” is not a field of ${typeLabel}.`;
    else
      sort =
        unusable(f, 'sort') ??
        (f.flags.includes('sortable') ? undefined : `${f.label} is not sortable.`);
  }
  return { filters, ...(sort ? { sort } : {}), general };
}

function valueProblem(f: FieldSummary, filter: Filter): string | undefined {
  const v = filter.value;
  if (v === '') return 'Enter a value.';
  if (`${filter.field}:${filter.op}:${v}`.length > MAX_FILTER_CHARS)
    return `A filter may be at most ${MAX_FILTER_CHARS.toLocaleString('en-US')} characters.`;
  if (filter.op === 'startsWith') {
    if (new TextEncoder().encode(v.toLowerCase()).length > MAX_PREFIX_BYTES)
      return `“Starts with” text may be at most ${MAX_PREFIX_BYTES} bytes.`;
    return undefined;
  }
  // The same forms the API accepts (backend read/search.ts).
  if (f.kind === 'number' || f.kind === 'integer') {
    if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v)) return `Enter a ${f.kind}.`;
    if (f.kind === 'integer' && !Number.isInteger(Number(v))) return 'Enter a whole number.';
  }
  if (f.kind === 'boolean' && v !== 'true' && v !== 'false') return 'Enter true or false.';
  return undefined;
}

/** Thrown in place of a list request that was replaced, or abandoned, before it was sent. */
export class Superseded extends Error {
  constructor() {
    super('replaced by a newer request');
  }
}

const queues = new WeakMap<object, { running: Promise<unknown>; latest: number }>();

/**
 * One list request at a time per API client, whatever starts it. A request asked for while
 * another runs waits for it, and is never sent if a newer one is asked for meanwhile, or if
 * `abandoned` fires first (its screen went away). A request already sent is left to finish: the
 * browser cannot stop the API's work by abandoning it, so this is what keeps searches from
 * stacking up.
 */
export function oneAtATime<T>(
  owner: object,
  send: () => Promise<T>,
  abandoned?: AbortSignal,
): Promise<T> {
  const queue = queues.get(owner) ?? { running: Promise.resolve(), latest: 0 };
  queues.set(owner, queue);
  const ticket = ++queue.latest;
  const run = queue.running.then(() =>
    ticket === queue.latest && !abandoned?.aborted ? send() : Promise.reject(new Superseded()),
  );
  queue.running = run.catch(() => undefined);
  return run;
}
