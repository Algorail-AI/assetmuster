/**
 * CSV export of one asset type (requirements §11.1; web-ui.md §3, Phase 1): every asset of the
 * type, with the chosen exportable fields in the chosen order. The file is built and escaped
 * here, never in the browser (INV-D6, web-ui.md R12).
 *
 * Fields masked for the caller (above their clearance, or unknown to the schema; see service.ts
 * and ADR-0012) are never exported. The default column set leaves them out, and asking for one by
 * name is refused with 403, as a filter on a field the caller cannot read is. Fields marked
 * `exportable: false` are refused too. Within a column the caller may export, a value the
 * masking rule withholds (one that cannot be verified as recorded under the field's current
 * definition, or held by a record whose own type the field does not apply to) is an empty cell, in
 * the default columns and in named ones alike: the export reads records, not a field's index, so
 * it masks cells rather than refusing the column.
 *
 * Phase 1 exports are synchronous, so a file must fit one gateway response: at most
 * EXPORT_MAX_ROWS assets, MAX_BODY_BYTES of body and EXPORT_TIME_BUDGET_MS of work. Rows are
 * compressed as they are written and the size is checked after every batch, so a type too large
 * to send is refused before it can exhaust memory. Larger exports run in the background in
 * Phase 3 (web-ui.md §3).
 *
 * One deadline, EXPORT_HARD_STOP_MS from the start, bounds everything an export does: every
 * storage call (the schema read and the older revisions its lineage needs, the type listing, the
 * record reads and their retries) is given it, rows are rendered and compressed in steps that
 * check it, and at it the compressor is
 * destroyed and every pending wait on it settles at once, so nothing runs on after the response.
 * Three outcomes are distinct: the work budget spent is 413 (narrow the export); a storage call
 * that timed out before the hard stop is 503 `storage-timeout`; the hard stop is 503
 * `hard-stop`. Both 503s mean "try again". After every step (the schema read, each listing page,
 * each window of record reads, each row, each flush, the final compression) the hard stop is
 * checked first and the work budget second, before anything the step found decides the outcome:
 * an export that reaches 24 seconds is a 503 however it got there, and a step that ends past the
 * budget is a 413 for time, never a 404 or a 413 for size. A failure is classified by when the
 * first one happened, not when the calls cancelled after it settled. A schema that cannot be used
 * is a 503 of its own, `schema-unavailable`, unless its read timed out.
 *
 * Every refusal carries what its audit line may record: a reason code, the asset type only if
 * the schema defines it, the requested column names the schema defines, and how many others
 * were asked for. The type and columns are the caller's text and are never recorded as sent.
 */
import { constants, createGzip } from 'node:zlib';
import type { CompiledSchema, FieldDefinition, Sensitivity } from '@muster/shared';
import { failureCategory } from '../error-log.js';
import type { HttpResponse } from '../http.js';
import { SCHEMA_UNAVAILABLE_MESSAGE, SchemaUnavailable } from '../store/schema-revisions.js';
import {
  fieldMask,
  isObject,
  maskedFields,
  ReadDeadline,
  typeProblem,
  valueRevision,
  type Deadline,
  type ReadResult,
  type ReadStore,
} from './service.js';

/** The most assets one direct export reads. */
export const EXPORT_MAX_ROWS = 25_000;
/**
 * The largest body sent, before base64. Lambda refuses a synchronous response over 6 MB measured
 * on the whole reply; the body is always base64 (4 characters for every 3 bytes), so this keeps
 * the encoded body at 5,000,000 characters and leaves room for the headers.
 */
export const MAX_BODY_BYTES = 3_750_000;
/** Work allowed before an export gives up; the function's timeout is 29 seconds. */
export const EXPORT_TIME_BUDGET_MS = 20_000;
/**
 * Nothing starts after this, and a call still running is cancelled: well inside the function's
 * 29-second timeout, so the function itself answers, and audits, a stalled export.
 */
