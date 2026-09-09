/**
 * Validate an observation against a compiled schema and a source's registration.
 * Produces every problem it can find so a collector author fixes them in one round,
 * and a normalized observation (frozen interpretation, data-model.md 3.1) when clean.
 */
import { normalize } from '../normalize/index.js';
import type { CompiledSchema } from '../schema/compile.js';
import { LIMITS, type IdentifierTypeDefinition } from '../schema/definition.js';
import { observationEnvelopeSchema, type ObservationEnvelope } from './envelope.js';
import { isValidDateTime, serializedBytes, valueProblem } from './values.js';

export interface ObservationProblem {
  path: string;
  message: string;
}

/** What the validator needs to know about the submitting source (control table `SOURCE#<id>` / `META`). */
export interface SourceRegistration {
  sourceId: string;
  enabled: boolean;
  defaultObservationMode: 'snapshot' | 'patch';
  /** Asset types this source may report. Empty means any. */
  allowedAssetTypes: string[];
  /** Field names this source may report. Empty means any applicable field. */
  allowedFields: string[];
}

export interface NormalizedIdentifier {
  type: string;
  namespace: string;
  value: string;
  normalized: string;
  strength: 'strong' | 'weak';
}

/** An accepted observation with everything needed to interpret it later frozen in. */
export interface NormalizedObservation {
  sourceId: string;
  collectorId?: string;
  observationId: string;
  observedAt: string;
  assetType: string;
  observationMode: 'snapshot' | 'patch';
  /** Effective scope: explicit, or expanded from the source's allowed fields at ingestion. */
  scope: string[];
  identifiers: NormalizedIdentifier[];
  /** Field name -> value. `null` means the source asserts the field is empty. */
  attributes: Record<string, unknown>;
  artifacts: ObservationEnvelope['artifacts'];
  schemaVersion: string;
}

export interface ValidationResult {
  ok: boolean;
  problems: ObservationProblem[];
  observation?: NormalizedObservation;
}

function formatZodPath(path: PropertyKey[]): string {
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else out += out ? `.${String(seg)}` : String(seg);
  }
  return out || '(envelope)';
}

function namespaceFor(
  type: IdentifierTypeDefinition,
  env: ObservationEnvelope,
  normalizedIdentifiers: Map<string, string>,
): { namespace?: string; problem?: string } {
  switch (type.namespace.kind) {
    case 'global':
      return { namespace: '' };
    case 'source':
      return { namespace: env.sourceId };
    case 'field': {
      const ref = type.namespace.field;
      const fromIdentifier = normalizedIdentifiers.get(ref);
      if (fromIdentifier !== undefined) return { namespace: fromIdentifier };
      const fromAttribute = env.attributes[ref];
      if (typeof fromAttribute === 'string' && fromAttribute.length > 0)
        return { namespace: fromAttribute };
      return {
        problem: `identifier '${type.name}' is namespaced by '${ref}', which this observation does not supply`,
      };
    }
  }
}

