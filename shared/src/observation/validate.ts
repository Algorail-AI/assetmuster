/**
 * Validate an observation against a compiled schema and a source's registration.
 * Produces every problem it can find so a collector author fixes them in one round,
 * and a normalized observation (frozen interpretation, data-model.md 3.1) when clean.
 */
import { isIP } from 'node:net';
import { normalize } from '../normalize/index.js';
import { matcherFor } from '../pattern/index.js';
import type { CompiledSchema } from '../schema/compile.js';
import { LIMITS, type IdentifierTypeDefinition, type Normalization } from '../schema/definition.js';
import { observationEnvelopeSchema, type ObservationEnvelope } from './envelope.js';
import {
  isValidDateTime,
  isValidHostname,
  isValidMac,
  isValidUri,
  MAX_NESTING_DEPTH,
  nestingProblem,
  serializedBytes,
  storedValue,
  toUtcTimestamp,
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
  /** Version of the source registry this registration came from; frozen into every accepted observation. */
  registryVersion: string;
}

/** Trusted facts about the ingestion request itself, supplied by the API layer. */
export interface IngestionContext {
  /** When the platform received the request; part of the observation ordering (data-model.md 3.2). */
  receivedAt: string;
  /** The stored, immutable revision of the schema the observation was validated against (control table SCHEMA/V#n). */
  schemaRevision: string;
}

export interface NormalizedIdentifier {
  type: string;
  /** Encoded namespace: '' (global), `src:<sourceId>`, `id:<type>#<namespace>#<normalized>`, or `attr:<field>#<normalized>`. */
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
  /** Field name -> stored (normalized) value. `null` means the source asserts the field is empty. */
  attributes: Record<string, unknown>;
  artifacts: ObservationEnvelope['artifacts'];
  schemaVersion: string;
  /** The stored revision that actually validated this observation; what a rebuild replays under. */
  schemaRevision: string;
  sourceRegistryVersion: string;
}

export interface ValidationResult {
  ok: boolean;
  problems: ObservationProblem[];
  observation?: NormalizedObservation;
}

/** Serialized size cap for one accepted observation (below the DynamoDB item limit with headroom). */
export const MAX_OBSERVATION_BYTES = 300 * 1024;
/** Encoded namespace budget: the identifier key is IDENT#<type>#<namespace>#<normalized> under 1,024 bytes. */
export const MAX_NAMESPACE_BYTES = 512;
/** DynamoDB's limit on a sort key value. */
export const MAX_KEY_BYTES = 1024;
/**
 * Most identifiers one observation may carry (ADR-0017 section 4): it bounds the identity work,
 * and the items, of one decision transaction.
 */
export const MAX_IDENTIFIERS_PER_OBSERVATION = 24;

/**
 * The canonical identifier key (data-model.md 6.3), built exactly as storage will
 * build it, so the validator can guarantee it fits. Every component is
 * percent-encoded, including the already-encoded namespace.
 */
export function identifierKey(ident: NormalizedIdentifier): string {
  return `IDENT#${encodeKeyComponent(ident.type)}#${encodeKeyComponent(ident.namespace)}#${encodeKeyComponent(ident.normalized)}`;
}
/** The envelope adds up to four levels around an attribute value (root, attributes, value...). */
const MAX_ENVELOPE_DEPTH = MAX_NESTING_DEPTH + 4;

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

/**
 * Key components are percent-encoded so that '#' (the key separator) and '%' inside a
 * value can never make two different component lists produce the same key
 * (data-model.md 6.3). Applied to every value that becomes part of a namespace or key.
 */