export const EXPORT_HARD_STOP_MS = 24_000;
/** Asset ids per type-listing query; the listing items are tiny. */
const LIST_PAGE = 1000;
/**
 * Current records per batch read, and batch reads in flight at once. A record can approach
 * DynamoDB's 400 KB item limit, and one made of many tiny nested values can take about 10 MB of
 * memory once read, so a window of 100 records stays inside the export function's 2 GB.
 */
const FETCH_CHUNK = 25;
const FETCH_PARALLEL = 4;

/** Columns every row starts with, and the optional system columns, as [name, label]. */
const FIXED_COLUMNS = [
  ['assetId', 'Asset ID'],
  ['assetType', 'Asset type'],
] as const;
const SYSTEM_COLUMNS = [
  ['lastObservedAt', 'Last observed'],
  ['updatedAt', 'Last updated'],
  ['sourceCount', 'Sources'],
] as const;

/** The fields of an asset type this caller may export, in schema order. */
export function exportableFields(
  schema: CompiledSchema,
  assetType: string,
  clearance: Sensitivity,
): FieldDefinition[] {
  return (schema.fieldsByAssetType.get(assetType) ?? []).filter(
    (f) => f.exportable && !fieldMask(schema, clearance, assetType, f.name),
  );
}

/** The columns an export has when none are named: `includeInDefaultExport`, in schema order. */
export function defaultExportColumns(
  schema: CompiledSchema,
  assetType: string,
  clearance: Sensitivity,
): string[] {
  return exportableFields(schema, assetType, clearance)
    .filter((f) => f.includeInDefaultExport)
    .map((f) => f.name);
}

/**
 * Characters that start a formula in a spreadsheet (OWASP "CSV injection"), with their full-width
 * forms, which some spreadsheets fold to the ASCII ones.
 */
