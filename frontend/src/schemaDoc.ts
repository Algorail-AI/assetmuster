/**
 * Read the parts of a schema document the screens display. The API validated the document when
 * it was activated; this only picks out names and labels defensively, so a field the reader does
 * not know is ignored rather than trusted. Nothing here decides anything about the inventory.
 */
export interface NamedItem {
  name: string;
  label: string;
  description?: string;
}

export interface FieldSummary extends NamedItem {
  /** For display, such as "enum · 3 values". */
  type: string;
  /** The schema's type name, such as "enum". */
  kind: string;
  allowedValues?: string[];
  appliesTo: string[];
  flags: string[];
  merge?: string;
  sensitivity?: string;
  /**
   * The API masks this field for the person signed in: its sensitivity is above their clearance
   * (ADR-0012). For display only; the API enforces it whatever the screen shows.
   */
  withheld: boolean;
}

export interface IdentifierSummary extends NamedItem {
  strength: string;
  namespace: string;
}

export interface SchemaSummary {
  name: string;
  description?: string;
  schemaVersion?: string;
  assetTypes: NamedItem[];
  fields: FieldSummary[];
  identifierTypes: IdentifierSummary[];
  ruleCount: number;
}

const FLAG_NAMES = [
  'required',
  'searchable',
  'sortable',
  'lowCardinality',
  'includeInDefaultExport',
  'manuallyMaintainable',
] as const;

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function list(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v)
    ? v.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null)
    : [];
}

function named(item: Record<string, unknown>): NamedItem | undefined {
  const name = str(item.name);
  if (!name) return undefined;
  const description = str(item.description);
  return { name, label: str(item.label) ?? name, ...(description ? { description } : {}) };
}

function typeOf(field: Record<string, unknown>): string {
  const type = str(field.type) ?? 'unknown';
  const values = Array.isArray(field.allowedValues)
    ? ` · ${field.allowedValues.length} values`
    : '';
  if (type === 'list') return `list of ${str(field.items) ?? 'values'}${values}`;
  return `${type}${values}`;
}

function namespaceOf(ns: unknown): string {
  if (typeof ns !== 'object' || ns === null) return 'global';
  const n = ns as Record<string, unknown>;
  if (n.kind === 'source') return 'its source';
  if (n.kind === 'field') return `its ${str(n.field) ?? 'field'}`;
  return str(n.kind) ?? 'global';
}

/** Sensitivity levels, lowest first (ADR-0012). */
const LEVELS = ['internal', 'confidential', 'restricted'];

/**
 * Whether a field of this sensitivity is above a clearance. The clearance comes from the API
 * (`GET /v1/schema`); without one, or with a level the screens do not know, everything above
 * `internal` counts as above it, so the screens never offer more than the API will give.
 */
export function aboveClearance(sensitivity: string | undefined, clearance: string | undefined) {
  const field = LEVELS.indexOf(sensitivity ?? 'internal');
  const ceiling = Math.max(0, LEVELS.indexOf(clearance ?? 'internal'));
  return field < 0 || field > ceiling;
}

/** The API masks this field for the person signed in. */
export const withheld = (f: FieldSummary) => f.withheld;

/** Why the API hides a field's value from the person signed in, as a sentence. */
export function maskReason(f: FieldSummary | undefined): string {
  if (!f) return 'Not in the active schema: hidden from every role.';
  const level = f.sensitivity ?? 'internal';
  return `${level.charAt(0).toUpperCase()}${level.slice(1)}: above your clearance.`;
}

/**
 * Why one value is hidden, from the reason the API gave with it (ADR-0012): the field does not
 * apply to the asset's type, or the value cannot be verified as recorded under the field's
 * current definition (which does not mean it is older). Any other reason, or none, is the
 * caller's clearance: `byField` is then the field's own text (maskReason).
 */
export function maskedValueReason(
  reason: unknown,
  byField: string | undefined,
): string | undefined {
  if (reason === 'not-applicable')
    return 'Not a field of this asset type in the active schema: hidden from every role.';
  if (reason === 'ambiguous')
    return "Cannot be verified as recorded under this field's current definition: hidden from every role.";
  return byField;
}

