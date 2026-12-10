/**
 * Administration: sources, collectors, and the active schema. These change the
 * source registry version, which every accepted observation freezes in
 * (data-model.md 3.1). Every change is logged as an audit event.
 */
import {
  compileSchemaForAdmission,
  isCleared,
  isNonFiniteNumberIssue,
  isStorableNumber,
  SchemaError,
  SOURCE_ID_PATTERN,
  UNSTORABLE_NUMBER_MESSAGE,
  type CompiledSchema,
  type SchemaProblem,
  type Sensitivity,
} from '@muster/shared';
import { z } from 'zod';
import { controlKeys } from '../keys.js';
import type { Logger } from '../logging.js';
import { estimateItemBytes } from '../store/item-size.js';
import {
  CollectorExistsError,
  ConcurrentUpdateError,
  type CollectorIdentity,
  type CollectorRecord,
  type ControlStore,
  type SourceRecord,
} from '../store/types.js';

export interface AdminDeps {
  control: ControlStore;
  identity: CollectorIdentity;
  log: Logger;
  now: () => Date;
}

export interface AdminResult {
  statusCode: number;
  body: unknown;
}

const idSchema = z.string().max(64).regex(SOURCE_ID_PATTERN, 'ids are lowercase kebab-case');

export const sourceInputSchema = z
  .object({
    displayName: z.string().min(1).max(120),
    description: z.string().max(2000).optional(),
    owner: z.string().max(200).optional(),
    expectedAssetCoverage: z.string().max(2000).optional(),
    // Storable first and alone, so 1e-131 (positive, but below what DynamoDB stores) is refused
    // as that. Only a registration being written is checked: stored ones are never parsed again.
    expectedUpdateFrequencyHours: z
      .number()
      .refine(isStorableNumber, { message: UNSTORABLE_NUMBER_MESSAGE, abort: true })
      .positive()
      .max(24 * 366)
      .optional(),
    enabled: z.boolean().default(true),
    defaultPriority: z.number().int().min(0).max(1000).default(100),
    defaultObservationMode: z.enum(['snapshot', 'patch']),
    allowedAssetTypes: z.array(z.string().max(64)).max(200).default([]),
    allowedFields: z.array(z.string().max(64)).max(5000).default([]),
    authoritativeFields: z.array(z.string().max(64)).max(5000).default([]),
  })
  .strict();

export const collectorInputSchema = z
  .object({
    collectorId: idSchema,
    displayName: z.string().min(1).max(120),
    sourceIds: z.array(idSchema).min(1).max(100),
    enabled: z.boolean().default(true),
  })
  .strict();

/**
 * Problems from a parse made with `{ reportInput: true }`: a number that parsed as Infinity (a
 * literal such as `1e400`) gets the message every unstorable number gets, not the library's
 * "received Infinity". The input itself is never repeated.
 */
function zodProblems(issues: z.ZodIssue[]): SchemaProblem[] {
  return issues.map((i) => ({
    path: i.path.map(String).join('.') || '(body)',
    message: isNonFiniteNumberIssue(i) ? UNSTORABLE_NUMBER_MESSAGE : i.message,
  }));
}

function actorOf(actor: string | undefined): string {
  return actor ?? 'unknown';
}

