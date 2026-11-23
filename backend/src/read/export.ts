/**
 * CSV export of one asset type (requirements §11.1; web-ui.md §3, Phase 1): every asset of the
 * type, with the chosen exportable fields in the chosen order. The file is built and escaped
 * here, never in the browser (INV-D6, web-ui.md R12).
 *
 * Fields masked for the caller (above their clearance, or unknown to the schema; see service.ts
 * and ADR-0012) are never exported. The default column set leaves them out, and asking for one by
 * name is refused with 403, as a filter on a field the caller cannot read is. Fields marked
 * `exportable: false` are refused too.
 *
 * Phase 1 exports are synchronous, so a file must fit one gateway response: at most
 * EXPORT_MAX_ROWS assets, MAX_BODY_BYTES of body and EXPORT_TIME_BUDGET_MS of work. Rows are
 * compressed as they are written and the size is checked after every batch, so a type too large
 * to send is refused before it can exhaust memory. Larger exports run in the background in
 * Phase 3 (web-ui.md §3).
 */
import { constants, createGzip } from 'node:zlib';
import type { CompiledSchema, FieldDefinition, Sensitivity } from '@muster/shared';
import type { HttpResponse } from '../http.js';
import { maskedFields, typeProblem, type ReadResult, type ReadStore } from './service.js';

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
  const isMasked = maskedFields(schema, clearance);
  return (schema.fieldsByAssetType.get(assetType) ?? []).filter(
    (f) => f.exportable && !isMasked(f.name),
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

export type ExportResult =
  | ReadResult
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
interface Sink {
  write(text: string): void;
  /** Bytes of body so far, every write processed. */
  settle(): Promise<number>;
  finish(): Promise<Buffer>;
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

function gzipSink(): Sink {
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
  return {
    write: (text) => void gz.write(text),
    // A sync flush hands over everything written so far without resetting the compression.
    settle: () => new Promise((resolve) => gz.flush(constants.Z_SYNC_FLUSH, () => resolve(bytes))),
    async finish() {
      gz.end();
      await ended;
      return Buffer.concat(parts);
    },
    discard: () => gz.destroy(),
  };
}

function bad(path: string, message: string, statusCode = 400): ReadResult {
  return { statusCode, body: { error: message, problems: [{ path, message }] } };
}

/** The named columns, checked against the schema; a refusal names the first bad one. */
function chooseColumns(
  schema: CompiledSchema,
  assetType: string,
  raw: string | undefined,
  clearance: Sensitivity,
): string[] | ReadResult {
  if (raw === undefined) return defaultExportColumns(schema, assetType, clearance);
  if (raw === '') return [];
  const names = raw.split(',');
  const isMasked = maskedFields(schema, clearance);
  const applicable = new Set((schema.fieldsByAssetType.get(assetType) ?? []).map((f) => f.name));
  const seen = new Set<string>();
  for (const name of names) {
    // Checked before anything else, so the reply never says more about a field than its name.
    if (!applicable.has(name))
      return bad('columns', `'${name.slice(0, 64)}' is not a field of ${assetType}`);
    if (isMasked(name)) return bad('columns', `you may not export '${name}'`, 403);
    if (!schema.fields.get(name)!.exportable)
      return bad('columns', `'${name}' is not exportable in the active schema`);
    if (seen.has(name)) return bad('columns', `'${name}' is named twice`);
    seen.add(name);
  }
  return names;
}

/** The asset ids of a type in key order; a refusal when there are too many or time runs out. */
async function listAll(
  store: ReadStore,
  assetType: string,
  late: () => boolean,
): Promise<string[] | ReadResult> {
  const ids: string[] = [];
  let startAfter: string | undefined;
  for (;;) {
    if (late()) return tooSlow;
    const page = await store.listType(assetType, startAfter, LIST_PAGE);
    ids.push(...page.assetIds);
    if (ids.length > EXPORT_MAX_ROWS)
      return bad(
        'type',
        `${assetType} has more than ${EXPORT_MAX_ROWS} assets, the most a direct export reads`,
        413,
      );
    if (!page.more || page.assetIds.length === 0) return ids;
    startAfter = page.assetIds.at(-1);
  }
}

const tooLarge = bad(
  'type',
  'the file is too large for a direct download; choose fewer columns',
  413,
);
const tooSlow = bad(
  'type',
  'the export did not finish in time; the type is too large for a direct download',
  413,
);

export async function exportAssets(
  store: ReadStore,
  query: ExportQuery,
  options: { now: Date; gzip: boolean; clearance: Sensitivity; clock?: () => number },
): Promise<ExportResult> {
  const clock = options.clock ?? Date.now;
  const began = clock();
  const late = () => clock() - began > EXPORT_TIME_BUDGET_MS;
  const schema = await store.getActiveSchema();
  if (!schema) return { statusCode: 404, body: { error: 'no active schema' } };
  const refused = typeProblem(schema, query.type);
  if (refused) return refused;
  const assetType = query.type!;
  const header = query.header ?? 'label';
  if (header !== 'label' && header !== 'name') return bad('header', 'header is label or name');
  const system = query.system ?? 'false';
  if (system !== 'true' && system !== 'false') return bad('system', 'system is true or false');
  const columns = chooseColumns(schema, assetType, query.columns, options.clearance);
  if (!Array.isArray(columns)) return columns;

  const ids = await listAll(store, assetType, late);
  if (!Array.isArray(ids)) return ids;

  const heading = [
    ...FIXED_COLUMNS.map(([name, label]) => (header === 'name' ? name : label)),
    ...columns.map((c) => (header === 'name' ? c : schema.fields.get(c)!.label)),
    ...(system === 'true' ? SYSTEM_COLUMNS.map(([n, l]) => (header === 'name' ? n : l)) : []),
  ];
  const sink = options.gzip ? gzipSink() : plainSink();
  // A byte-order mark, so spreadsheets read the file as UTF-8.
  sink.write('\uFEFF' + line(heading.map((h) => csvCell(h))));
  const window = FETCH_CHUNK * FETCH_PARALLEL;
  for (let i = 0; i < ids.length; i += window) {
    if (late()) {
      sink.discard();
      return tooSlow;
    }
    const slice = ids.slice(i, i + window);
    const chunks: string[][] = [];
    for (let j = 0; j < slice.length; j += FETCH_CHUNK)
      chunks.push(slice.slice(j, j + FETCH_CHUNK));
    const found = await Promise.all(chunks.map((c) => store.getCurrent(c)));
    const records = new Map(found.flatMap((m) => [...m]));
    for (const assetId of slice) {
      // A listed asset whose record is moments behind still gets its row, with empty values.
      const r = records.get(assetId);
      const attributes = (r?.attributes ?? {}) as Record<string, { value?: unknown } | undefined>;
      const cells = [
        csvCell(assetId),
        csvCell(assetType),
        ...columns.map((c) => cellOf(attributes[c]?.value)),
      ];
      if (system === 'true')
        cells.push(
          cellOf(typeof r?.lastObservedAt === 'string' ? r.lastObservedAt : undefined),
          cellOf(typeof r?.updatedAt === 'string' ? r.updatedAt : undefined),
          r ? cellOf(Array.isArray(r.sources) ? r.sources.length : 0) : '',
        );
      sink.write(line(cells));
    }
    // Checked after every window, so a file too large to send stops before it fills the memory.
    if ((await sink.settle()) > MAX_BODY_BYTES) {
      sink.discard();
      return tooLarge;
    }
  }
  // The last window's reads count too: a reply after the budget could miss the function's timeout.
  if (late()) {
    sink.discard();
    return tooSlow;
  }
  const body = await sink.finish();
  if (body.length > MAX_BODY_BYTES) return tooLarge;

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
