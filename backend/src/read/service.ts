/**
 * The inventory read API (ADR-0015; data-model access patterns A1 and A2): list assets of a type
 * with an opaque cursor, and read one asset with provenance.
 *
 * Masking (ADR-0012): one rule for every read path (`maskedFields`). A field's value, and its
 * provenance, which always goes with it, is shown only if all of these hold:
 * - the asset's type is in the active schema;
 * - the field is defined and applies to that type;
 * - the caller's clearance covers the field;
 * - the value is not ambiguous: it can be verified as recorded under the field's current
 *   definition. Every value of a field whose history on the type has no break can be. When it
 *   has one (removed and added again, changed incompatibly, an unusable older revision, or the
 *   lineage limit passed: read/lineage.ts), only a value whose provenance names an observation or
 *   a genuine default, recorded under a revision from the start of its current definition to the
 *   active one, can be. Ambiguous says no more than that: the value may or may not be older.
 * Otherwise it comes back as `{"masked": true, "reason": ...}`, with no value and no provenance,
 * the reason being the first rule it failed: `not-applicable`, `clearance` or `ambiguous`. The
 * caller's clearance is computed from their roles (clearance.ts) before any route runs; masking
 * follows the active schema at read time, so an unknown field or type fails closed.
 */
import {
  isCleared,
  MAX_NAME_LENGTH,
  OBSERVATION_ID_PATTERN,
  SOURCE_ID_PATTERN,
  type CompiledSchema,
  type Sensitivity,
} from '@muster/shared';
import { isUlid } from '../ids.js';
import { revisionNumber } from '../store/schema-revisions.js';
import type { Lineage } from './lineage.js';

/** The active schema as the read paths use it. */
export interface ReadSchema {
  /** The active revision's number. */
  revision: number;
  compiled: CompiledSchema;
  /** Since when each asset type and field has meant what it means under `revision`. */
  lineage: Lineage;
}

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
   * `consistent` reads strongly, so a record committed a moment ago is seen.
   */
  getCurrent(
    assetIds: string[],
    deadline?: Deadline,
    options?: { consistent?: boolean },
  ): Promise<Map<string, Record<string, unknown>>>;
  /**
   * The active schema, compiled, with its revision and lineage. With a deadline, as getCurrent;
   * the older revisions the lineage needs are read under it too.
   */
  getActiveSchema(deadline?: Deadline): Promise<ReadSchema | undefined>;
}

/**
 * A request's hard stop (a search's or an export's): no call starts once it has passed, and one
 * still running is cancelled.
 */
