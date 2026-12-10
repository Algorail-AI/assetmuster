/**
 * Turn a raw schema document into a CompiledSchema: structurally validated, then
 * checked for the rules that need the whole document, with lookup maps the
 * validators and (later) the merge engine read.
 */
import { z } from 'zod';
import { isNonFiniteNumberIssue } from '../observation/issues.js';
import { isStorableNumber, UNSTORABLE_NUMBER_MESSAGE } from '../observation/numbers.js';
import { normalizeScalar, storedValue } from '../observation/values.js';
import {
  inventorySchemaDocument,
  LIMITS,
  unsafePatternProblem,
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

/** A key a path writes as it is; any other key is quoted (pathStep). */
const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/**
 * One step of a path: `[3]` for a list position, `name` (`.name` after the first step) for a
 * plain key, and `["a.b"]` for any other key, quoted as JSON text. So a key `a.b` and a key `b`
 * inside a key `a` never share a path, and two problems at different places are never counted
 * as one (admissionProblems).
 */
function pathStep(seg: PropertyKey, first: boolean): string {
  if (typeof seg === 'number') return `[${seg}]`;
  const key = String(seg);
  if (PLAIN_KEY.test(key)) return first ? key : `.${key}`;
  return `[${JSON.stringify(key)}]`;
}

function formatZodPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const seg of path) out += pathStep(seg, out === '');
  return out || '(document)';
}

/** Where a check reports each problem it finds. */
type Report = (path: string, message: string) => void;

/**
 * Structural validation only; returns problems instead of throwing. A number that parsed as
 * Infinity (a literal such as `1e400`) gets the same message as any other number that cannot be
 * stored exactly, not the library's "received Infinity".
 */
export function parseSchemaDocument(raw: unknown): {
  document?: InventorySchemaDocument;
  problems: SchemaProblem[];
} {
  const problems: SchemaProblem[] = [];
  const document = parseStructure(raw, (path, message) => problems.push({ path, message }));
  return document ? { document, problems: [] } : { problems };
}

/** parseSchemaDocument, reporting each structural problem as it is formatted: `bad` may stop it by throwing. */
function parseStructure(raw: unknown, bad: Report): InventorySchemaDocument | undefined {
  const result = inventorySchemaDocument.safeParse(raw, { reportInput: true });
  if (result.success) return result.data;
  for (const issue of result.error.issues)
    bad(
      formatZodPath(issue.path),
      isNonFiniteNumberIssue(issue) ? UNSTORABLE_NUMBER_MESSAGE : issue.message,
    );
  return undefined;
}

/**
 * Cross-reference and capacity rules. Returns every problem found rather than
 * stopping at the first, so an administrator fixes a schema in one pass.
 */
export function checkSchemaRules(doc: InventorySchemaDocument): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  schemaRules(doc, (path, message) => problems.push({ path, message }));
  return problems;
}

