/**
 * Turn a raw schema document into a CompiledSchema: structurally validated, then
 * checked for the rules that need the whole document, with lookup maps the
 * validators and (later) the merge engine read.
 */
import { z } from 'zod';
import {
  inventorySchemaDocument,
  LIMITS,
  type AssetTypeDefinition,
  type CorrelationRule,
  type FieldDefinition,
  type IdentifierTypeDefinition,
  type InventorySchemaDocument,
} from './definition.js';

export interface SchemaProblem {
  /** JSON-pointer-like path into the document, e.g. `fields[3].appliesTo[0]`. */
  path: string;
  message: string;
}

export class SchemaError extends Error {
  constructor(readonly problems: SchemaProblem[]) {
    super(
      `inventory schema is invalid (${problems.length} problem${problems.length === 1 ? '' : 's'}):\n` +
        problems.map((p) => `  - ${p.path}: ${p.message}`).join('\n'),
    );
    this.name = 'SchemaError';
  }
}

export interface CompiledSchema {
  document: InventorySchemaDocument;
  assetTypes: Map<string, AssetTypeDefinition>;
  identifierTypes: Map<string, IdentifierTypeDefinition>;
  fields: Map<string, FieldDefinition>;
  /** Field names applicable to each asset type, in document order. */
  fieldsByAssetType: Map<string, FieldDefinition[]>;
  correlationRules: CorrelationRule[];
  /** Effective freshness threshold in hours for an asset type. */
  freshnessHoursFor(assetType: string): number;
  /** True when the field applies to the asset type (or to all). */
  fieldApplies(field: FieldDefinition, assetType: string): boolean;
}

function formatZodPath(path: PropertyKey[]): string {
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else out += out ? `.${String(seg)}` : String(seg);
  }
  return out || '(document)';
}

