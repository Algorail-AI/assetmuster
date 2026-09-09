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

/** Field and asset-type names: camelCase segments joined by dots, e.g. `deviceName`, `os.release`. */
export const NAME_PATTERN = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/;
/** Asset type and identifier type names: lowercase kebab-case, e.g. `virtual-system`. */
export const KEBAB_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** Source identifiers referenced from precedence lists. */
export const SOURCE_ID_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** Every name that becomes part of a storage key is bounded so keys stay small. */
export const MAX_NAME_LENGTH = 64;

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
 * Reject regular expressions that can backtrack catastrophically on untrusted
 * input. A schema is administrator-supplied, but the values it is applied to are
 * not, so the pattern dialect is restricted:
 *   - no backreferences or lookaround;
 *   - no quantified group (`(...)+`, `(...)*`, `(...)?`, `(...){n,m}`) that contains
 *     any quantifier or alternation at any depth (this is what makes `(a+)+`,
 *     `((a+))+`, `(a?a?)+`, and `(a|aa)+` exponential);
 *   - and, as a backstop for what the static check cannot see, a timed probe
 *     against adversarial inputs built from the pattern's own literal characters.
 * Returns a problem message or undefined.
 */
export function unsafePatternProblem(pattern: string): string | undefined {
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch (err) {
    return `not a valid regular expression: ${(err as Error).message}`;
  }
  if (pattern.length > 500) return 'pattern is longer than 500 characters';
  if (/\\[1-9]/.test(pattern) || /\(\?<?[=!]/.test(pattern)) {
    return 'backreferences and lookaround are not allowed in patterns';
  }

  // Static check: walk the pattern tracking, per open group, whether anything
  // inside it (at any depth) is quantified or alternated.
  const hazard: boolean[] = [false]; // index = group depth; [0] is the top level
  let escaped = false;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (c === '\\') {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') {
      inClass = true;
      continue;
    }
    if (c === '(') {
      hazard.push(false);
      continue;
    }
    if (c === ')') {
      const inner = hazard.pop() ?? false;
      const next = pattern[i + 1];
      const quantified = next === '*' || next === '+' || next === '?' || next === '{';
      if (quantified && inner) {
        return 'a repeated group may not contain another repetition or alternation (patterns such as (a+)+ are not allowed)';
      }
      // Whatever was inside propagates outward; the group itself, if quantified, is a hazard too.
      hazard[hazard.length - 1] = (hazard[hazard.length - 1] ?? false) || inner || quantified;
      continue;
    }
    if (c === '*' || c === '+' || c === '?' || c === '{' || c === '|') {
      hazard[hazard.length - 1] = true;
    }
  }

  // Timed probe: literal characters from the pattern, repeated, with and without a
  // non-matching tail. Anything that takes more than a few milliseconds on 40
  // bytes will be unusable on 1 KB and is refused.
  const literals = new Set(
    pattern
      .replace(/\\./g, '')
      .replace(/[\[\]()^$.|?*+{}]/g, '')
      .split(''),
  );
  if (literals.size === 0) literals.add('a');
  const probes: string[] = [];
  for (const ch of literals) {
    probes.push(ch.repeat(40), ch.repeat(40) + '!', '!' + ch.repeat(40));
  }
  probes.push('a'.repeat(40) + '!', 'aA'.repeat(20) + '!');
  const started = process.hrtime.bigint();
  for (const probe of probes) {
    re.test(probe);
    if (Number(process.hrtime.bigint() - started) / 1e6 > 20) {
      return 'pattern takes too long to evaluate on adversarial input and is not allowed';
    }
  }
  return undefined;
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

export const sensitivitySchema = z.enum(['public', 'internal', 'confidential', 'restricted']);

export const assetTypeSchema = z
  .object({
    name: z
      .string()
      .max(MAX_NAME_LENGTH)
      .regex(KEBAB_PATTERN, 'asset type names are lowercase kebab-case'),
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
      .regex(KEBAB_PATTERN, 'identifier type names are lowercase kebab-case'),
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
      .regex(NAME_PATTERN, 'field names are camelCase segments joined by dots'),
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
    schemaVersion: z.string().regex(/^\d+\.\d+(\.\d+)?$/, 'schemaVersion looks like 1.0 or 1.0.2'),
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
