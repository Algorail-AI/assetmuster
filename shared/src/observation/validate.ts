/**
 * Validate an observation against a compiled schema and a source's registration.
 * Produces every problem it can find so a collector author fixes them in one round,
 * and a normalized observation (frozen interpretation, data-model.md 3.1) when clean.
 */
import { isIP } from 'node:net';
import { normalize } from '../normalize/index.js';
import type { CompiledSchema } from '../schema/compile.js';
import {
  LIMITS,
  type FieldDefinition,
  type IdentifierTypeDefinition,
  type Normalization,
} from '../schema/definition.js';
import { observationEnvelopeSchema, type ObservationEnvelope } from './envelope.js';
import {
  isValidDateTime,
  isValidHostname,
  isValidMac,
  isValidUri,
  nestingProblem,
  serializedBytes,
  toUtcTimestamp,
  valueProblem,
} from './values.js';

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
  /** Version of the source registry this registration came from (recorded on the observation). */
  registryVersion?: string;
}

/** Trusted facts about the ingestion request itself, supplied by the API layer. */
export interface IngestionContext {
  /** When the platform received the request; part of the observation ordering (data-model.md 3.2). */
  receivedAt: string;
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
  receivedAt: string;
  assetType: string;
  observationMode: 'snapshot' | 'patch';
  /** Effective scope: explicit, or expanded from the source's allowed fields at ingestion. */
  scope: string[];
  identifiers: NormalizedIdentifier[];
  /** Field name -> normalized value. `null` means the source asserts the field is empty. */
  attributes: Record<string, unknown>;
  artifacts: ObservationEnvelope['artifacts'];
  schemaVersion: string;
  sourceRegistryVersion: string;
}

export interface ValidationResult {
  ok: boolean;
  problems: ObservationProblem[];
  observation?: NormalizedObservation;
}

/** Serialized size cap for one accepted observation (below the DynamoDB item limit with headroom). */
export const MAX_OBSERVATION_BYTES = 300 * 1024;

function formatZodPath(path: PropertyKey[]): string {
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else out += out ? `.${String(seg)}` : String(seg);
  }
  return out || '(envelope)';
}

/** After normalization under a rule, does the value have the shape that rule implies? */
function formatProblemAfterNormalization(
  rule: Normalization,
  normalized: string,
): string | undefined {
  switch (rule) {
    case 'ip':
      return isIP(normalized) ? undefined : `'${normalized}' is not an IPv4 or IPv6 address`;
    case 'mac':
      return isValidMac(normalized) ? undefined : `'${normalized}' is not a MAC address`;
    case 'hostname':
      return isValidHostname(normalized) ? undefined : `'${normalized}' is not a valid hostname`;
    case 'uri':
      return isValidUri(normalized) ? undefined : `'${normalized}' is not a URI`;
    default:
      return undefined;
  }
}

/** The stored form of an accepted attribute value: normalized per the field's rules. */
function normalizeAttribute(field: FieldDefinition, value: unknown): unknown {
  if (typeof value === 'string') {
    if (field.type === 'datetime') return toUtcTimestamp(value);
    if (field.type === 'hostname') return normalize('hostname', value);
    if (field.type === 'ipAddress') return normalize('ip', value);
    return normalize(field.normalization, value);
  }
  if (Array.isArray(value) && field.type === 'list') {
    return value.map((entry) =>
      typeof entry === 'string' ? normalize(field.normalization, entry) : entry,
    );
  }
  return value;
}

