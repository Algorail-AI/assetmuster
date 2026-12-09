/**
 * The inventory read API (ADR-0015; data-model access patterns A1 and A2): list assets of a type
 * with an opaque cursor, and read one asset with provenance.
 *
 * Masking (ADR-0012): a field above the caller's clearance comes back as `{"masked": true}`, with
 * no value and no provenance. The caller's clearance is computed from their roles (clearance.ts)
 * before any route runs; masking follows the active schema at read time. A field the active
 * schema does not define is masked for every caller, so an unknown field fails closed.
 */
import { isCleared, type CompiledSchema, type Sensitivity } from '@muster/shared';
import { isUlid } from '../ids.js';

export interface ReadStore {
  /**
   * Asset ids of a type in key order, after `startAfter`, at most `limit`; `more` when another
   * page exists. With a deadline, as getCurrent.
   */
  listType(
    assetType: string,
    startAfter: string | undefined,
    limit: number,
    deadline?: Deadline,
  ): Promise<{ assetIds: string[]; more: boolean }>;
  /**
   * Current records by asset id; absent ids are missing from the map. With a deadline, no read or
   * retry starts once it has passed and a read still running is cancelled: ReadDeadline is thrown.
   */
  getCurrent(
    assetIds: string[],
    deadline?: Deadline,
  ): Promise<Map<string, Record<string, unknown>>>;
  /** The active schema, compiled. With a deadline, as getCurrent. */
  getActiveSchema(deadline?: Deadline): Promise<CompiledSchema | undefined>;
}

/**
 * A request's hard stop (a search's or an export's): no call starts once it has passed, and one
 * still running is cancelled.
 */
export interface Deadline {
  expired(): boolean;
  /** Fires at the stop; the store hands it to each DynamoDB call. */
  signal: AbortSignal;
}

/** A read gave up because its caller's deadline passed; nothing it read is returned. */
export class ReadDeadline extends Error {
  constructor() {
    super('the read ran out of time');
    this.name = 'ReadDeadline';
  }
}

export interface ReadResult {
  statusCode: number;
  body: unknown;
}

export const DEFAULT_PAGE = 25;
export const MAX_PAGE = 100;
/** The list returns at most this many display fields per asset: enough for the table's columns. */
export const LIST_FIELDS = 8;

export const MASKED = { masked: true } as const;

/**
 * The one masking rule, for every read path: a field is masked when the active schema does not
 * define it, or when its sensitivity is above the caller's clearance.
 */
export function maskedFields(
  schema: CompiledSchema,
  clearance: Sensitivity,
): (field: string) => boolean {
  return (field) => {
    const def = schema.fields.get(field);
    return !def || !isCleared(def.sensitivity, clearance);
  };
}

/** The asset as the API presents it: every attribute, masked above the caller's clearance. */
export function presentAsset(
  record: Record<string, unknown>,
  schema: CompiledSchema,
  clearance: Sensitivity,
) {
  const isMasked = maskedFields(schema, clearance);
  const attributes = (record.attributes ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(attributes))
    out[name] = isMasked(name) ? MASKED : value;
  const rest: Record<string, unknown> = { ...record };
  delete rest.pk;
  delete rest.sk;
  // A blocked envelope carries no sources or artifacts; present them as empty, never absent.
  return {
    ...rest,
    attributes: out,
    sources: Array.isArray(record.sources) ? record.sources : [],
    artifacts: Array.isArray(record.artifacts) ? record.artifacts : [],
  };
}

/** The display fields of an asset type that a summary carries, in schema order. */
export function displayColumns(schema: CompiledSchema, assetType: string): string[] {
  return (schema.fieldsByAssetType.get(assetType) ?? [])
    .filter((f) => f.display)
    .slice(0, LIST_FIELDS)
    .map((f) => f.name);
}