export function encodeKeyComponent(value: string): string {
  return value.replace(/%/g, '%25').replace(/#/g, '%23');
}

/**
 * Encode an identifier's namespace unambiguously. The kind prefix means an identifier
 * type and an attribute with the same name can never produce the same namespace.
 */
function namespaceFor(
  type: IdentifierTypeDefinition,
  schema: CompiledSchema,
  sourceId: string,
  resolved: Map<string, NormalizedIdentifier>,
  attributes: Record<string, unknown>,
): { namespace?: string; problem?: string } {
  switch (type.namespace.kind) {
    case 'global':
      return { namespace: '' };
    case 'source':
      return { namespace: `src:${encodeKeyComponent(sourceId)}` };
    case 'field': {
      const ref = type.namespace.field;
      if (schema.identifierTypes.has(ref)) {
        const other = resolved.get(ref);
        if (!other)
          return {
            problem: `identifier '${type.name}' is namespaced by identifier '${ref}', which this observation does not supply`,
          };
        return {
          namespace: `id:${other.type}#${encodeKeyComponent(other.namespace)}#${encodeKeyComponent(other.normalized)}`,
        };
      }
      const stored = attributes[ref];
      if (typeof stored === 'string' && stored.length > 0) {
        if (Buffer.byteLength(stored, 'utf8') > LIMITS.maxIndexableValueBytes) {
          return {
            problem: `attribute '${ref}' is too long to serve as a namespace (limit ${LIMITS.maxIndexableValueBytes} bytes)`,
          };
        }
        return { namespace: `attr:${ref}#${encodeKeyComponent(stored)}` };
      }
      return {
        problem: `identifier '${type.name}' is namespaced by '${ref}', which this observation does not supply`,
      };
    }
  }
}

/**
 * Re-run ingestion's identifier checks on a stored observation, against its frozen schema
 * revision: each value matches its type's pattern, normalizes to the stored normalized form,
 * has that form's shape, and carries exactly the namespace its type and the observation's other
 * values give (ADR-0018 section 5). An observation read back from S3 has
 * no decision pinning it, so nothing it says is taken on trust. Returns the first problem.
 */
export function storedIdentifierProblem(
  schema: CompiledSchema,
  sourceId: string,
  attributes: Record<string, unknown>,
  identifiers: readonly NormalizedIdentifier[],
): string | undefined {
  return storedIdentifierFault(schema, sourceId, attributes, identifiers)?.message;
}

/** Which of ingestion's identifier checks a stored identifier failed. */
export type StoredIdentifierRule = 'type' | 'pattern' | 'normalized' | 'format' | 'namespace';

/**
 * storedIdentifierProblem, with the failure's parts apart: the identifier's type as stored, the
 * check it failed, and the message. A caller that must not repeat stored values (a log line, a
 * saved stop reason) uses the rule and a type name it has found in the schema, not the message,
 * which can quote the normalized value.
 */
export function storedIdentifierFault(
  schema: CompiledSchema,
  sourceId: string,
  attributes: Record<string, unknown>,
  identifiers: readonly NormalizedIdentifier[],
): { type: string; rule: StoredIdentifierRule; message: string } | undefined {
  const byType = new Map(identifiers.map((i) => [i.type, i]));
  for (const id of identifiers) {
    const fault = (rule: StoredIdentifierRule, message: string) => ({
      type: id.type,
      rule,
      message,
    });
    const type = schema.identifierTypes.get(id.type);
    if (!type) return fault('type', `identifier type ${id.type} is not in its schema revision`);
    if (type.pattern && !matcherFor(type.pattern).test(id.value))
      return fault('pattern', `identifier ${id.type} does not match the pattern of its type`);
    if (normalize(type.normalization, id.value) !== id.normalized)
      return fault('normalized', `identifier ${id.type} is not stored as its value normalized`);
    const format = formatProblemAfterNormalization(type.normalization, id.normalized);
    if (format) return fault('format', `identifier ${id.type}: ${format}`);
    const { namespace, problem } = namespaceFor(type, schema, sourceId, byType, attributes);
    if (problem) return fault('namespace', problem);
    if (namespace !== id.namespace)
      return fault(
        'namespace',
        `identifier ${id.type} has a namespace its type and observation do not give`,
      );
  }
  return undefined;
}

export function validateObservation(
  schema: CompiledSchema,
  source: SourceRegistration,
  raw: unknown,
  context: IngestionContext,
): ValidationResult {
  const problems: ObservationProblem[] = [];
  const bad = (path: string, message: string) => problems.push({ path, message });

  // Guard the envelope as a whole before anything walks it; attribute values get the
  // documented per-value depth limit separately inside storedValue().
  const nesting = nestingProblem(raw, 0, new Set(), MAX_ENVELOPE_DEPTH);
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
  if (!source.registryVersion) bad('(context)', 'source registration has no registry version');
  if (!isValidDateTime(env.observedAt))
    bad('observedAt', `'${env.observedAt}' is not an RFC 3339 timestamp with a real calendar date`);
  if (!isValidDateTime(context.receivedAt))
    bad('(context)', `receivedAt '${context.receivedAt}' is not an RFC 3339 timestamp`);
  if (!context.schemaRevision) bad('(context)', 'ingestion context has no schema revision');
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

  // Attributes first: namespaces may depend on stored attribute values.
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
    const { stored, problem } = storedValue(field, value);
    if (problem) {
      bad(at, problem);
      continue;
    }
    attributes[name] = stored;
  }

  // Identifiers: normalize and format-check each, then resolve namespaces in dependency
  // order (global and source first, field-namespaced second), independent of the order
  // the collector wrote them in.
  const pending = new Map<string, NormalizedIdentifier>();
  const identifierCount = Object.keys(env.identifiers).length;
  if (identifierCount > MAX_IDENTIFIERS_PER_OBSERVATION)
    bad(
      'identifiers',
      `${identifierCount} identifiers; an observation may carry at most ${MAX_IDENTIFIERS_PER_OBSERVATION}`,
    );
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
    if (type.pattern && !matcherFor(type.pattern).test(value)) {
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
    pending.set(typeName, {
      type: typeName,
      namespace: '',
      value,
      normalized,
      strength: type.strength,
    });
  }
  const resolved = new Map<string, NormalizedIdentifier>();
  const passes: Array<(kind: string) => boolean> = [
    (kind) => kind !== 'field',
    (kind) => kind === 'field',
  ];
  for (const wanted of passes) {
    for (const ident of pending.values()) {
      const type = schema.identifierTypes.get(ident.type)!;
      if (!wanted(type.namespace.kind) || resolved.has(ident.type)) continue;
      const { namespace, problem } = namespaceFor(type, schema, env.sourceId, resolved, attributes);
      if (problem) {
        bad(`identifiers.${ident.type}`, problem);
        continue;
      }
      if (Buffer.byteLength(namespace ?? '', 'utf8') > MAX_NAMESPACE_BYTES) {
        bad(`identifiers.${ident.type}`, `encoded namespace exceeds ${MAX_NAMESPACE_BYTES} bytes`);
        continue;
      }
      const full: NormalizedIdentifier = { ...ident, namespace: namespace ?? '' };
      const keyBytes = Buffer.byteLength(identifierKey(full), 'utf8');
      if (keyBytes > MAX_KEY_BYTES) {
        bad(
          `identifiers.${ident.type}`,
          `identifier key would be ${keyBytes} bytes once encoded; the limit is ${MAX_KEY_BYTES}`,
        );
        continue;
      }
      resolved.set(ident.type, full);
    }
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
    identifiers: [...resolved.values()],
    attributes,
    artifacts: env.artifacts,
    schemaVersion: schema.document.schemaVersion,
    schemaRevision: context.schemaRevision,
    sourceRegistryVersion: source.registryVersion,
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