function namespaceFor(
  type: IdentifierTypeDefinition,
  schema: CompiledSchema,
  env: ObservationEnvelope,
  identifiers: Map<string, NormalizedIdentifier>,
  attributes: Record<string, unknown>,
): { namespace?: string; problem?: string } {
  switch (type.namespace.kind) {
    case 'global':
      return { namespace: '' };
    case 'source':
      return { namespace: env.sourceId };
    case 'field': {
      const ref = type.namespace.field;
      const byIdentifier = identifiers.get(ref);
      if (byIdentifier) {
        // The referenced identifier's complete identity, so two sources' native id "123" stay distinct.
        return {
          namespace: `${byIdentifier.type}#${byIdentifier.namespace}#${byIdentifier.normalized}`,
        };
      }
      const field = schema.fields.get(ref);
      const raw = attributes[ref];
      if (field && typeof raw === 'string') {
        const normalized = normalizeAttribute(field, raw);
        if (typeof normalized === 'string' && normalized.length > 0)
          return { namespace: `${ref}#${normalized}` };
      }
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
  context: IngestionContext = { receivedAt: new Date().toISOString() },
): ValidationResult {
  const problems: ObservationProblem[] = [];
  const bad = (path: string, message: string) => problems.push({ path, message });

  const nesting = nestingProblem(raw);
  if (nesting) return { ok: false, problems: [{ path: '(envelope)', message: nesting }] };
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
    bad('observedAt', `'${env.observedAt}' is not an RFC 3339 timestamp with a real calendar date`);
  if (!isValidDateTime(context.receivedAt))
    bad('(context)', `receivedAt '${context.receivedAt}' is not an RFC 3339 timestamp`);
  const assetTypeKnown = schema.assetTypes.has(env.assetType);
  if (!assetTypeKnown) bad('assetType', `unknown asset type '${env.assetType}'`);
  else if (source.allowedAssetTypes.length && !source.allowedAssetTypes.includes(env.assetType)) {
    bad(
      'assetType',
      `source '${source.sourceId}' is not registered to report asset type '${env.assetType}'`,
    );
  }
  const mode = env.observationMode ?? source.defaultObservationMode;
  const fieldAllowed = (name: string) =>
    source.allowedFields.length === 0 || source.allowedFields.includes(name);

  // Attributes first: namespaces may depend on normalized attribute values.
  const attributes: Record<string, unknown> = {};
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
    if (!fieldAllowed(name)) {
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
    const stored = normalizeAttribute(field, value);
    if (field.searchable || field.sortable) {
      const indexBytes =
        typeof stored === 'string' ? Buffer.byteLength(stored, 'utf8') : serializedBytes(stored);
      if (indexBytes > LIMITS.maxIndexableValueBytes) {
        bad(
          at,
          `indexed field values are limited to ${LIMITS.maxIndexableValueBytes} bytes after normalization`,
        );
        continue;
      }
    }
    attributes[name] = stored;
  }

  // Identifiers: normalize, format-check, then resolve namespaces.
  const identifiers = new Map<string, NormalizedIdentifier>();
  for (const [typeName, value] of Object.entries(env.identifiers)) {
    const type = schema.identifierTypes.get(typeName);
    const at = `identifiers.${typeName}`;
    if (!type) {
      bad(at, `unknown identifier type '${typeName}'`);
      continue;
    }
    if (Buffer.byteLength(value, 'utf8') > LIMITS.maxIdentifierBytes) {
      bad(at, `identifier is longer than ${LIMITS.maxIdentifierBytes} bytes`);
      continue;
    }
    if (type.pattern && !new RegExp(type.pattern).test(value)) {
      bad(at, `'${value}' does not match the pattern for '${typeName}'`);
      continue;
    }
    const normalized = normalize(type.normalization, value);
    if (normalized.length === 0) {
      bad(at, `identifier is empty after normalization`);
      continue;
    }
    if (Buffer.byteLength(normalized, 'utf8') > LIMITS.maxIdentifierBytes) {
      bad(at, `identifier is longer than ${LIMITS.maxIdentifierBytes} bytes after normalization`);
      continue;
    }
    const format = formatProblemAfterNormalization(type.normalization, normalized);
    if (format) {
      bad(at, format);
      continue;
    }
    identifiers.set(typeName, {
      type: typeName,
      namespace: '',
      value,
      normalized,
      strength: type.strength,
    });
  }
  for (const ident of identifiers.values()) {
    const type = schema.identifierTypes.get(ident.type)!;
    const { namespace, problem } = namespaceFor(type, schema, env, identifiers, attributes);
    if (problem) bad(`identifiers.${ident.type}`, problem);
    else ident.namespace = namespace ?? '';
  }

  // Scope: every entry must exist, apply, and be permitted for this source, because in
  // snapshot mode an in-scope absent field retracts that source's earlier value.
  let scope: string[];
  if (env.scope) {
    scope = env.scope;
    env.scope.forEach((name, i) => {
      const field = schema.fields.get(name);
      if (!field) bad(`scope[${i}]`, `unknown field '${name}'`);
      else if (assetTypeKnown && !schema.fieldApplies(field, env.assetType))
        bad(`scope[${i}]`, `field '${name}' does not apply to asset type '${env.assetType}'`);
      else if (!fieldAllowed(name))
        bad(
          `scope[${i}]`,
          `source '${source.sourceId}' is not registered to report field '${name}'`,
        );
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

  if (problems.length) return { ok: false, problems };
  const observation: NormalizedObservation = {
    sourceId: env.sourceId,
    observationId: env.observationId,
    observedAt: toUtcTimestamp(env.observedAt),
    receivedAt: toUtcTimestamp(context.receivedAt),
    assetType: env.assetType,
    observationMode: mode,
    scope,
    identifiers: [...identifiers.values()],
    attributes,
    artifacts: env.artifacts,
    schemaVersion: schema.document.schemaVersion,
    sourceRegistryVersion: source.registryVersion ?? 'unversioned',
  };
  if (env.collectorId) observation.collectorId = env.collectorId;

  // The whole stored observation must fit comfortably in one item.
  const total = serializedBytes(observation);
  if (total > MAX_OBSERVATION_BYTES) {
    return {
      ok: false,
      problems: [
        {
          path: '(envelope)',
          message: `observation serializes to ${total} bytes; the limit is ${MAX_OBSERVATION_BYTES}`,
        },
      ],
    };
  }
  return { ok: true, problems: [], observation };
}