/** Structural validation only; returns problems instead of throwing. */
export function parseSchemaDocument(raw: unknown): {
  document?: InventorySchemaDocument;
  problems: SchemaProblem[];
} {
  const result = inventorySchemaDocument.safeParse(raw);
  if (result.success) return { document: result.data, problems: [] };
  return {
    problems: result.error.issues.map((issue) => ({
      path: formatZodPath(issue.path),
      message: issue.message,
    })),
  };
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

/**
 * Cross-reference and capacity rules. Returns every problem found rather than
 * stopping at the first, so an administrator fixes a schema in one pass.
 */
export function checkSchemaRules(doc: InventorySchemaDocument): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  const bad = (path: string, message: string) => problems.push({ path, message });

  // Unique names.
  const seenAsset = new Set<string>();
  doc.assetTypes.forEach((t, i) => {
    if (seenAsset.has(t.name)) bad(`assetTypes[${i}].name`, `duplicate asset type '${t.name}'`);
    seenAsset.add(t.name);
  });
  const seenIdent = new Set<string>();
  doc.identifierTypes.forEach((t, i) => {
    if (seenIdent.has(t.name))
      bad(`identifierTypes[${i}].name`, `duplicate identifier type '${t.name}'`);
    seenIdent.add(t.name);
    if (t.pattern !== undefined) {
      try {
        new RegExp(t.pattern);
      } catch (err) {
        bad(
          `identifierTypes[${i}].pattern`,
          `not a valid regular expression: ${(err as Error).message}`,
        );
      }
    }
  });
  const seenField = new Set<string>();
  const fieldNames = new Set(doc.fields.map((f) => f.name));
  doc.fields.forEach((f, i) => {
    const at = `fields[${i}]`;
    if (seenField.has(f.name)) bad(`${at}.name`, `duplicate field '${f.name}'`);
    seenField.add(f.name);

    // A dotted name may not also be a prefix of another field (os vs os.release) — the
    // attributes map is flat, so both would be ambiguous in exports and queries.
    for (const other of fieldNames) {
      if (other !== f.name && other.startsWith(f.name + '.')) {
        bad(
          `${at}.name`,
          `'${f.name}' is a prefix of field '${other}'; a field cannot be both a value and a group`,
        );
        break;
      }
    }

    f.appliesTo?.forEach((t, j) => {
      if (!seenAsset.has(t)) bad(`${at}.appliesTo[${j}]`, `unknown asset type '${t}'`);
    });

    if (f.type === 'enum' && (!f.allowedValues || f.allowedValues.length === 0)) {
      bad(`${at}.allowedValues`, `type 'enum' requires allowedValues`);
    }
    if (f.type !== 'enum' && f.allowedValues) {
      bad(`${at}.allowedValues`, `allowedValues is only meaningful for type 'enum'`);
    }
    if (f.type === 'list' && !f.items) bad(`${at}.items`, `type 'list' requires items`);
    if (f.type !== 'list' && f.items)
      bad(`${at}.items`, `items is only meaningful for type 'list'`);
    if (f.type === 'artifact' && (f.searchable || f.sortable)) {
      bad(
        `${at}.searchable`,
        `artifact fields hold references and cannot be searchable or sortable`,
      );
    }
    if ((f.type === 'object' || f.type === 'list') && f.sortable) {
      bad(`${at}.sortable`, `${f.type} fields cannot be sortable`);
    }
    if (f.default !== undefined) {
      if (byteLength(f.default) > LIMITS.maxValueBytes)
        bad(`${at}.default`, `default exceeds ${LIMITS.maxValueBytes} bytes`);
      if (f.type === 'enum' && f.allowedValues && !f.allowedValues.includes(String(f.default))) {
        bad(`${at}.default`, `default is not one of allowedValues`);
      }
    }
    if (f.validation?.pattern !== undefined) {
      try {
        new RegExp(f.validation.pattern);
      } catch (err) {
        bad(
          `${at}.validation.pattern`,
          `not a valid regular expression: ${(err as Error).message}`,
        );
      }
    }
    if (
      f.validation?.minLength !== undefined &&
      f.validation.maxLength !== undefined &&
      f.validation.minLength > f.validation.maxLength
    ) {
      bad(`${at}.validation`, `minLength exceeds maxLength`);
    }
    if (
      f.validation?.minimum !== undefined &&
      f.validation.maximum !== undefined &&
      f.validation.minimum > f.validation.maximum
    ) {
      bad(`${at}.validation`, `minimum exceeds maximum`);
    }
    if (f.merge?.strategy === 'authoritative_only' && !f.merge.authoritativeSources?.length) {
      bad(
        `${at}.merge.authoritativeSources`,
        `strategy 'authoritative_only' requires authoritativeSources`,
      );
    }
    if (f.lowCardinality && !(f.searchable || f.sortable)) {
      bad(`${at}.lowCardinality`, `lowCardinality only affects searchable or sortable fields`);
    }
  });

  // Per-asset-type caps.
  for (const t of doc.assetTypes) {
    const applicable = doc.fields.filter((f) => !f.appliesTo || f.appliesTo.includes(t.name));
    if (applicable.length > LIMITS.maxFieldsPerAssetType) {
      bad(
        `fields`,
        `asset type '${t.name}' has ${applicable.length} fields; the limit is ${LIMITS.maxFieldsPerAssetType}`,
      );
    }
    const indexable = applicable.filter((f) => f.searchable || f.sortable);
    if (indexable.length > LIMITS.maxIndexableFieldsPerAssetType) {
      bad(
        `fields`,
        `asset type '${t.name}' has ${indexable.length} searchable or sortable fields; the limit is ${LIMITS.maxIndexableFieldsPerAssetType}`,
      );
    }
  }

  // Namespace rules that point at a field must point at a declared identifier type or field.
  doc.identifierTypes.forEach((t, i) => {
    if (
      t.namespace.kind === 'field' &&
      !seenIdent.has(t.namespace.field) &&
      !fieldNames.has(t.namespace.field)
    ) {
      bad(
        `identifierTypes[${i}].namespace.field`,
        `'${t.namespace.field}' is neither an identifier type nor a field`,
      );
    }
  });

  // Freshness overrides and correlation rules reference declared things.
  for (const [name] of Object.entries(doc.freshness.byAssetType ?? {})) {
    if (!seenAsset.has(name)) bad(`freshness.byAssetType.${name}`, `unknown asset type '${name}'`);
  }
  const seenRule = new Set<string>();
  doc.correlation.rules.forEach((r, i) => {
    const at = `correlation.rules[${i}]`;
    if (seenRule.has(r.name)) bad(`${at}.name`, `duplicate rule '${r.name}'`);
    seenRule.add(r.name);
    r.assetTypes?.forEach((t, j) => {
      if (!seenAsset.has(t)) bad(`${at}.assetTypes[${j}]`, `unknown asset type '${t}'`);
    });
    r.identifiers.forEach((id, j) => {
      if (!seenIdent.has(id)) bad(`${at}.identifiers[${j}]`, `unknown identifier type '${id}'`);
    });
    if (r.confidence < doc.correlation.threshold) {
      // Allowed (the rule only ever produces review items), but almost always a mistake.
      bad(
        `${at}.confidence`,
        `confidence ${r.confidence} is below the threshold ${doc.correlation.threshold}; this rule can only ever create review items`,
      );
    }
  });

  return problems;
}

export function compileSchema(raw: unknown): CompiledSchema {
  const parsed = parseSchemaDocument(raw);
  if (!parsed.document) throw new SchemaError(parsed.problems);
  const doc = parsed.document;
  const problems = checkSchemaRules(doc);
  if (problems.length) throw new SchemaError(problems);

  const assetTypes = new Map(doc.assetTypes.map((t) => [t.name, t]));
  const identifierTypes = new Map(doc.identifierTypes.map((t) => [t.name, t]));
  const fields = new Map(doc.fields.map((f) => [f.name, f]));
  const fieldApplies = (field: FieldDefinition, assetType: string) =>
    !field.appliesTo || field.appliesTo.includes(assetType);
  const fieldsByAssetType = new Map(
    doc.assetTypes.map((t) => [t.name, doc.fields.filter((f) => fieldApplies(f, t.name))]),
  );
  return {
    document: doc,
    assetTypes,
    identifierTypes,
    fields,
    fieldsByAssetType,
    correlationRules: doc.correlation.rules,
    freshnessHoursFor: (assetType) =>
      doc.freshness.byAssetType?.[assetType] ?? doc.freshness.defaultHours,
    fieldApplies,
  };
}

/** Convenience for callers that want problems, not exceptions. */
export function validateSchema(raw: unknown): SchemaProblem[] {
  try {
    compileSchema(raw);
    return [];
  } catch (err) {
    if (err instanceof SchemaError) return err.problems;
    if (err instanceof z.ZodError)
      return err.issues.map((i) => ({ path: formatZodPath(i.path), message: i.message }));
    throw err;
  }
}