export async function putSource(
  deps: AdminDeps,
  sourceId: string,
  body: unknown,
  actor?: string,
): Promise<AdminResult> {
  const idCheck = idSchema.safeParse(sourceId);
  if (!idCheck.success)
    return {
      statusCode: 400,
      body: { error: 'invalid source id', problems: zodProblems(idCheck.error.issues) },
    };
  const parsed = sourceInputSchema.safeParse(body, { reportInput: true });
  if (!parsed.success)
    return {
      statusCode: 400,
      body: { error: 'invalid source', problems: zodProblems(parsed.error.issues) },
    };

  // Asset types and fields must exist in the active schema, or the source could never submit.
  const schema = await deps.control.getActiveSchema();
  const problems: SchemaProblem[] = [];
  if (schema) {
    parsed.data.allowedAssetTypes.forEach((t, i) => {
      if (!schema.compiled.assetTypes.has(t))
        problems.push({ path: `allowedAssetTypes[${i}]`, message: `unknown asset type '${t}'` });
    });
    for (const [key, list] of [
      ['allowedFields', parsed.data.allowedFields],
      ['authoritativeFields', parsed.data.authoritativeFields],
    ] as const) {
      list.forEach((f, i) => {
        if (!schema.compiled.fields.has(f))
          problems.push({ path: `${key}[${i}]`, message: `unknown field '${f}'` });
      });
    }
  }
  if (problems.length)
    return {
      statusCode: 400,
      body: { error: 'source references things the active schema does not define', problems },
    };

  const now = deps.now().toISOString();
  const existing = await deps.control.getSource(sourceId);
  const record: SourceRecord = {
    ...parsed.data,
    sourceId,
    registryVersion: 'pending', // assigned by the store when the write commits
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...(existing?.lastSuccessAt ? { lastSuccessAt: existing.lastSuccessAt } : {}),
    ...(existing?.lastFailureAt ? { lastFailureAt: existing.lastFailureAt } : {}),
  };
  const registryVersion = await deps.control.putSource(record);
  deps.log.info('audit', {
    action: existing ? 'source.update' : 'source.create',
    sourceId,
    actor: actorOf(actor),
    registryVersion,
  });
  return { statusCode: existing ? 200 : 201, body: { source: record, registryVersion } };
}

export async function getSource(deps: AdminDeps, sourceId: string): Promise<AdminResult> {
  const record = await deps.control.getSource(sourceId);
  return record
    ? { statusCode: 200, body: { source: record } }
    : { statusCode: 404, body: { error: `source '${sourceId}' not found` } };
}

export async function listSources(deps: AdminDeps): Promise<AdminResult> {
  const sources = await deps.control.listSources();
  return {
    statusCode: 200,
    body: { sources: sources.sort((a, b) => a.sourceId.localeCompare(b.sourceId)) },
  };
}

export async function createCollector(
  deps: AdminDeps,
  body: unknown,
  actor?: string,
): Promise<AdminResult> {
  const parsed = collectorInputSchema.safeParse(body);
  if (!parsed.success)
    return {
      statusCode: 400,
      body: { error: 'invalid collector', problems: zodProblems(parsed.error.issues) },
    };
  const { collectorId, sourceIds } = parsed.data;
  if (await deps.control.getCollector(collectorId)) {
    return {
      statusCode: 409,
      body: {
        error: `collector '${collectorId}' already exists; credentials cannot be re-issued through this endpoint`,
      },
    };
  }
  const missing: string[] = [];
  for (const s of sourceIds) if (!(await deps.control.getSource(s))) missing.push(s);
  if (missing.length) {
    return {
      statusCode: 400,
      body: {
        error: 'unknown sources',
        problems: missing.map((s) => ({
          path: 'sourceIds',
          message: `source '${s}' is not registered`,
        })),
      },
    };
  }
  const credentials = await deps.identity.createClient(collectorId);
  const now = deps.now().toISOString();
  const record: CollectorRecord = {
    ...parsed.data,
    clientId: credentials.clientId,
    registryVersion: 'pending',
    createdAt: now,
    updatedAt: now,
  };
  let registryVersion: string;
  try {
    registryVersion = await deps.control.createCollector(record);
  } catch (err) {
    // Never leave a credential that maps to nothing (or to someone else's registration).
    await deps.identity.deleteClient(credentials.clientId).catch(() => undefined);
    if (err instanceof CollectorExistsError) {
      return {
        statusCode: 409,
        body: {
          error: `collector '${collectorId}' was registered concurrently; no credentials were issued by this request`,
        },
      };
    }
    throw err;
  }
  deps.log.info('audit', {
    action: 'collector.create',
    collectorId,
    sourceIds,
    actor: actorOf(actor),
    registryVersion,
  });
  // The secret is returned exactly once and never stored by Muster.
  return { statusCode: 201, body: { collector: record, credentials, registryVersion } };
}

export async function listCollectors(deps: AdminDeps): Promise<AdminResult> {
  const collectors = await deps.control.listCollectors();
  return {
    statusCode: 200,
    body: { collectors: collectors.sort((a, b) => a.collectorId.localeCompare(b.collectorId)) },
  };
}