/**
 * The schema's parts for display. `clearance` is the signed-in person's, as `GET /v1/schema`
 * reports it; it marks the fields the API masks for them.
 */
export function summarize(document: unknown, clearance?: string): SchemaSummary {
  const d = (typeof document === 'object' && document !== null ? document : {}) as Record<
    string,
    unknown
  >;
  const fields: FieldSummary[] = [];
  for (const f of list(d.fields)) {
    const base = named(f);
    if (!base) continue;
    const merge = str((f.merge as Record<string, unknown> | undefined)?.strategy);
    const sensitivity = str(f.sensitivity);
    const allowedValues = Array.isArray(f.allowedValues)
      ? f.allowedValues.filter((x): x is string => typeof x === 'string')
      : undefined;
    fields.push({
      ...base,
      type: typeOf(f),
      kind: str(f.type) ?? 'unknown',
      ...(allowedValues ? { allowedValues } : {}),
      appliesTo: Array.isArray(f.appliesTo)
        ? f.appliesTo.filter((x): x is string => typeof x === 'string')
        : [],
      flags: [
        ...FLAG_NAMES.filter((k) => f[k] === true),
        // These two default to on, so only the exception is worth showing.
        ...(f.display === false ? ['hidden'] : []),
        ...(f.exportable === false ? ['notExportable'] : []),
      ],
      ...(merge ? { merge } : {}),
      ...(sensitivity ? { sensitivity } : {}),
      withheld: aboveClearance(sensitivity, clearance),
    });
  }
  const identifierTypes: IdentifierSummary[] = [];
  for (const i of list(d.identifierTypes)) {
    const base = named(i);
    if (base)
      identifierTypes.push({
        ...base,
        strength: str(i.strength) ?? 'unknown',
        namespace: namespaceOf(i.namespace),
      });
  }
  const correlation = d.correlation as Record<string, unknown> | undefined;
  const description = str(d.description);
  const schemaVersion = str(d.schemaVersion);
  return {
    name: str(d.name) ?? 'Unnamed schema',
    ...(description ? { description } : {}),
    ...(schemaVersion ? { schemaVersion } : {}),
    assetTypes: list(d.assetTypes)
      .map(named)
      .filter((x): x is NamedItem => x !== undefined),
    fields,
    identifierTypes,
    ruleCount: list(correlation?.rules).length,
  };
}

export interface SchemaDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

/** Which named items appear, disappear or change between two documents, by section. */
export function diffSchemas(before: unknown, after: unknown): SchemaDiff {
  const out: SchemaDiff = { added: [], removed: [], changed: [] };
  const sections: [string, string][] = [
    ['assetTypes', 'Asset type'],
    ['identifierTypes', 'Identifier type'],
    ['fields', 'Field'],
  ];
  const b = (before ?? {}) as Record<string, unknown>;
  const a = (after ?? {}) as Record<string, unknown>;
  for (const [key, label] of sections) {
    const old = new Map(list(b[key]).map((x) => [str(x.name), JSON.stringify(x)]));
    const neu = new Map(list(a[key]).map((x) => [str(x.name), JSON.stringify(x)]));
    for (const [name, text] of neu) {
      if (!name) continue;
      if (!old.has(name)) out.added.push(`${label} ${name}`);
      else if (old.get(name) !== text) out.changed.push(`${label} ${name}`);
    }
    for (const name of old.keys()) if (name && !neu.has(name)) out.removed.push(`${label} ${name}`);
  }
  // Every other top-level setting (correlation rules, defaults, freshness, and anything added
  // later) is compared whole, so no change is invisible.
  const labels: Record<string, string> = {
    correlation: 'Correlation rules',
    defaults: 'Defaults',
    freshness: 'Freshness',
  };
  const named = new Set(sections.map(([key]) => key));
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => !named.has(k));
  for (const key of keys.sort()) {
    if (JSON.stringify(b[key] ?? null) !== JSON.stringify(a[key] ?? null))
      out.changed.push(labels[key] ?? `Setting ${key}`);
  }
  return out;
}
