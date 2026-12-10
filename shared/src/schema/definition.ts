/**
 * The inventory schema configuration format.
 *
 * This is the machine-readable definition of what an organization may put in its
 * schema YAML. Everything the application knows about business fields comes from
 * a document that validates against this. The JSON Schema published under
 * docs/schema/ is generated from these definitions, so there is one source of truth.
 *
 * Structural rules live here (shapes, enums, patterns). Cross-reference rules
 * (a field's appliesTo must name a declared asset type, indexable-field caps, and
 * so on) live in compile.ts, because they need the whole document.
 */
import { z } from 'zod';
import { patternProblem } from '../pattern/index.js';

/** Field and asset-type names: camelCase segments joined by dots, e.g. `deviceName`, `os.release`. */
export const NAME_PATTERN = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/;
/** Asset type and identifier type names: lowercase kebab-case, e.g. `virtual-system`. */
export const KEBAB_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** Source identifiers referenced from precedence lists. */
export const SOURCE_ID_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** Every name that becomes part of a storage key is bounded so keys stay small. */
export const MAX_NAME_LENGTH = 64;
/** Names that would collide with object prototype members are never allowed. */
export const RESERVED_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);
const notReserved = (v: string) => !RESERVED_NAMES.has(v);
const RESERVED_MESSAGE = 'this name is reserved';

/** Whether text is a well-formed field name: everything fieldSchema checks of a `name`. */
export function isFieldName(name: string): boolean {
  return (
    name.length <= MAX_NAME_LENGTH && NAME_PATTERN.test(name) && name.split('.').every(notReserved)
  );
}

/**
 * Whether text is a well-formed asset type or identifier type name: everything assetTypeSchema
 * and identifierTypeSchema check of a `name`.
 */
export function isTypeName(name: string): boolean {
  return name.length <= MAX_NAME_LENGTH && KEBAB_PATTERN.test(name) && notReserved(name);
}

/** Limits from docs/design/data-model.md section 6.4 and 6.5. */
export const LIMITS = {
  /** Fields per asset type (record size budget). */
  maxFieldsPerAssetType: 250,
  /** Searchable or sortable fields per asset type (DynamoDB transaction bound). */
  maxIndexableFieldsPerAssetType: 40,
  /** Serialized size of any single field value, bytes. */
  maxValueBytes: 1024,
  /** Normalized value of an indexable field, bytes (sort-key budget). */
  maxIndexableValueBytes: 256,
  /** Identifier values, bytes (sort-key budget with type and namespace prefix). */
  maxIdentifierBytes: 256,
  /** Entries in a list-valued field. */
  maxListEntries: 100,
} as const;

/**
 * Patterns are compiled by Muster's own engine (shared/src/pattern), which is
 * linear-time by construction, so the only thing to check here is that the
 * syntax is supported. Returns a problem message or undefined.
 */
export function unsafePatternProblem(pattern: string): string | undefined {
  return patternProblem(pattern);
}

export const fieldTypeSchema = z.enum([
  'string',
  'number',
  'integer',
  'boolean',
  'date',
  'datetime',
  'email',
  'uri',
  'ipAddress',
  'hostname',
  'enum',
  'list',
  'object',
  'artifact',
]);
export type FieldType = z.infer<typeof fieldTypeSchema>;

export const normalizationSchema = z.enum([
  'exact',
  'trim',
  'lowercase',
  'hostname',
  'ip',
  'mac',
  'uri',
]);
export type Normalization = z.infer<typeof normalizationSchema>;

export const mergeStrategySchema = z.enum([
  'manual_then_precedence',
  'precedence',
  'freshest',
  'authoritative_only',
]);
export type MergeStrategy = z.infer<typeof mergeStrategySchema>;

/**
 * How sensitive a field's values are, lowest first (ADR-0012). Each role reads up to its ceiling
 * in the deployment configuration; anything above comes back masked. `public` was a fourth level
 * until 2026-11-04: it is refused with a pointer to `internal`, which every role may read.
 */