/** A current record as a list row: the named columns' values without provenance, masked. */
export function assetSummary(
  r: Record<string, unknown>,
  schema: CompiledSchema,
  columns: string[],
  clearance: Sensitivity,
) {
  const isMasked = maskedFields(schema, clearance);
  const attributes = (r.attributes ?? {}) as Record<string, { value?: unknown }>;
  const summary: Record<string, unknown> = {};
  for (const c of columns) {
    if (!(c in attributes)) continue;
    summary[c] = isMasked(c) ? MASKED : { value: attributes[c]?.value };
  }
  return {
    assetId: String(r.assetId),
    assetType: String(r.assetType),
    ...(r.blocked ? { blocked: true } : {}),
    ...(typeof r.lastObservedAt === 'string' ? { lastObservedAt: r.lastObservedAt } : {}),
    ...(typeof r.updatedAt === 'string' ? { updatedAt: r.updatedAt } : {}),
    sourceCount: Array.isArray(r.sources) ? r.sources.length : 0,
    attributes: summary,
  };
}

function encodeCursor(assetType: string, assetId: string): string {
  return Buffer.from(JSON.stringify({ v: 1, t: assetType, a: assetId })).toString('base64url');
}

/** A cursor names a position only; tampering can move the position, never widen access. */
function decodeCursor(cursor: string, assetType: string): string | undefined {
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (c.v !== 1 || c.t !== assetType || typeof c.a !== 'string' || !isUlid(c.a)) return undefined;
    return c.a;
  } catch {
    return undefined;
  }
}

/** A 400 for a missing type or one the active schema does not define; undefined when it is fine. */
export function typeProblem(
  schema: CompiledSchema,
  assetType: string | undefined,
): ReadResult | undefined {
  if (!assetType)
    return {
      statusCode: 400,
      body: {
        error: 'type is required',
        problems: [{ path: 'type', message: 'name an asset type' }],
      },
    };
  if (!schema.assetTypes.has(assetType))
    return {
      statusCode: 400,
      body: {
        // The type is the caller's text until the schema has it: the reply does not repeat it.
        error: 'unknown asset type',
        problems: [{ path: 'type', message: 'not an asset type in the active schema' }],
      },
    };
  return undefined;
}

export async function listAssets(
  store: ReadStore,
  query: { type?: string; cursor?: string; limit?: string },
  clearance: Sensitivity,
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
      return {
        statusCode: 400,
        body: {
          error: 'invalid limit',
          problems: [{ path: 'limit', message: `1 to ${MAX_PAGE}` }],
        },
      };
    limit = n;
  }
  let startAfter: string | undefined;
  if (query.cursor !== undefined) {
    startAfter = decodeCursor(query.cursor, assetType);
    if (!startAfter)
      return {
        statusCode: 400,
        body: {
          error: 'invalid cursor',
          problems: [{ path: 'cursor', message: 'not a cursor for this list' }],
        },
      };
  }

  const page = await store.listType(assetType, startAfter, limit);
  const records = await store.getCurrent(page.assetIds);
  const columns = displayColumns(schema, assetType);
  const assets = page.assetIds.map((assetId) => {
    const r = records.get(assetId);
    // Listed but not merged yet (the decision committed; projection is moments behind).
    if (!r) return { assetId, assetType, pending: true };
    return { ...assetSummary(r, schema, columns, clearance), assetId, assetType };
  });
  const last = page.assetIds.at(-1);
  return {
    statusCode: 200,
    body: {
      assets,
      columns,
      ...(page.more && last ? { nextCursor: encodeCursor(assetType, last) } : {}),
    },
  };
}

export async function getAsset(
  store: ReadStore,
  assetId: string,
  clearance: Sensitivity,
): Promise<ReadResult> {
  if (!isUlid(assetId)) return { statusCode: 404, body: { error: `asset '${assetId}' not found` } };
  const schema = await store.getActiveSchema();
  if (!schema) return { statusCode: 404, body: { error: 'no active schema' } };
  const record = (await store.getCurrent([assetId])).get(assetId);
  if (!record) return { statusCode: 404, body: { error: `asset '${assetId}' not found` } };
  return { statusCode: 200, body: { asset: presentAsset(record, schema, clearance) } };
}