const TRIGGERS = new Set(['=', '+', '-', '@', '\uFF1D', '\uFF0B', '\uFF0D', '\uFF20']);
const HAS_TRIGGER = /[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/;
/**
 * Where a spreadsheet may start a new cell when it reads the file with another separator or loses
 * track of the quoting: Excel set to a semicolon list separator splits on `;`, for example.
 */
const BREAKS = new Set([';', ',', '\t', '\r', '\n']);
/**
 * Characters a spreadsheet skips or drops before a formula: spaces, controls (NUL), invisibles,
 * and the double quote, which a parser that lost track of the quoting consumes.
 */
const IGNORABLE = /^[\s\p{Z}\p{Cc}\p{Cf}"]$/u;
const CONTROL_START = /^[\p{Cc}\p{Cf}]/u;

/**
 * Text with an apostrophe before every formula character a spreadsheet could act on, once
 * ignorable characters are skipped: at the start of the cell (the apostrophe goes first, where
 * spreadsheets hide it) and after every break. A cell that starts with a control or invisible
 * character gets a leading apostrophe too. One pass, linear in the length: the text is untrusted.
 */
export function defuse(text: string): string {
  let lead = CONTROL_START.test(text);
  if (!HAS_TRIGGER.test(text)) return lead ? `'${text}` : text;
  let out = '';
  let start = true;
  let broken = false;
  for (const ch of text) {
    if (start && TRIGGERS.has(ch)) {
      if (broken) out += "'";
      else lead = true;
      start = false;
    } else if (BREAKS.has(ch)) {
      start = true;
      broken = true;
    } else if (!IGNORABLE.test(ch)) start = false;
    out += ch;
  }
  return lead ? `'${out}` : out;
}

/**
 * One cell, quoted for RFC 4180. Text is defused first, so a spreadsheet shows it as the text it
 * is. Numbers and booleans are written as they are: a value the schema validated as a number
 * cannot be a formula.
 */
export function csvCell(value: string, text = true): string {
  if (value === '') return '';
  const safe = text ? defuse(value) : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** A stored value as cell text: lists joined with "; ", objects (and artifact references) as JSON. */
function cellOf(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return csvCell(String(value), false);
  if (typeof value === 'string') return csvCell(value);
  if (Array.isArray(value))
    return csvCell(
      value
        .map((v) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? '')))
        .join('; '),
    );
  return csvCell(JSON.stringify(value));
}

const line = (cells: string[]) => `${cells.join(',')}\r\n`;

export interface ExportQuery {
  type?: string;
  /** Comma-separated field names in column order; absent means the default export columns. */
  columns?: string;
  /** `label` (default) or `name`: what the header row shows. */
  header?: string;
  /** `true` adds last observed, last updated and source count. */
  system?: string;
}

/** Why an export ended as it did: the `reason` of its finished audit line. */
export type ExportReason =
  | 'exported'
  | 'no-schema'
  | 'type-missing'
  | 'type-unknown'
  | 'header-invalid'
  | 'system-invalid'
  | 'column-unknown'
  | 'column-masked'
  | 'column-not-exportable'
  | 'column-repeated'
  | 'too-many-rows'
  | 'too-large'
  | 'too-slow'
  | 'storage-timeout'
  | 'hard-stop'
  | 'schema-unavailable';

/**
 * What a refused or unfinished export's audit line may record: names the schema defines, and a
 * count of the rest, never the caller's text as sent.
 */
export interface ExportAudit {
  reason: ExportReason;
  /** The requested asset type, only when the schema defines it. */
  assetType?: string;
  /** The requested column names the schema defines, once each, in the order asked. */
  columns?: string[];
  /** How many other column names were asked for. */
  unknownColumns?: number;
}

/** An export that produced no file, with its answer and its audit. */
export type ExportRefusal = ReadResult & { audit: ExportAudit };

export type ExportResult =
  | ExportRefusal
  | {
      statusCode: 200;
      /** The file as the response body: gzip-compressed when `gzip`. */
      body: Buffer;
      gzip: boolean;
      filename: string;
      assetType: string;
      columns: string[];
      header: 'label' | 'name';
      system: boolean;
      rows: number;
    };

/** Where the file is written: compressed as it goes, or kept as it is. */
export interface Sink {
  write(text: string): void;
  /** Bytes of body so far, every write processed. */
  settle(): Promise<number>;
  finish(): Promise<Buffer>;
  /** Drop the file; any wait still pending settles at once. Safe to repeat. */
  discard(): void;
}

function plainSink(): Sink {
  const parts: Buffer[] = [];
  let bytes = 0;
  return {
    write(text) {
      const b = Buffer.from(text, 'utf8');
      parts.push(b);
      bytes += b.length;
    },
    settle: async () => bytes,
    finish: async () => Buffer.concat(parts),
    discard: () => void (parts.length = 0),
  };
}

/**
 * The file, gzip-compressed as it is written. At the deadline, or when discarded, the compressor
 * is destroyed and every wait on it (a flush, the finish) settles at once with the deadline's
 * error, so nothing is left running after the response; a wait asked for later fails at once.
 */
export function compressedSink(deadline: Deadline): Sink {
  const gz = createGzip();
  const parts: Buffer[] = [];
  let bytes = 0;
  gz.on('data', (b: Buffer) => {
    parts.push(b);
    bytes += b.length;
  });
  const ended = new Promise<void>((resolve, reject) => {
    gz.on('end', resolve);
    gz.on('error', reject);
  });
  // Nothing awaits it once the sink is closed: a late error must not go unhandled.
  ended.catch(() => undefined);
  let closedWith: Error | undefined;
  const pending = new Set<(err: Error) => void>();
  const close = (err: Error) => {
    if (closedWith) return;
    closedWith = err;
    deadline.signal.removeEventListener('abort', atDeadline);
    gz.destroy();
    for (const fail of pending) fail(err);
    pending.clear();
  };
  const atDeadline = () => close(new ReadDeadline());
  deadline.signal.addEventListener('abort', atDeadline, { once: true });
  if (deadline.signal.aborted) atDeadline();
  /** A wait on the compressor that the deadline or a discard can end early. */
  const wait = <T>(start: (resolve: (v: T) => void, reject: (e: unknown) => void) => void) =>
    new Promise<T>((resolve, reject) => {
      if (closedWith) return reject(closedWith);
      const fail = (err: Error) => reject(err);
      pending.add(fail);
      start(
        (v) => {
          pending.delete(fail);
          resolve(v);
        },
        (e) => {
          pending.delete(fail);
          reject(e);
        },
      );
    });
  return {
    write: (text) => {
      if (!closedWith) gz.write(text);
    },
    // A sync flush hands over everything written so far without resetting the compression.
    settle: () => wait<number>((resolve) => gz.flush(constants.Z_SYNC_FLUSH, () => resolve(bytes))),
    finish: () =>
      wait<Buffer>((resolve, reject) => {
        ended.then(() => {
          deadline.signal.removeEventListener('abort', atDeadline);
          resolve(Buffer.concat(parts));
        }, reject);
        gz.end();
      }),
    discard: () => close(new Error('the export file was discarded')),
  };
}

/** The audit of a refusal, from the query as asked and the schema, when there is one. */
function auditOf(
  reason: ExportReason,
  query: ExportQuery,
  schema: CompiledSchema | undefined,
): ExportAudit {
  const requested = query.columns ? query.columns.split(',') : [];
  const known = [...new Set(requested.filter((n) => schema?.fields.has(n)))];
  return {
    reason,
    ...(query.type !== undefined && schema?.assetTypes.has(query.type)
      ? { assetType: query.type }
      : {}),
    ...(query.columns !== undefined
      ? {
          columns: known,
          unknownColumns: requested.filter((n) => !schema?.fields.has(n)).length,
        }
      : {}),
  };
}

/** A refusal without its audit yet: the export adds it once it knows the schema. */
interface Refused {
  refused: ReadResult;
  reason: ExportReason;
}

function bad(path: string, message: string, reason: ExportReason, statusCode = 400): Refused {
  return {
    refused: { statusCode, body: { error: message, problems: [{ path, message }] } },
    reason,
  };
}

const isRefused = (v: unknown): v is Refused =>
  typeof v === 'object' && v !== null && 'refused' in v;

/** The named columns, checked against the schema; a refusal names the first bad one. */
function chooseColumns(
  schema: CompiledSchema,
  assetType: string,
  raw: string | undefined,
  clearance: Sensitivity,
): string[] | Refused {
  if (raw === undefined) return defaultExportColumns(schema, assetType, clearance);
  if (raw === '') return [];
  const names = raw.split(',');
  const applicable = new Set((schema.fieldsByAssetType.get(assetType) ?? []).map((f) => f.name));
  const seen = new Set<string>();
  for (const name of names) {
    // Checked before anything else, so the reply never says more about a field than its name.
    // The name is the caller's text: the reply names only the asset type, which the schema has.
    if (!applicable.has(name))
      return bad('columns', `not a field of ${assetType}`, 'column-unknown');
    if (fieldMask(schema, clearance, assetType, name))
      return bad('columns', `you may not export '${name}'`, 'column-masked', 403);
    if (!schema.fields.get(name)!.exportable)
      return bad(
        'columns',
        `'${name}' is not exportable in the active schema`,
        'column-not-exportable',
      );
    if (seen.has(name)) return bad('columns', `'${name}' is named twice`, 'column-repeated');
    seen.add(name);
  }
  return names;
}

/** The asset ids of a type in key order; a refusal when there are too many or time runs out. */
async function listAll(
  store: ReadStore,
  assetType: string,
  overtime: () => Refused | undefined,
  deadline: Deadline,
  timed: <T>(call: Promise<T>) => Promise<T>,
): Promise<string[] | Refused> {
  const ids: string[] = [];
  let startAfter: string | undefined;
  for (;;) {
    const over = overtime();
    if (over) return over;
    const page = await timed(store.listType(assetType, startAfter, LIST_PAGE, deadline));
    // A page that ended past either limit is not counted: the clock decides, not the rows.
    const late = overtime();
    if (late) return late;
    ids.push(...page.assetIds);
    if (ids.length > EXPORT_MAX_ROWS)
      return bad(
        'type',
        `${assetType} has more than ${EXPORT_MAX_ROWS} assets, the most a direct export reads`,
        'too-many-rows',
        413,
      );
    if (!page.more || page.assetIds.length === 0) return ids;
    startAfter = page.assetIds.at(-1);
  }
}

const tooLarge = () =>
  bad(
    'type',
    'the file is too large for a direct download; choose fewer columns',
    'too-large',
    413,
  );
const tooSlow = () =>
  bad(
    'type',
    'the export did not finish in time; the type is too large for a direct download',
    'too-slow',
    413,
  );

/** Why an export answers 503: nothing is wrong with the request, so try again. */
type Unavailable = 'storage-timeout' | 'hard-stop' | 'schema-unavailable';

const UNAVAILABLE: Record<Unavailable, string> = {
  'storage-timeout': 'the inventory did not answer in time; try again',
  'hard-stop': 'the export ran out of time; try again',
  'schema-unavailable': SCHEMA_UNAVAILABLE_MESSAGE,
};

function unavailable(reason: Unavailable): ReadResult {
  return { statusCode: 503, body: { error: UNAVAILABLE[reason], reason } };
}

/** The hard stop as a refusal, for a step that finished after it. */
const hardStop = (): Refused => ({ refused: unavailable('hard-stop'), reason: 'hard-stop' });

/** Every call settles before the window goes on; the first failure, if any, stops the rest. */
async function allOrFirstFailure<T>(calls: (() => Promise<T>)[], stop: () => void): Promise<T[]> {
  let first: { error: unknown } | undefined;
  const results = await Promise.allSettled(
    calls.map((call) =>
      call().catch((error: unknown) => {
        if (!first) {
          first = { error };
          // The others are cancelled: they settle at once rather than run on.
          stop();
        }
        throw error;
      }),
    ),
  );
  if (first) throw first.error;
  return results.map((r) => (r as PromiseFulfilledResult<T>).value);
}

export interface ExportOptions {
  now: Date;
  gzip: boolean;
  clearance: Sensitivity;
  /** Milliseconds, for the work budget and the hard stop; tests set it. */
  clock?: () => number;
  /** The compressed file's sink; tests set it to time the compression. */
  sink?: (deadline: Deadline) => Sink;
}

/**
 * The export, bounded by one deadline (module comment). A refusal, the work budget, and either
 * kind of 503 come back as an ExportRefusal with its audit; anything else that fails is thrown,
 * after every call still running has been cancelled and the file discarded.
 */
export async function exportAssets(
  store: ReadStore,
  query: ExportQuery,
  options: ExportOptions,
): Promise<ExportResult> {
  const clock = options.clock ?? Date.now;
  const began = clock();
  const stopping = new AbortController();
  const timer = setTimeout(() => stopping.abort(), EXPORT_HARD_STOP_MS);
  const run: Run = { stop: () => stopping.abort() };
  const deadline: Deadline = {
    expired: () => clock() - began >= EXPORT_HARD_STOP_MS,
    signal: stopping.signal,
    // A read among parallel ones (the schema's older revisions) is timed when it fails, not when
    // the reads it cancelled have settled, which can be after the hard stop.
    noteFailure: () => {
      run.failedAt ??= clock();
    },
  };
  try {
    const result = await exportWithin(store, query, options, clock, began, deadline, run);
    if (!isRefused(result)) return result;
    return { ...result.refused, audit: auditOf(result.reason, query, run.schema) };
  } catch (err) {
    const reason = unavailableReason(err, (run.failedAt ?? clock()) - began);
    if (!reason) throw err;
    return { ...unavailable(reason), audit: auditOf(reason, query, run.schema) };
  } finally {
    clearTimeout(timer);
    // Whatever is still running stops here: a storage call is cancelled, and the compressor is
    // destroyed with every wait on it settled. After a finished file this changes nothing.
    run.sink?.discard();
    stopping.abort();
  }
}

/**
 * Why a failed export answers 503, from its first failure and how far into the export that
 * happened; undefined for anything else, which is thrown (a 500). The hard stop, in any call or
 * step, is `hard-stop`. A storage call that timed out on its own (a schema read included) is
 * `storage-timeout` if it did so before the hard stop. A schema that cannot be used is
 * `schema-unavailable`.
 */
function unavailableReason(err: unknown, elapsed: number): Unavailable | undefined {
  if (err instanceof ReadDeadline) return 'hard-stop';
  const cause = err instanceof SchemaUnavailable && err.cause !== undefined ? err.cause : err;
  if (cause instanceof ReadDeadline) return 'hard-stop';
  if (failureCategory(cause) === 'timeout')
    return elapsed >= EXPORT_HARD_STOP_MS ? 'hard-stop' : 'storage-timeout';
  if (err instanceof SchemaUnavailable) return 'schema-unavailable';
  return undefined;
}

/** What an export has set up so far, for its ending. */
interface Run {
  stop: () => void;
  schema?: CompiledSchema;
  sink?: Sink;
  /** The clock when the first storage call failed: what decides the 503's reason. */
  failedAt?: number;
}

async function exportWithin(
  store: ReadStore,
  query: ExportQuery,
  options: ExportOptions,
  clock: () => number,
  began: number,
  deadline: Deadline,
  run: Run,
): Promise<ExportResult | Refused> {
  /** The hard stop first, then the work budget: a step that ended past either is not used. */
  const overtime = (): Refused | undefined => {
    const spent = clock() - began;
    if (spent >= EXPORT_HARD_STOP_MS) return hardStop();
    if (spent > EXPORT_TIME_BUDGET_MS) return tooSlow();
    return undefined;
  };
  /** A storage call, with the time of the export's first failure kept for its classification. */
  const timed = <T>(call: Promise<T>): Promise<T> =>
    call.catch((err: unknown) => {
      run.failedAt ??= clock();
      throw err;
    });
  // The schema read includes the older revisions its lineage needs, under the same deadline.
  const active = await timed(store.getActiveSchema(deadline));
  if (active) run.schema = active.compiled;
  // A schema read that ended past either limit decides the outcome before what it found does:
  // no schema at the hard stop is a 503, never a 404.
  const afterSchema = overtime();
  if (afterSchema) return afterSchema;
  if (!active)
    return {
      refused: { statusCode: 404, body: { error: 'no active schema' } },
      reason: 'no-schema',
    };
  const schema = active.compiled;
  const masking = maskedFields(active, options.clearance);
  const refused = typeProblem(schema, query.type);
  if (refused) return { refused, reason: query.type ? 'type-unknown' : 'type-missing' };
  const assetType = query.type!;
  const header = query.header ?? 'label';
  if (header !== 'label' && header !== 'name')
    return bad('header', 'header is label or name', 'header-invalid');
  const system = query.system ?? 'false';
  if (system !== 'true' && system !== 'false')
    return bad('system', 'system is true or false', 'system-invalid');
  const columns = chooseColumns(schema, assetType, query.columns, options.clearance);
  if (!Array.isArray(columns)) return columns;

  const ids = await listAll(store, assetType, overtime, deadline, timed);
  if (!Array.isArray(ids)) return ids;

  const heading = [
    ...FIXED_COLUMNS.map(([name, label]) => (header === 'name' ? name : label)),
    ...columns.map((c) => (header === 'name' ? c : schema.fields.get(c)!.label)),
    ...(system === 'true' ? SYSTEM_COLUMNS.map(([n, l]) => (header === 'name' ? n : l)) : []),
  ];
  const sink = options.gzip ? (options.sink ?? compressedSink)(deadline) : plainSink();
  run.sink = sink;
  // A byte-order mark, so spreadsheets read the file as UTF-8.
  sink.write('\uFEFF' + line(heading.map((h) => csvCell(h))));
  const window = FETCH_CHUNK * FETCH_PARALLEL;
  for (let i = 0; i < ids.length; i += window) {
    const over = overtime();
    if (over) return over;
    const slice = ids.slice(i, i + window);
    const chunks: string[][] = [];
    for (let j = 0; j < slice.length; j += FETCH_CHUNK)
      chunks.push(slice.slice(j, j + FETCH_CHUNK));
    const found = await allOrFirstFailure(
      chunks.map((c) => () => timed(store.getCurrent(c, deadline))),
      run.stop,
    );
    const read = overtime();
    if (read) return read;
    const records = new Map(found.flatMap((m) => [...m]));
    for (const assetId of slice) {
      // A record can be large, so rendering checks the time row by row.
      const late = overtime();
      if (late) return late;
      // A listed asset whose record is moments behind still gets its row, with empty values.
      const r = records.get(assetId);
      const attributes = isObject(r?.attributes) ? r.attributes : {};
      // A value the rule withholds, for the record's own type and the value's own revision, is
      // an empty cell.
      const cell = (c: string) => {
        if (!Object.hasOwn(attributes, c)) return '';
        const entry = attributes[c];
        const provenance = isObject(entry) ? entry.provenance : undefined;
        if (masking.value(r?.assetType, c, () => valueRevision(provenance))) return '';
        return cellOf(isObject(entry) ? entry.value : undefined);
      };
      const cells = [csvCell(assetId), csvCell(assetType), ...columns.map(cell)];
      if (system === 'true')
        cells.push(
          cellOf(typeof r?.lastObservedAt === 'string' ? r.lastObservedAt : undefined),
          cellOf(typeof r?.updatedAt === 'string' ? r.updatedAt : undefined),
          r ? cellOf(Array.isArray(r.sources) ? r.sources.length : 0) : '',
        );
      sink.write(line(cells));
    }
    // Checked after every window, so a file too large to send stops before it fills the memory;
    // a flush that ended past either limit is decided by the clock first.
    const bytes = await sink.settle();
    const flushed = overtime();
    if (flushed) return flushed;
    if (bytes > MAX_BODY_BYTES) return tooLarge();
  }
  // The final compression starts only inside the budget (an export with no rows reaches it
  // without a window's check), and counts too, before the size: a reply after the budget could
  // miss the function's timeout.
  const beforeFinish = overtime();
  if (beforeFinish) return beforeFinish;
  const body = await sink.finish();
  const after = overtime();
  if (after) return after;
  if (body.length > MAX_BODY_BYTES) return tooLarge();

  const stamp = options.now.toISOString().slice(0, 16).replace(':', '');
  return {
    statusCode: 200,
    body,
    gzip: options.gzip,
    filename: `muster-${assetType}-${stamp}Z.csv`,
    assetType,
    columns,
    header,
    system: system === 'true',
    rows: ids.length,
  };
}

/** True when an Accept-Encoding header lists gzip without refusing it (`q=0`). */
export function acceptsGzip(header: string | undefined): boolean {
  return (header ?? '').split(',').some((part) => {
    const [name, ...params] = part.split(';').map((p) => p.trim().toLowerCase());
    if (name !== 'gzip') return false;
    const q = params.find((p) => p.startsWith('q='));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

/** A finished file as the gateway response; always base64, which Lambda requires for binary. */
export function csvResponse(
  file: Extract<ExportResult, { body: Buffer }>,
  requestId: string,
): HttpResponse {
  return {
    statusCode: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${file.filename}"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-request-id': requestId,
      vary: 'accept-encoding',
      ...(file.gzip ? { 'content-encoding': 'gzip' } : {}),
    },
    body: file.body.toString('base64'),
    isBase64Encoded: true,
  };
}