export const SENSITIVITY_LEVELS = ['internal', 'confidential', 'restricted'] as const;
export type Sensitivity = (typeof SENSITIVITY_LEVELS)[number];

export const sensitivitySchema = z.enum(SENSITIVITY_LEVELS, {
  error: (issue) =>
    issue.input === 'public'
      ? "'public' is no longer a sensitivity: use 'internal', which every role may read (ADR-0012)"
      : undefined,
});

export const assetTypeSchema = z
  .object({
    name: z
      .string()
      .max(MAX_NAME_LENGTH)
      .regex(KEBAB_PATTERN, 'asset type names are lowercase kebab-case')
      .refine(notReserved, RESERVED_MESSAGE),
    label: z.string().min(1).max(80),
    description: z.string().max(500).optional(),
  })
  .strict();
export type AssetTypeDefinition = z.infer<typeof assetTypeSchema>;

/**
 * What makes an identifier value unique (data-model.md 4.2). `global`: the value alone.
 * `source`: unique within the submitting source. `field`: unique within the value of another
 * identifier or attribute named by `field` (for example a serial within a `vendor` attribute).
 */
export const namespaceRuleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('global') }).strict(),
  z.object({ kind: z.literal('source') }).strict(),
  z
    .object({
      kind: z.literal('field'),
      /** An identifier type (kebab-case) or a field (dotted camelCase). */
      field: z
        .string()
        .max(MAX_NAME_LENGTH)
        .refine(
          (v) => NAME_PATTERN.test(v) || KEBAB_PATTERN.test(v),
          'must name an identifier type or a field',
        ),
    })
    .strict(),
]);
export type NamespaceRule = z.infer<typeof namespaceRuleSchema>;

export const identifierTypeSchema = z
  .object({
    name: z
      .string()
      .max(MAX_NAME_LENGTH)
      .regex(KEBAB_PATTERN, 'identifier type names are lowercase kebab-case')
      .refine(notReserved, RESERVED_MESSAGE),
    label: z.string().min(1).max(80),
    description: z.string().max(500).optional(),
    /** `strong`: one live asset per value within its namespace. `weak`: shared, heuristic evidence. */
    strength: z.enum(['strong', 'weak']),
    namespace: namespaceRuleSchema,
    normalization: normalizationSchema.default('exact'),
    /** Regular expression the raw value must match, if any. */
    pattern: z.string().max(500).optional(),
  })
  .strict();
export type IdentifierTypeDefinition = z.infer<typeof identifierTypeSchema>;

const validationSchema = z
  .object({
    pattern: z.string().max(500).optional(),
    minLength: z.number().int().min(0).optional(),
    maxLength: z.number().int().min(1).optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
  })
  .strict();

const mergeSchema = z
  .object({
    strategy: mergeStrategySchema.optional(),
    /** Source IDs in winning order for this field. */
    sourcePriority: z.array(z.string().regex(SOURCE_ID_PATTERN)).max(50).optional(),
    /** Sources allowed to supply this field at all when strategy is authoritative_only. */
    authoritativeSources: z.array(z.string().regex(SOURCE_ID_PATTERN)).max(50).optional(),
  })
  .strict();