/**
 * A schema document is stored whole in one control-table item, so the item must fit with
 * headroom under DynamoDB's 400 KB limit. Measured the way DynamoDB measures it, not as JSON.
 */
export const MAX_SCHEMA_ITEM_BYTES = 300 * 1024;

export async function putSchema(
  deps: AdminDeps,
  body: unknown,
  actor?: string,
): Promise<AdminResult> {
  // Admission rules included (every number storable exactly): this is a new document. Stored
  // revisions are compiled without them, so one activated earlier keeps working.
  try {
    compileSchemaForAdmission(body);
  } catch (err) {
    if (err instanceof SchemaError)
      return { statusCode: 400, body: { error: 'schema is invalid', problems: err.problems } };
    throw err;
  }
  const now = deps.now().toISOString();
  // The item as the store will write it, with the largest key and version it could ever carry.
  const bytes = estimateItemBytes({
    ...controlKeys.schemaVersion(999_999),
    version: 999_999,
    activatedAt: now,
    document: body,
  });
  if (bytes > MAX_SCHEMA_ITEM_BYTES)
    return {
      statusCode: 413,
      body: {
        error: 'schema document is too large',
        problems: [
          {
            path: '',
            message: `schema would occupy about ${bytes} bytes as a DynamoDB item; the limit is ${MAX_SCHEMA_ITEM_BYTES} (shorten descriptions or move content out of the schema)`,
          },
        ],
      },
    };
  const version = await deps.control.putSchema(body, now);
  deps.log.info('audit', { action: 'schema.activate', version, actor: actorOf(actor) });
  return { statusCode: 201, body: { version, activatedAt: now } };
}

/**
 * What `GET /v1/schema` still shows of a field above the caller's clearance (ADR-0012): what the
 * field is, never a setting that holds or narrows its values. `default` becomes a real asset value
 * (processing/merge.ts), and `allowedValues` and `validation` describe the values, so those and
 * every other key are dropped.
 */
export const DESCRIPTIVE_FIELD_KEYS = [
  'name',
  'label',
  'description',
  'type',
  'items',
  'appliesTo',
  'sensitivity',
  'display',
  'exportable',
  'includeInDefaultExport',
  'searchable',
  'sortable',
] as const;

/**
 * The schema document as this caller may see it: fields above their clearance keep only the
 * descriptive keys. The stored document is not changed. A field the compiled schema does not
 * know keeps only those keys too, so anything unexpected stays hidden.
 */
export function schemaForCaller(
  document: unknown,
  compiled: CompiledSchema,
  clearance: Sensitivity,
): unknown {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return document;
  const d = document as Record<string, unknown>;
  if (!Array.isArray(d.fields)) return document;
  return {
    ...d,
    fields: d.fields.map((f: unknown) => {
      if (typeof f !== 'object' || f === null || Array.isArray(f)) return f;
      const field = f as Record<string, unknown>;
      const def = typeof field.name === 'string' ? compiled.fields.get(field.name) : undefined;
      if (def && isCleared(def.sensitivity, clearance)) return field;
      return Object.fromEntries(
        DESCRIPTIVE_FIELD_KEYS.filter((k) => Object.hasOwn(field, k)).map((k) => [k, field[k]]),
      );
    }),
  };
}

/**
 * The active schema, as the caller may see it, with the caller's `clearance`: the highest
 * sensitivity they may read. The screens use it to say why a field is masked; the API enforces it.
 */
export async function getSchema(deps: AdminDeps, clearance: Sensitivity): Promise<AdminResult> {
  const active = await deps.control.getActiveSchema();
  if (!active) return { statusCode: 404, body: { error: 'no active schema' } };
  return {
    statusCode: 200,
    body: {
      version: active.version,
      activatedAt: active.activatedAt,
      clearance,
      document: schemaForCaller(active.document, active.compiled, clearance),
    },
  };
}

