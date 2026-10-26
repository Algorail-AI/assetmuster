/**
 * CSV export of one asset type (requirements §11.1; web-ui.md §3, Phase 1): every asset of the
 * type, with the chosen exportable fields in the chosen order. The file is built and escaped
 * here, never in the browser (INV-D6, web-ui.md R12).
 *
 * Masked fields (confidential, restricted, or unknown to the schema; see service.ts) are never
 * exported. They are not offered as columns, and asking for one is refused with 403, the way
 * ADR-0012 (proposed) refuses a predicate on a field the caller cannot read. Fields marked
 * `exportable: false` are refused too.
 *
 * Phase 1 exports are synchronous, so a file must fit one gateway response: at most
 * EXPORT_MAX_ROWS assets and MAX_RESPONSE_BYTES on the wire. Larger exports run in the
 * background in Phase 3 (web-ui.md §3).
 */
import { gzipSync } from 'node:zlib';
import type { CompiledSchema, FieldDefinition } from '@muster/shared';
import type { HttpResponse } from '../http.js';
import { maskedFields, typeProblem, type ReadResult, type ReadStore } from './service.js';

/** The most assets one direct export reads. */
export const EXPORT_MAX_ROWS = 25_000;
/**
 * The largest response body sent. Lambda refuses a synchronous response over 6 MB, measured on
 * the whole reply, so this leaves room for the headers and the JSON around the body.
 */
export const MAX_RESPONSE_BYTES = 5_000_000;
/** Asset ids per type-listing query; the listing items are tiny. */
const LIST_PAGE = 1000;
/** Current records per batch read, and batch reads in flight at once. */
const FETCH_CHUNK = 100;
const FETCH_PARALLEL = 8;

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

/** The fields of an asset type that may be exported, in schema order. */
export function exportableFields(schema: CompiledSchema, assetType: string): FieldDefinition[] {
  const isMasked = maskedFields(schema);
  return (schema.fieldsByAssetType.get(assetType) ?? []).filter(
    (f) => f.exportable && !isMasked(f.name),
  );
}

/** The columns an export has when none are named: `includeInDefaultExport`, in schema order. */
export function defaultExportColumns(schema: CompiledSchema, assetType: string): string[] {
  return exportableFields(schema, assetType)
    .filter((f) => f.includeInDefaultExport)
    .map((f) => f.name);
}

/**
 * Characters that make a spreadsheet read a cell as a formula (OWASP "CSV injection"), plus their
 * full-width forms, which some spreadsheets fold to the ASCII ones.
 */
const FORMULA_START = /^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r\n]/;

/**
 * One cell, quoted for RFC 4180. Text that a spreadsheet would run as a formula gets a leading
 * apostrophe, so it shows as the text it is. Numbers and booleans are written as they are: a
 * value the schema validated as a number cannot be a formula.
 */
export function csvCell(value: string, text = true): string {
  if (value === '') return '';
  const safe = text && FORMULA_START.test(value) ? `'${value}` : value;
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
      csv: string;
      filename: string;
      assetType: string;
      columns: string[];
      header: 'label' | 'name';
      system: boolean;
      rows: number;
    };

function bad(path: string, message: string, statusCode = 400): ReadResult {
  return { statusCode, body: { error: message, problems: [{ path, message }] } };
}

/** The named columns, checked against the schema; a refusal names the first bad one. */
function chooseColumns(
  schema: CompiledSchema,
  assetType: string,
  raw: string | undefined,
): string[] | ReadResult {
  if (raw === undefined) return defaultExportColumns(schema, assetType);
  if (raw === '') return [];
  const names = raw.split(',');
  const isMasked = maskedFields(schema);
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

/** The asset ids of a type in key order, or undefined when there are more than the cap. */
async function listAll(store: ReadStore, assetType: string): Promise<string[] | undefined> {
  const ids: string[] = [];
  let startAfter: string | undefined;
  for (;;) {
    const page = await store.listType(assetType, startAfter, LIST_PAGE);
    ids.push(...page.assetIds);
    if (ids.length > EXPORT_MAX_ROWS) return undefined;
    if (!page.more || page.assetIds.length === 0) return ids;
    startAfter = page.assetIds.at(-1);
  }
}

export async function exportAssets(
  store: ReadStore,
  query: ExportQuery,
  now: Date,
): Promise<ExportResult> {
  const schema = await store.getActiveSchema();
  if (!schema) return { statusCode: 404, body: { error: 'no active schema' } };
  const refused = typeProblem(schema, query.type);
  if (refused) return refused;
  const assetType = query.type!;
  const header = query.header ?? 'label';
  if (header !== 'label' && header !== 'name') return bad('header', 'header is label or name');
  const system = query.system ?? 'false';
  if (system !== 'true' && system !== 'false') return bad('system', 'system is true or false');
  const columns = chooseColumns(schema, assetType, query.columns);
  if (!Array.isArray(columns)) return columns;

  const ids = await listAll(store, assetType);
  if (!ids)
    return bad(
      'type',
      `${assetType} has more than ${EXPORT_MAX_ROWS} assets, the most a direct export reads`,
      413,
    );

  const heading = [
    ...FIXED_COLUMNS.map(([name, label]) => (header === 'name' ? name : label)),
    ...columns.map((c) => (header === 'name' ? c : schema.fields.get(c)!.label)),
    ...(system === 'true' ? SYSTEM_COLUMNS.map(([n, l]) => (header === 'name' ? n : l)) : []),
  ];
  // A byte-order mark, so spreadsheets read the file as UTF-8.
  const out: string[] = ['\uFEFF', line(heading.map((h) => csvCell(h)))];
  const window = FETCH_CHUNK * FETCH_PARALLEL;
  for (let i = 0; i < ids.length; i += window) {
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
      out.push(line(cells));
    }
  }

  const stamp = now.toISOString().slice(0, 16).replace(':', '');
  return {
    statusCode: 200,
    csv: out.join(''),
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

/**
 * The file as a gateway response: gzip-compressed when the caller accepts it (browsers always
 * do), base64 as Lambda requires for binary. Undefined when it is too large to send.
 */
export function csvResponse(
  csv: string,
  filename: string,
  acceptEncoding: string | undefined,
  requestId: string,
): HttpResponse | undefined {
  const headers: Record<string, string> = {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-request-id': requestId,
    vary: 'accept-encoding',
  };
  if (acceptsGzip(acceptEncoding)) {
    const body = gzipSync(Buffer.from(csv, 'utf8')).toString('base64');
    if (body.length > MAX_RESPONSE_BYTES) return undefined;
    return {
      statusCode: 200,
      headers: { ...headers, 'content-encoding': 'gzip' },
      body,
      isBase64Encoded: true,
    };
  }
  if (Buffer.byteLength(csv, 'utf8') > MAX_RESPONSE_BYTES) return undefined;
  return { statusCode: 200, headers, body: csv };
}