export const fieldSchema = z
  .object({
    name: z
      .string()
      .max(MAX_NAME_LENGTH)
      .regex(NAME_PATTERN, 'field names are camelCase segments joined by dots')
      .refine((v) => v.split('.').every(notReserved), RESERVED_MESSAGE),
    label: z.string().min(1).max(80),
    description: z.string().max(1000).optional(),
    type: fieldTypeSchema,
    /** For type `list`: the type of each entry (scalar types only). */
    items: fieldTypeSchema.exclude(['list', 'object', 'artifact']).optional(),
    /** Completeness expectation. Evaluated on the merged record as a quality finding, never as an ingestion rejection. */
    required: z.boolean().default(false),
    /** Asset types this field applies to. Omitted means every asset type. */
    appliesTo: z.array(z.string().regex(KEBAB_PATTERN)).min(1).optional(),
    default: z.unknown().optional(),
    validation: validationSchema.optional(),
    /** Permitted values; required when type is `enum` or items is `enum`. */
    allowedValues: z.array(z.string().min(1).max(256)).min(1).max(500).optional(),
    searchable: z.boolean().default(false),
    sortable: z.boolean().default(false),
    /** Hint that the field has few distinct values; its index is sharded (data-model.md 6.5). */
    lowCardinality: z.boolean().default(false),
    display: z.boolean().default(true),
    exportable: z.boolean().default(true),
    includeInDefaultExport: z.boolean().default(false),
    sensitivity: sensitivitySchema.default('internal'),
    manuallyMaintainable: z.boolean().default(false),
    /** Field-level freshness override, hours. */
    freshnessHours: z
      .number()
      .positive()
      .max(24 * 366)
      .optional(),
    merge: mergeSchema.optional(),
    normalization: normalizationSchema.default('exact'),
  })
  .strict();
export type FieldDefinition = z.infer<typeof fieldSchema>;
export type FieldInput = z.input<typeof fieldSchema>;

export const freshnessSchema = z
  .object({
    /** Every active asset must be observed at least this often. Requirements default: 24. */
    defaultHours: z
      .number()
      .positive()
      .max(24 * 366)
      .default(24),
    /** Fraction of the threshold after which a record is `expiring` (0.75 = last quarter). */
    expiringAfterFraction: z.number().min(0.1).max(0.99).default(0.75),
    byAssetType: z
      .record(
        z.string().regex(KEBAB_PATTERN),
        z
          .number()
          .positive()
          .max(24 * 366),
      )
      .optional(),
  })
  .strict();

export const correlationRuleSchema = z
  .object({
    name: z.string().max(MAX_NAME_LENGTH).regex(KEBAB_PATTERN),
    description: z.string().max(500).optional(),
    /** Restrict the rule to these asset types. Omitted means every asset type. */
    assetTypes: z.array(z.string().regex(KEBAB_PATTERN)).min(1).optional(),
    /** Identifier types that must all match (a composite key when more than one). */
    identifiers: z.array(z.string().regex(KEBAB_PATTERN)).min(1).max(5),
    /** `exact` compares raw values; `normalized` compares after the identifier type's normalization. */
    match: z.enum(['exact', 'normalized']).default('normalized'),
    /** 0 to 1. A match at or above the threshold is taken; below it goes to review. */
    confidence: z.number().min(0).max(1),
  })
  .strict();
export type CorrelationRule = z.infer<typeof correlationRuleSchema>;

export const correlationSchema = z
  .object({
    /** Matches below this confidence are ambiguous and go to a steward. */
    threshold: z.number().min(0).max(1).default(0.9),
    rules: z.array(correlationRuleSchema).max(100).default([]),
  })
  .strict();

export const inventorySchemaDocument = z
  .object({
    // At most 64 bytes: it is copied into every source-view origin (ADR-0017 section 6).
    schemaVersion: z
      .string()
      .max(64)
      .regex(/^\d+\.\d+(\.\d+)?$/, 'schemaVersion looks like 1.0 or 1.0.2'),
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    assetTypes: z.array(assetTypeSchema).min(1).max(200),
    identifierTypes: z.array(identifierTypeSchema).min(1).max(100),
    fields: z.array(fieldSchema).max(5000),
    freshness: freshnessSchema.prefault({}),
    correlation: correlationSchema.prefault({}),
    defaults: z
      .object({
        mergeStrategy: mergeStrategySchema.default('manual_then_precedence'),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type InventorySchemaDocument = z.infer<typeof inventorySchemaDocument>;
export type InventorySchemaInput = z.input<typeof inventorySchemaDocument>;

/** JSON Schema (draft 2020-12) for the configuration format, for editors and other tools. */
export function inventorySchemaJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(inventorySchemaDocument, {
    io: 'input',
    target: 'draft-2020-12',
  }) as Record<string, unknown>;
}