/** checkSchemaRules, reporting each problem as it is found: `bad` may stop the checks by throwing. */
function schemaRules(doc: InventorySchemaDocument, bad: Report): void {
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
      const p = unsafePatternProblem(t.pattern);
      if (p) bad(`identifierTypes[${i}].pattern`, p);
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

    const enumLike = f.type === 'enum' || (f.type === 'list' && f.items === 'enum');
    if (enumLike && (!f.allowedValues || f.allowedValues.length === 0)) {
      bad(`${at}.allowedValues`, `type 'enum' (or a list of enum) requires allowedValues`);
    }
    if (!enumLike && f.allowedValues) {
      bad(
        `${at}.allowedValues`,
        `allowedValues is only meaningful for type 'enum' or a list of enum`,
      );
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
    let patternRejected = false;
    if (f.validation?.pattern !== undefined) {
      const p = unsafePatternProblem(f.validation.pattern);
      if (p) {
        bad(`${at}.validation.pattern`, p);
        patternRejected = true;
      }
    }
    // Allowed values must survive the field's own normalization, or a reported value
    // could pass validation and then be stored as something the field rejects.
    if (f.allowedValues && f.normalization !== 'exact') {
      const changed = f.allowedValues.filter(
        (v) => normalizeScalar('enum', f.normalization, v) !== v,
      );
      if (changed.length) {
        bad(
          `${at}.allowedValues`,
          `values must already be in normalized form under normalization '${f.normalization}': ${changed.slice(0, 5).join(', ')}`,
        );
      }
    }
    if (f.default !== undefined && f.default !== null && !patternRejected) {
      // A default must pass exactly the checks a reported value would (same code path).
      const { problem } = storedValue(f, f.default);
      if (problem) bad(`${at}.default`, `default is not a valid value for this field: ${problem}`);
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
    const effectiveStrategy = f.merge?.strategy ?? doc.defaults.mergeStrategy;
    if (effectiveStrategy === 'authoritative_only' && !f.merge?.authoritativeSources?.length) {
      bad(
        `${at}.merge.authoritativeSources`,
        `strategy 'authoritative_only' (${f.merge?.strategy ? 'set on the field' : 'inherited from defaults.mergeStrategy'}) requires authoritativeSources`,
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

  // Namespace rules that point at a field must point at a declared identifier type or field,
  // and a namespace may not itself be namespaced by a field (chains lose identity; data-model.md 4.2).
  const identByName = new Map(doc.identifierTypes.map((t) => [t.name, t]));
  doc.identifierTypes.forEach((t, i) => {
    if (t.namespace.kind !== 'field') return;
    const ref = t.namespace.field;
    const refIdent = identByName.get(ref);
    const refField = doc.fields.find((f) => f.name === ref);
    const STRINGY = new Set(['string', 'enum', 'hostname', 'email', 'uri', 'ipAddress']);
    if (!refIdent && !refField) {
      bad(
        `identifierTypes[${i}].namespace.field`,
        `'${ref}' is neither an identifier type nor a field`,
      );
    } else if (refField && !STRINGY.has(refField.type)) {
      bad(
        `identifierTypes[${i}].namespace.field`,
        `'${ref}' has type '${refField.type}'; a namespace field must hold text (string, enum, hostname, email, uri, or ipAddress)`,
      );
    } else if (ref === t.name) {
      bad(`identifierTypes[${i}].namespace.field`, `an identifier cannot namespace itself`);
    } else if (refIdent && refIdent.namespace.kind === 'field') {
      bad(
        `identifierTypes[${i}].namespace.field`,
        `'${ref}' is itself namespaced by a field; namespace chains are not supported`,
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
      // Every rule matches automatically (ADR-0017 section 4); review-only rules do not exist.
      bad(
        `${at}.confidence`,
        `confidence ${r.confidence} is below the threshold ${doc.correlation.threshold}; every correlation rule must meet the threshold, because a rule's matches are applied automatically`,
      );
    }
  });
}

/**
 * Rules a document must meet to be admitted (activated through `PUT /v1/schema`, or passed by the
 * CLI's `validate` and `json` commands), on top of compileSchema's: every number in it, defaults,
 * validation bounds and freshness and correlation settings alike, can be stored exactly
 * (isStorableNumber). Kept out of compileSchema on purpose: processing, the read paths and the
 * lineage walk compile revisions that are already stored and active, and a rule added later must
 * not make one of those stop compiling (it would stop processing and mask every field after it).
 * It walks the raw document, so a number is refused as unstorable even where the document's
 * shape is refused too. Iterative and cycle-safe, so it is safe on any value. Each problem goes
 * to `bad` as it is found, at a path written as formatZodPath writes it, so a number both checks
 * refuse is the same problem twice; `bad` may stop the walk by throwing.
 */
function checkAdmissionRules(raw: unknown, bad: Report): void {
  // A path is built only when its entry is reached.
  const stack: { value: unknown; parent: string; step?: PropertyKey }[] = [
    { value: raw, parent: '' },
  ];
  const seen = new Set<object>();
  while (stack.length) {
    const { value, parent, step } = stack.pop()!;
    const path = step === undefined ? parent : parent + pathStep(step, parent === '');
    if (typeof value === 'number') {
      if (!isStorableNumber(value)) bad(path || '(document)', UNSTORABLE_NUMBER_MESSAGE);
    } else if (typeof value === 'object' && value !== null && !seen.has(value)) {
      seen.add(value);
      const entries: [PropertyKey, unknown][] = Array.isArray(value)
        ? value.map((v, i) => [i, v])
        : Object.entries(value);
      // Reversed onto the stack, so problems come out in document order.
      for (let i = entries.length - 1; i >= 0; i--)
        stack.push({ value: entries[i]![1], parent: path, step: entries[i]![0] });
    }
  }
}

/** Most problems an admission reports, before the entry that says more were left out. */
export const MAX_ADMISSION_PROBLEMS = 100;
/** Longest path or message an admission reports; a longer one is cut, and ends in `...`. */
export const MAX_ADMISSION_PROBLEM_TEXT = 500;
/** The last entry when an admission found more problems than it reports. */
export const MORE_PROBLEMS_LEFT_OUT: SchemaProblem = {
  path: '(document)',
  message: `more problems were found and left out (at most ${MAX_ADMISSION_PROBLEMS} are listed); fix these and check again`,
};

function cut(text: string): string {
  return text.length > MAX_ADMISSION_PROBLEM_TEXT
    ? `${text.slice(0, MAX_ADMISSION_PROBLEM_TEXT - 3)}...`
    : text;
}

/** How admissionProblems stops its checks at the first distinct problem it cannot list. */
class ProblemListFull extends Error {}

/**
 * Everything that keeps a raw document from being admitted, in one pass: the structural problems
 * when it does not parse, otherwise the cross-reference rules; and the admission rules either way.
 *
 * Bounded, so the answer always fits a response: a document of 2 MiB can hold hundreds of
 * thousands of numbers, each a problem. The first MAX_ADMISSION_PROBLEMS are kept, the shape and
 * cross-reference problems (which name a field's own rules) ahead of the unstorable numbers, each
 * path and message cut at MAX_ADMISSION_PROBLEM_TEXT characters, and MORE_PROBLEMS_LEFT_OUT ends
 * the list when there were more. A problem found twice at one place (an infinite number, which
 * both the shape and the number rule refuse) is listed once, and counted once.
 *
 * Muster's own checks stop at the first distinct problem past the cap, so the work, not only the
 * answer, is bounded. The schema library's parse still collects every issue it finds: its work is
 * bounded by the document's size, which the API limits to 2 MiB before this runs
 * (MAX_ADMIN_BODY_BYTES), and the CLI reads the administrator's own file. Its issues are then
 * formatted one at a time into the same reporter, so that formatting stops at the cap as well.
 */
export function admissionProblems(raw: unknown): {
  document?: InventorySchemaDocument;
  problems: SchemaProblem[];
} {
  let document: InventorySchemaDocument | undefined;
  const problems: SchemaProblem[] = [];
  const seen = new Set<string>();
  // Counted and compared uncut, so two problems that differ only past the cut are both counted.
  const report: Report = (path, message) => {
    const id = `${path}\n${message}`;
    if (seen.has(id)) return;
    if (problems.length === MAX_ADMISSION_PROBLEMS) throw new ProblemListFull();
    seen.add(id);
    problems.push({ path: cut(path), message: cut(message) });
  };
  try {
    // The library's issues go straight to the reporter, so formatting stops at the cap too.
    document = parseStructure(raw, report);
    if (document) schemaRules(document, report);
    checkAdmissionRules(raw, report);
  } catch (err) {
    if (!(err instanceof ProblemListFull)) throw err;
    problems.push(MORE_PROBLEMS_LEFT_OUT);
  }
  return document ? { document, problems } : { problems };
}

/** compileSchema for a document being admitted: also refuses what checkAdmissionRules refuses. */
export function compileSchemaForAdmission(raw: unknown): CompiledSchema {
  const { problems } = admissionProblems(raw);
  if (problems.length) throw new SchemaError(problems);
  return compileSchema(raw);
}

/**
 * Compile a schema document. This is also how stored, already-activated revisions are read back
 * (processing, the read paths, the lineage walk), so it must never gain a rule that a revision
 * accepted earlier could fail: put such a rule in checkAdmissionRules instead.
 */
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
      doc.freshness.byAssetType && Object.hasOwn(doc.freshness.byAssetType, assetType)
        ? doc.freshness.byAssetType[assetType]!
        : doc.freshness.defaultHours,
    fieldApplies,
  };
}

/** Convenience for callers that want problems, not exceptions: would this document be admitted? */
export function validateSchema(raw: unknown): SchemaProblem[] {
  try {
    compileSchemaForAdmission(raw);
    return [];
  } catch (err) {
    if (err instanceof SchemaError) return err.problems;
    if (err instanceof z.ZodError)
      return err.issues.map((i) => ({ path: formatZodPath(i.path), message: i.message }));
    throw err;
  }
}