export const collectorUpdateSchema = z
  .object({
    displayName: z.string().min(1).max(120).optional(),
    sourceIds: z.array(idSchema).min(1).max(100).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

/**
 * Enable, disable, or re-scope a collector. Takes effect on the collector's next request, apart
 * from one already in progress: ingest reads the record strongly on every request, and the
 * gateway caches no authorizer result (ADR-0010).
 */
export async function updateCollector(
  deps: AdminDeps,
  collectorId: string,
  body: unknown,
  actor?: string,
): Promise<AdminResult> {
  const existing = await deps.control.getCollector(collectorId);
  if (!existing)
    return { statusCode: 404, body: { error: `collector '${collectorId}' not found` } };
  if (existing.deleting) return beingDeleted(collectorId);
  const parsed = collectorUpdateSchema.safeParse(body);
  if (!parsed.success)
    return {
      statusCode: 400,
      body: { error: 'invalid collector update', problems: zodProblems(parsed.error.issues) },
    };
  if (parsed.data.sourceIds) {
    const missing: string[] = [];
    for (const s of parsed.data.sourceIds) if (!(await deps.control.getSource(s))) missing.push(s);
    if (missing.length) {
      return {
        statusCode: 400,
        body: {
          error: 'unknown sources',
          problems: missing.map((s) => ({
            path: 'sourceIds',
            message: `source '${s}' is not registered`,
          })),
        },
      };
    }
  }
  const now = deps.now().toISOString();
  const record: CollectorRecord = {
    ...existing,
    ...parsed.data,
    updatedAt: now,
  };
  let registryVersion: string;
  try {
    registryVersion = await deps.control.putCollector(record);
  } catch (err) {
    if (err instanceof ConcurrentUpdateError) return conflict(collectorId);
    throw err;
  }
  deps.log.info('audit', {
    action: 'collector.update',
    collectorId,
    enabled: record.enabled,
    sourceIds: record.sourceIds,
    actor: actorOf(actor),
    registryVersion,
  });
  return { statusCode: 200, body: { collector: record, registryVersion } };
}

/** The record changed between our read and our write: the caller re-reads and decides again. */
function conflict(collectorId: string): AdminResult {
  return {
    statusCode: 409,
    body: { error: `collector '${collectorId}' changed concurrently; re-read and retry` },
  };
}

function beingDeleted(collectorId: string): AdminResult {
  return {
    statusCode: 409,
    body: { error: `collector '${collectorId}' is being deleted; repeat the DELETE to finish it` },
  };
}

/**
 * Revoke a collector. Three steps, each safe to repeat: (1) claim the record by writing it
 * disabled and `deleting`, under the version we read; a conflict returns 409 before any external
 * side effect, and from then on ordinary updates are refused, so nothing can re-enable it;
 * (2) delete the app client, so no new tokens can be issued (already gone counts as done);
 * (3) remove the record and its client link, conditioned on the claimed version. A failure after
 * step 1 leaves a claimed record that a repeated DELETE resumes at step 2. From step 1 on, the
 * collector's next request is refused, apart from one already in progress: a token still within
 * its 15-minute life no longer grants permission to submit (ADR-0010).
 */
export async function deleteCollector(
  deps: AdminDeps,
  collectorId: string,
  actor?: string,
): Promise<AdminResult> {
  const existing = await deps.control.getCollector(collectorId);
  if (!existing)
    return { statusCode: 404, body: { error: `collector '${collectorId}' not found` } };
  let claimed: CollectorRecord = existing;
  if (!existing.deleting) {
    claimed = { ...existing, enabled: false, deleting: true, updatedAt: deps.now().toISOString() };
    try {
      await deps.control.putCollector(claimed);
    } catch (err) {
      if (err instanceof ConcurrentUpdateError) return conflict(collectorId);
      throw err;
    }
  }
  await deps.identity.deleteClient(claimed.clientId);
  let registryVersion: string;
  try {
    registryVersion = await deps.control.deleteCollector(claimed);
  } catch (err) {
    if (err instanceof ConcurrentUpdateError) return conflict(collectorId);
    throw err;
  }
  deps.log.info('audit', {
    action: 'collector.delete',
    collectorId,
    actor: actorOf(actor),
    registryVersion,
  });
  return { statusCode: 204, body: { registryVersion } };
}