export interface Deadline {
  expired(): boolean;
  /** Fires at the stop; the store hands it to each DynamoDB call. */
  signal: AbortSignal;
  /**
   * Told the moment a call made under it in parallel with others fails, before the others it
   * cancels have settled (the lineage walk's rounds): an export classifies its 503 by when its
   * first failure happened, not by when the failure reached it.
   */
  noteFailure?: () => void;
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

/** Why a value is withheld: the first rule of the masking rule (module comment) it failed. */
export type MaskReason = 'not-applicable' | 'clearance' | 'ambiguous';

const MASKS: Record<MaskReason, Readonly<{ masked: true; reason: MaskReason }>> = {
  'not-applicable': Object.freeze({ masked: true, reason: 'not-applicable' }),
  clearance: Object.freeze({ masked: true, reason: 'clearance' }),
  ambiguous: Object.freeze({ masked: true, reason: 'ambiguous' }),
};

/** A withheld value as the API returns it: `{"masked": true, "reason": ...}`. */
export const masked = (reason: MaskReason) => MASKS[reason];

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The field-level part of the rule, which does not depend on a value: the asset type is in the
 * active schema, the field is defined and applies to it, and the caller's clearance covers it.
 * Column choices (an export's, a search's) use it to refuse a field before anything is read.
 */
export function fieldMask(
  schema: CompiledSchema,
  clearance: Sensitivity,
  assetType: unknown,
  field: string,
): MaskReason | undefined {
  if (typeof assetType !== 'string' || !schema.assetTypes.has(assetType)) return 'not-applicable';
  const def = schema.fields.get(field);
  if (!def || !schema.fieldApplies(def, assetType)) return 'not-applicable';
  if (!isCleared(def.sensitivity, clearance)) return 'clearance';
  return undefined;
}

/**
 * The revision `value` names, when it is one exactly as Muster writes it, in the one canonical
 * range stored evidence is checked against (store/schema-revisions.ts `isRevision`): text holding
 * a whole number from 1 to 999,999,999 with no sign, space, leading zero, point or exponent.
 * Anything else, a number included, is undefined: nothing is converted.
 */
export const canonicalRevision = revisionNumber;

/** Provenance keys only a value from an observation carries: a genuine default has none of them. */
const OBSERVATION_PROVENANCE = [
  'sourceId',
  'observationId',
  'instance',
  'receivedAt',
  'observedAt',
  'frozenSchemaRevision',
  'frozenSchemaVersion',
] as const;

/**
 * Where a value's provenance says it came from, as processing writes it (processing/merge.ts):
 * - an observation: not marked `default`, and naming its source and report as ingest writes them
 *   (a source id of at most 64 characters matching SOURCE_ID_PATTERN, and an observation id
 *   matching OBSERVATION_ID_PATTERN);
 * - a genuine default: marked `default: true`, chosen by a `default:` rule rather than an
 *   observation winner's (`precedence:`, `freshest:`, ...), and with none of an observation's
 *   metadata;
 * - otherwise nothing recognisable.
 */
export function provenanceKind(provenance: unknown): 'observation' | 'default' | undefined {
  if (!isObject(provenance)) return undefined;
  const has = (k: string) => Object.hasOwn(provenance, k);
  const text = (k: string) => (has(k) && typeof provenance[k] === 'string' ? provenance[k] : '');
  if (has('default')) {
    if (provenance.default !== true || !text('rule').startsWith('default:')) return undefined;
    return OBSERVATION_PROVENANCE.some(has) ? undefined : 'default';
  }
  const sourceId = text('sourceId');
  return sourceId.length <= MAX_NAME_LENGTH &&
    SOURCE_ID_PATTERN.test(sourceId) &&
    OBSERVATION_ID_PATTERN.test(text('observationId'))
    ? 'observation'
    : undefined;
}

/**
 * The revision a merged value was recorded under, from its provenance: the frozen revision of the
 * observation it came from. Only a genuine default uses its merge's revision. Never one for the
 * other, and nothing for provenance that is neither (provenanceKind): a value without its own is
 * unknown.
 */
export function valueRevision(provenance: unknown): unknown {
  const kind = provenanceKind(provenance);
  if (!kind || !isObject(provenance)) return undefined;
  const key = kind === 'default' ? 'schemaRevision' : 'frozenSchemaRevision';
  return Object.hasOwn(provenance, key) ? provenance[key] : undefined;
}

/** The one masking rule (module comment), for one caller under the active schema. */
export interface Masking {
  /** The field-level part (fieldMask): why every value of the field is withheld, if it is. */
  field(assetType: unknown, field: string): MaskReason | undefined;
  /**
   * Why this value is withheld, if it is. `revision` gives the revision it was recorded under
   * as stored (valueRevision, or a report's own); it is asked only when the field's history makes
   * it matter.
   */
  value(assetType: unknown, field: string, revision: () => unknown): MaskReason | undefined;
  /**
   * True when values of the field may be withheld as ambiguous on this type: a filter or sort on
   * it is refused (search.ts), since the index walk would read and order by them.
   */
  ambiguousHistory(assetType: string, field: string): boolean;
}

export function maskedFields(schema: ReadSchema, clearance: Sensitivity): Masking {
  const { compiled, lineage, revision: active } = schema;
  const field = (assetType: unknown, name: string) =>
    fieldMask(compiled, clearance, assetType, name);
  return {
    field,
    value(assetType, name, revision) {
      const reason = field(assetType, name);
      if (reason) return reason;
      const line = lineage.of(assetType as string, name);
      // Applies under the active schema but has no lineage: never expected, so withheld.
      if (!line) return 'ambiguous';
      // Never applied before its current run: every value is under its current definition.
      if (!line.broken) return undefined;
      const r = canonicalRevision(revision());
      return r !== undefined && r >= line.since && r <= active ? undefined : 'ambiguous';
    },
    ambiguousHistory(assetType, name) {
      const line = lineage.of(assetType, name);
      return !line || line.broken;
    },
  };
}

/** An attribute's provenance, as a merged record stores it with the value. */
const provenanceOf = (entry: unknown) => (isObject(entry) ? entry.provenance : undefined);

/** The asset as the API presents it: every attribute, masked by the rule. */
export function presentAsset(
  record: Record<string, unknown>,
  schema: ReadSchema,
  clearance: Sensitivity,
) {
  const masking = maskedFields(schema, clearance);
  const attributes = isObject(record.attributes) ? record.attributes : {};
  const out: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(attributes)) {
    const reason = masking.value(record.assetType, name, () => valueRevision(provenanceOf(entry)));
    out[name] = reason ? masked(reason) : entry;
  }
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

/**
 * A current record as a list row: the named columns' values without provenance, masked by the
 * rule for the record's own type and each value's own revision.
 */
export function assetSummary(
  r: Record<string, unknown>,
  schema: ReadSchema,
  columns: string[],
  clearance: Sensitivity,
) {
  const masking = maskedFields(schema, clearance);
  const attributes = isObject(r.attributes) ? r.attributes : {};
  const summary: Record<string, unknown> = {};
  for (const c of columns) {
    if (!Object.hasOwn(attributes, c)) continue;
    const entry = attributes[c];
    const reason = masking.value(r.assetType, c, () => valueRevision(provenanceOf(entry)));
    summary[c] = reason ? masked(reason) : { value: isObject(entry) ? entry.value : undefined };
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
  const refused = typeProblem(schema.compiled, query.type);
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
  const columns = displayColumns(schema.compiled, assetType);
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