export function validateObservation(
  schema: CompiledSchema,
  source: SourceRegistration,
  raw: unknown,
): ValidationResult {
  const problems: ObservationProblem[] = [];
  const bad = (path: string, message: string) => problems.push({ path, message });

  const parsed = observationEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) bad(formatZodPath(issue.path), issue.message);
    return { ok: false, problems };
  }
  const env = parsed.data;

  // Source and envelope-level checks.
  if (env.sourceId !== source.sourceId)
    bad(
      'sourceId',
      `observation names source '${env.sourceId}' but was submitted as '${source.sourceId}'`,
    );
  if (!source.enabled) bad('sourceId', `source '${source.sourceId}' is disabled`);
  if (!isValidDateTime(env.observedAt))
    bad('observedAt', `'${env.observedAt}' is not an RFC 3339 timestamp`);
  if (!schema.assetTypes.has(env.assetType))
    bad('assetType', `unknown asset type '${env.assetType}'`);
  else if (source.allowedAssetTypes.length && !source.allowedAssetTypes.includes(env.assetType)) {
    bad(
      'assetType',
      `source '${source.sourceId}' is not registered to report asset type '${env.assetType}'`,
    );
  }
  const mode = env.observationMode ?? source.defaultObservationMode;

  // Identifiers.
  const identifiers: NormalizedIdentifier[] = [];
  const normalizedById = new Map<string, string>();
  for (const [typeName, value] of Object.entries(env.identifiers)) {
    const type = schema.identifierTypes.get(typeName);
    if (!type) {
      bad(`identifiers.${typeName}`, `unknown identifier type '${typeName}'`);
      continue;
    }
    if (Buffer.byteLength(value, 'utf8') > LIMITS.maxIdentifierBytes) {
      bad(
        `identifiers.${typeName}`,
        `identifier is longer than ${LIMITS.maxIdentifierBytes} bytes`,
      );
      continue;
    }
    if (type.pattern && !new RegExp(type.pattern).test(value)) {
      bad(`identifiers.${typeName}`, `'${value}' does not match the pattern for '${typeName}'`);
      continue;
    }
    const normalized = normalize(type.normalization, value);
    if (normalized.length === 0) {
      bad(`identifiers.${typeName}`, `identifier is empty after normalization`);
      continue;
    }
    normalizedById.set(typeName, normalized);
    identifiers.push({ type: typeName, namespace: '', value, normalized, strength: type.strength });
  }
  // Namespaces are resolved after all identifiers are normalized (a namespace may be another identifier).
  for (const ident of identifiers) {
    const type = schema.identifierTypes.get(ident.type)!;
    const { namespace, problem } = namespaceFor(type, env, normalizedById);
    if (problem) bad(`identifiers.${ident.type}`, problem);
    else ident.namespace = namespace ?? '';
  }

  // Attributes.
  const attributes: Record<string, unknown> = {};
  const assetTypeKnown = schema.assetTypes.has(env.assetType);
  for (const [name, value] of Object.entries(env.attributes)) {
    const field = schema.fields.get(name);
    const at = `attributes.${name}`;
    if (!field) {
      bad(at, `unknown field '${name}'`);
      continue;
    }
    if (assetTypeKnown && !schema.fieldApplies(field, env.assetType)) {
      bad(at, `field '${name}' does not apply to asset type '${env.assetType}'`);
      continue;
    }
    if (source.allowedFields.length && !source.allowedFields.includes(name)) {
      bad(at, `source '${source.sourceId}' is not registered to report field '${name}'`);
      continue;
    }
    if (value === null) {
      attributes[name] = null; // explicit empty
      continue;
    }
    if (value === undefined) continue;
    const problem = valueProblem(field, value);
    if (problem) {
      bad(at, problem);
      continue;
    }
    if ((field.searchable || field.sortable) && typeof value === 'string') {
      const normalized = normalize(field.normalization, value);
      if (Buffer.byteLength(normalized, 'utf8') > LIMITS.maxIndexableValueBytes) {
        bad(
          at,
          `indexed field values are limited to ${LIMITS.maxIndexableValueBytes} bytes after normalization`,
        );
        continue;
      }
    }
    attributes[name] = value;
  }

  // Scope.
  let scope: string[];
  if (env.scope) {
    scope = env.scope;
    env.scope.forEach((name, i) => {
      const field = schema.fields.get(name);
      if (!field) bad(`scope[${i}]`, `unknown field '${name}'`);
      else if (assetTypeKnown && !schema.fieldApplies(field, env.assetType))
        bad(`scope[${i}]`, `field '${name}' does not apply to asset type '${env.assetType}'`);
    });
    for (const name of Object.keys(attributes)) {
      if (!scope.includes(name))
        bad(
          `scope`,
          `attribute '${name}' is reported but not in scope; add it to scope or drop it`,
        );
    }
  } else if (mode === 'snapshot') {
    // Freeze the expansion: the source's allowed fields at ingestion, or every applicable field.
    const applicable = assetTypeKnown
      ? (schema.fieldsByAssetType.get(env.assetType) ?? []).map((f) => f.name)
      : [];
    scope = source.allowedFields.length
      ? source.allowedFields.filter((n) => applicable.includes(n))
      : applicable;
  } else {
    scope = Object.keys(attributes);
  }

  // Artifacts total.
  const total = serializedBytes(attributes);
  if (total > 300 * 1024)
    bad(
      'attributes',
      `attributes serialize to ${total} bytes; the limit per observation is ${300 * 1024}`,
    );

  if (problems.length) return { ok: false, problems };
  const observation: NormalizedObservation = {
    sourceId: env.sourceId,
    observationId: env.observationId,
    observedAt: new Date(env.observedAt).toISOString(),
    assetType: env.assetType,
    observationMode: mode,
    scope,
    identifiers,
    attributes,
    artifacts: env.artifacts,
    schemaVersion: schema.document.schemaVersion,
  };
  if (env.collectorId) observation.collectorId = env.collectorId;
  return { ok: true, problems: [], observation };
}
