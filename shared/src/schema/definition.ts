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
 * Patterns are a restricted dialect that is linear-time by construction, because
 * they run against untrusted collector input. The rules, enforced here:
 *
 *   1. No backreferences, lookaround, or named groups.
 *   2. A quantifier (* + ? {n,m}) may apply only to a single character, escape,
 *      character class, or a group that contains no quantifier and no alternation.
 *   3. Two repeatable atoms may not be adjacent if their character sets overlap,
 *      where "adjacent" looks across atoms that can match nothing (a?, b*).
 *      `\d+\d+`, `(a+)+`, `.*x*`, and `a?a?` are refused; `[A-Z]+[0-9]+`,
 *      `^(dev|prod)-[0-9]+$`, and `a+b*c?` are fine.
 *
 * With those rules a backtracking engine has at most one way to consume each input
 * character, so matching cannot explode. Returns a problem message or undefined.
 */
export function unsafePatternProblem(pattern: string): string | undefined {
  try {
    new RegExp(pattern);
  } catch (err) {
    return `not a valid regular expression: ${(err as Error).message}`;
  }
  if (pattern.length > 500) return 'pattern is longer than 500 characters';
  if (/\\[1-9]/.test(pattern) || /\(\?<?[=!]/.test(pattern) || /\(\?<[A-Za-z]/.test(pattern)) {
    return 'backreferences, lookaround, and named groups are not allowed in patterns';
  }
  try {
    const atoms = parseSequence(pattern, 0, pattern.length);
    return adjacencyProblem(atoms);
  } catch (err) {
    return (err as Error).message;
  }
}

/** A parsed top-level element of a pattern. */
interface Atom {
  /** Characters this atom can consume anywhere, as a 128-bit ASCII bitmap plus a "may match non-ASCII" flag. */
  ascii: bigint;
  nonAscii: boolean;
  /** Characters this atom can START with (for a group, the first-set of its body). */
  firstAscii: bigint;
  firstNonAscii: boolean;
  /** Has a quantifier. */
  repeated: boolean;
  /** This atom, or anything inside it, is repeated. */
  containsRepetition: boolean;
  /** Can match the empty string (`?`, `*`, `{0,n}`). */
  nullable: boolean;
  /** Anchors and other zero-width elements. */
  zeroWidth: boolean;
}

const ALL_ASCII = (1n << 128n) - 1n;
const bit = (code: number) => (code < 128 ? 1n << BigInt(code) : 0n);
const rangeBits = (from: number, to: number) => {
  let v = 0n;
  for (let c = Math.max(from, 0); c <= Math.min(to, 127); c++) v |= 1n << BigInt(c);
  return v;
};
const DIGITS = rangeBits(48, 57);
const WORD = DIGITS | rangeBits(65, 90) | rangeBits(97, 122) | bit(95);
const SPACE = bit(32) | bit(9) | bit(10) | bit(11) | bit(12) | bit(13);

function escapeSet(ch: string): { ascii: bigint; nonAscii: boolean } {
  switch (ch) {
    case 'd':
      return { ascii: DIGITS, nonAscii: false };
    case 'D':
      return { ascii: ALL_ASCII & ~DIGITS, nonAscii: true };
    case 'w':
      return { ascii: WORD, nonAscii: false };
    case 'W':
      return { ascii: ALL_ASCII & ~WORD, nonAscii: true };
    case 's':
      return { ascii: SPACE, nonAscii: true };
    case 'S':
      return { ascii: ALL_ASCII & ~SPACE, nonAscii: true };
    case 'n':
      return { ascii: bit(10), nonAscii: false };
    case 'r':
      return { ascii: bit(13), nonAscii: false };
    case 't':
      return { ascii: bit(9), nonAscii: false };
    default:
      return { ascii: bit(ch.charCodeAt(0)), nonAscii: ch.charCodeAt(0) >= 128 };
  }
}

/** Parse a character class starting at `[`; returns its set and the index after `]`. */
function parseClass(p: string, i: number): { ascii: bigint; nonAscii: boolean; next: number } {
  let j = i + 1;
  let negate = false;
  if (p[j] === '^') {
    negate = true;
    j++;
  }
  let ascii = 0n;
  let nonAscii = false;
  let first = true;
  while (j < p.length && (p[j] !== ']' || first)) {
    first = false;
    let lo: number;
    if (p[j] === '\\') {
      const e = p[j + 1] ?? '';
      if ('dDwWsS'.includes(e)) {
        const set = escapeSet(e);
        ascii |= set.ascii;
        nonAscii ||= set.nonAscii;
        j += 2;
        continue;
      }
      lo = escapeSet(e).ascii
        ? Number(BigInt.asUintN(8, BigInt(e.charCodeAt(0))))
        : e.charCodeAt(0);
      lo = e === 'n' ? 10 : e === 't' ? 9 : e === 'r' ? 13 : e.charCodeAt(0);
      j += 2;
    } else {
      lo = p.charCodeAt(j);
      j++;
    }
    if (p[j] === '-' && p[j + 1] !== undefined && p[j + 1] !== ']') {
      let hi: number;
      if (p[j + 1] === '\\') {
        hi = (p[j + 2] ?? '').charCodeAt(0);
        j += 3;
      } else {
        hi = p.charCodeAt(j + 1);
        j += 2;
      }
      ascii |= rangeBits(lo, hi);
      if (hi >= 128) nonAscii = true;
    } else {
      ascii |= bit(lo);
      if (lo >= 128) nonAscii = true;
    }
  }
  if (p[j] !== ']') throw new Error('unterminated character class');
  if (negate) {
    ascii = ALL_ASCII & ~ascii;
    nonAscii = true;
  }
  return { ascii, nonAscii, next: j + 1 };
}

/** Read a quantifier at `i`, if any; returns its nullability and the index after it. */
function readQuantifier(
  p: string,
  i: number,
): { repeated: boolean; nullable: boolean; next: number } {
  const c = p[i];
  if (c === '*' || c === '?') return { repeated: true, nullable: true, next: skipLazy(p, i + 1) };
  if (c === '+') return { repeated: true, nullable: false, next: skipLazy(p, i + 1) };
  if (c === '{') {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(p.slice(i));
    if (m) return { repeated: true, nullable: m[1] === '0', next: skipLazy(p, i + m[0].length) };
  }
  return { repeated: false, nullable: false, next: i };
}
const skipLazy = (p: string, i: number) => (p[i] === '?' ? i + 1 : i);

/** Find the index of the `)` matching the `(` at `open`. */
function matchingParen(p: string, open: number): number {
  let depth = 0;
  let inClass = false;
  for (let i = open; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('unbalanced parentheses');
}

/**
 * Parse p[from, to) as a sequence of atoms. Alternation at this level is allowed
 * only when nothing here is quantified (checked by the caller for groups); at the
 * top level, each alternative is checked independently.
 */
function parseSequence(p: string, from: number, to: number): Atom[] {
  const alternatives = splitAlternatives(p, from, to);
  if (alternatives.length > 1) {
    // Each branch must itself be safe; the union is what the caller sees.
    const branches = alternatives.map(([a, b]) => parseSequence(p, a, b));
    for (const branch of branches) {
      const problem = adjacencyProblem(branch);
      if (problem) throw new Error(problem);
    }
    const union: Atom = {
      ascii: 0n,
      nonAscii: false,
      firstAscii: 0n,
      firstNonAscii: false,
      repeated: false,
      containsRepetition: false,
      nullable: false,
      zeroWidth: false,
    };
    for (const branch of branches) {
      for (const atom of branch) {
        union.ascii |= atom.ascii;
        union.nonAscii ||= atom.nonAscii;
        union.containsRepetition ||= atom.containsRepetition;
      }
      for (const atom of branch) {
        if (atom.zeroWidth) continue;
        union.firstAscii |= atom.firstAscii;
        union.firstNonAscii ||= atom.firstNonAscii;
        if (!atom.nullable) break;
      }
      if (branch.every((a) => a.nullable || a.zeroWidth)) union.nullable = true;
    }
    return [union];
  }
  const atoms: Atom[] = [];
  let i = from;
  while (i < to) {
    const c = p[i]!;
    let atom: Atom;
    if (c === '^' || c === '$') {
      atoms.push({
        ascii: 0n,
        nonAscii: false,
        firstAscii: 0n,
        firstNonAscii: false,
        repeated: false,
        containsRepetition: false,
        nullable: true,
        zeroWidth: true,
      });
      i++;
      continue;
    }
    if (c === '(') {
      const close = matchingParen(p, i);
      let bodyStart = i + 1;
      if (p[bodyStart] === '?' && p[bodyStart + 1] === ':') bodyStart += 2;
      const inner = parseSequence(p, bodyStart, close);
      const q = readQuantifier(p, close + 1);
      const innerHasRepetition = inner.some((a) => a.containsRepetition);
      const innerHasAlternation = splitAlternatives(p, bodyStart, close).length > 1;
      if (q.repeated && (innerHasRepetition || innerHasAlternation)) {
        throw new Error(
          'a repeated group may not contain another repetition or alternation (patterns such as (a+)+ or (a|b)+ are not allowed)',
        );
      }
      atom = {
        ascii: 0n,
        nonAscii: false,
        firstAscii: 0n,
        firstNonAscii: false,
        repeated: q.repeated,
        containsRepetition: q.repeated || innerHasRepetition,
        nullable: q.nullable || inner.every((a) => a.nullable),
        zeroWidth: false,
      };
      for (const a of inner) {
        atom.ascii |= a.ascii;
        atom.nonAscii ||= a.nonAscii;
      }
      // First-set: everything the body can start with, walking past nullable atoms.
      for (const a of inner) {
        if (a.zeroWidth) continue;
        atom.firstAscii |= a.firstAscii;
        atom.firstNonAscii ||= a.firstNonAscii;
        if (!a.nullable) break;
      }
      i = q.next;
    } else {
      let set: { ascii: bigint; nonAscii: boolean };
      if (c === '[') {
        const cls = parseClass(p, i);
        set = cls;
        i = cls.next;
      } else if (c === '\\') {
        set = escapeSet(p[i + 1] ?? '');
        i += 2;
      } else if (c === '.') {
        set = { ascii: ALL_ASCII & ~bit(10) & ~bit(13), nonAscii: true };
        i++;
      } else {
        set = { ascii: bit(c.charCodeAt(0)), nonAscii: c.charCodeAt(0) >= 128 };
        i++;
      }
      const q = readQuantifier(p, i);
      atom = {
        ...set,
        firstAscii: set.ascii,
        firstNonAscii: set.nonAscii,
        repeated: q.repeated,
        containsRepetition: q.repeated,
        nullable: q.nullable,
        zeroWidth: false,
      };
      i = q.next;
    }
    atoms.push(atom);
  }
  return atoms;
}

/** Top-level `|` split of p[from, to), ignoring classes and groups. */
function splitAlternatives(p: string, from: number, to: number): [number, number][] {
  const parts: [number, number][] = [];
  let start = from;
  let depth = 0;
  let inClass = false;
  for (let i = from; i < to; i++) {
    const c = p[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '|' && depth === 0) {
      parts.push([start, i]);
      start = i + 1;
    }
  }
  parts.push([start, to]);
  return parts;
}

/** Rule 3: overlapping repeatable atoms may not be adjacent across nullable atoms. */
function adjacencyProblem(atoms: Atom[]): string | undefined {
  const consuming = atoms.filter((a) => !a.zeroWidth);
  for (let i = 0; i < consuming.length; i++) {
    const a = consuming[i]!;
    if (!a.repeated && !a.nullable) continue;
    for (let j = i + 1; j < consuming.length; j++) {
      const b = consuming[j]!;
      if (b.repeated || b.nullable) {
        // What `a` can consume versus what `b` can start with.
        const overlap = (a.ascii & b.firstAscii) !== 0n || (a.nonAscii && b.firstNonAscii);
        if (overlap && (a.repeated || b.repeated)) {
          return 'two repetitions that can match the same characters may not be adjacent (for example \\d+\\d+ or a?a?); split them with a literal or use one repetition';
        }
      }
      if (!b.nullable) break; // a non-nullable atom separates the run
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
