/**
 * Validate an observation against a compiled schema and a source's registration.
 * Produces every problem it can find so a collector author fixes them in one round (up to an
 * asset type it may not report, after which it stops), and a normalized observation (frozen
 * interpretation, data-model.md 3.1) when clean. These are admission rules: stored evidence is
 * never validated again here, so a later rule never changes what an old observation means.
 */
import { isIP } from 'node:net';
import type { z } from 'zod';
import { normalize } from '../normalize/index.js';
import { matcherFor } from '../pattern/index.js';
import type { CompiledSchema } from '../schema/compile.js';
import {
  isFieldName,
  isTypeName,
  LIMITS,
  type IdentifierTypeDefinition,
  type Normalization,
} from '../schema/definition.js';
import {
  MAX_OBSERVED_AHEAD_SECONDS,
  observationEnvelopeSchema,
  observationHeaderSchema,
  type ObservationEnvelope,
} from './envelope.js';
import { fixedIssueMessage, MALFORMED_KEY_MESSAGE } from './issues.js';
import { unstorableNumberProblem } from './numbers.js';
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
  /**
   * When the 5-minute allowance for `observedAt` starts, if not at `receivedAt`: ingestion gives
   * the API's own receipt time, which comes first, so time the request spent waiting before
   * `receivedAt` was taken does not lengthen it. An RFC 3339 timestamp. Only checked, never stored.
   */
  observedAtWindowStart?: string;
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

function formatZodPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else out += out ? `.${String(seg)}` : String(seg);
  }
  return out || '(envelope)';
}

/**
 * The rule each keyed member's keys must meet, in full (the length limit and reserved names
 * included): a field name's, or an identifier type's.
 */
const KEY_RULES: Record<string, (key: string) => boolean> = {
  attributes: isFieldName,
  identifiers: isTypeName,
};

/**
 * A structural problem as a collector sees it: fixed text (issues.ts), at a path that holds no
 * text of the caller's. A key of `attributes` or `identifiers` is the caller's: it stays in the
 * path only when it is a well-formed name, so a malformed one is reported at `attributes` or
 * `identifiers` itself, as a malformed key: the problem with its value would describe a value
 * the path no longer names. An unknown member is reported at the object that holds it, unnamed.
 */
function envelopeIssueProblem(issue: z.core.$ZodIssue): ObservationProblem {
  const path: readonly PropertyKey[] =
    issue.code === 'invalid_key' ? issue.path.slice(0, -1) : issue.path;
  const [member, key] = path;
  const rule = typeof member === 'string' ? KEY_RULES[member] : undefined;
  if (rule && path.length > 1 && !(typeof key === 'string' && rule(key)))
    return { path: formatZodPath(path.slice(0, 1)), message: MALFORMED_KEY_MESSAGE };
  return { path: formatZodPath(path), message: fixedIssueMessage(issue) };
}

/** The members whose meaning depends on the asset type, as validateObservation walks them. */
const TYPED_MEMBERS: readonly string[] = ['attributes', 'identifiers', 'scope'];

/**
 * The envelope as the first nesting walk sees it: without TYPED_MEMBERS, which are walked only
 * once the asset type is known and allowed. Only a plain object is copied (each key as an own
 * key, `__proto__` included, so the walk still sees it); anything else is walked as it is, and
 * the walk or the parse refuses it.
 */
function withoutTypedMembers(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const proto: unknown = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return raw;
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !TYPED_MEMBERS.includes(k)));
}

/**
 * The nesting walk over TYPED_MEMBERS of an envelope the first walk passed (so a plain object),
 * each at its depth inside the envelope, with a problem reported at the member.
 */
function typedMemberProblems(raw: object): ObservationProblem[] {
  const problems: ObservationProblem[] = [];
  for (const member of TYPED_MEMBERS) {
    const value: unknown = (raw as Record<string, unknown>)[member];
    const p = nestingProblem(value, 1, new Set(), MAX_ENVELOPE_DEPTH, false);
    if (p) problems.push({ path: member, message: p });
  }
  return problems;
}

/*
 * Problem messages name the rule that was broken, never its settings (a pattern, an identifier
 * type's namespace) and never the value, raw or normalized; the path says where. See values.ts.
 */

/** After normalization under a rule, does the value have the shape that rule implies? */
function formatProblemAfterNormalization(
  rule: Normalization,
  normalized: string,
): string | undefined {
  switch (rule) {
    case 'ip':
      return isIP(normalized) ? undefined : 'is not an IPv4 or IPv6 address';
    case 'mac':
      return isValidMac(normalized) ? undefined : 'is not a MAC address';
    case 'hostname':
      return isValidHostname(normalized) ? undefined : 'is not a valid hostname';
    case 'uri':
      return isValidUri(normalized) ? undefined : 'is not a URI';
    default:
      return undefined;
  }
}

/** An identifier whose namespace comes from a value the observation does not carry. */
const NAMESPACE_MISSING = 'is namespaced by a field or identifier this observation does not supply';

/**
 * The latest `observedAt` a request received at `receivedAt` (a valid RFC 3339 timestamp)
 * accepts, in the canonical stored form, so the two compare as text at full precision. Undefined
 * when the limit falls past year 9999, where no valid timestamp can reach it.
 */
function latestObservedAt(receivedAt: string): string | undefined {
  const canonical = toUtcTimestamp(receivedAt);
  const seconds = Date.parse(`${canonical.slice(0, 19)}Z`);
  const limit = new Date(seconds + MAX_OBSERVED_AHEAD_SECONDS * 1000).toISOString();
  if (!/^\d{4}-/.test(limit)) return undefined;
  return limit.slice(0, 19) + canonical.slice(19);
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
        if (!other) return { problem: NAMESPACE_MISSING };
        return {
          namespace: `id:${other.type}#${encodeKeyComponent(other.namespace)}#${encodeKeyComponent(other.normalized)}`,
        };
      }
      const stored = attributes[ref];
      if (typeof stored === 'string' && stored.length > 0) {
        if (Buffer.byteLength(stored, 'utf8') > LIMITS.maxIndexableValueBytes) {
          return {
            problem: `is namespaced by a value too long to serve as a namespace (limit ${LIMITS.maxIndexableValueBytes} bytes)`,
          };
        }
        return { namespace: `attr:${ref}#${encodeKeyComponent(stored)}` };
      }
      return { problem: NAMESPACE_MISSING };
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
    if (format) return fault('format', `identifier ${id.type} ${format}`);
    const { namespace, problem } = namespaceFor(type, schema, sourceId, byType, attributes);
    if (problem) return fault('namespace', `identifier ${id.type} ${problem}`);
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
  const seen = new Set<string>();
  // Each problem once: several malformed keys of one member are one problem.
  const bad = (path: string, message: string) => {
    const id = `${path}\n${message}`;
    if (seen.has(id)) return;
    seen.add(id);
    problems.push({ path, message });
  };
  const addIssues = (issues: readonly z.core.$ZodIssue[]) => {
    for (const issue of issues) {
      const p = envelopeIssueProblem(issue);
      bad(p.path, p.message);
    }
  };

  // Guard the envelope before anything parses it, except the members whose meaning depends on
  // the asset type: those are walked once the type is known and allowed, so a refused type gets
  // that problem, not one about them. Attribute values get the documented per-value depth limit
  // separately inside storedValue(). Numbers are left to the checks that own them (each
  // attribute's, an artifact's byte count), so a refused number is reported where it is, not as
  // the whole envelope.
  const nesting = nestingProblem(withoutTypedMembers(raw), 0, new Set(), MAX_ENVELOPE_DEPTH, false);
  if (nesting) return { ok: false, problems: [{ path: '(envelope)', message: nesting }] };
  const assetTypeProblem = (assetType: string) =>
    !schema.assetTypes.has(assetType)
      ? 'unknown asset type'
      : source.allowedAssetTypes.length && !source.allowedAssetTypes.includes(assetType)
        ? 'this source is not registered to report this asset type'
        : undefined;
  // The envelope first, without the members whose meaning depends on the asset type: those are
  // parsed only once the asset type is known and allowed. Inputs are reported to the issues
  // only so issues.ts can tell an infinite number from a wrong type; they are never repeated.
  const header = observationHeaderSchema.safeParse(raw, { reportInput: true });
  if (!header.success) {
    addIssues(header.error.issues);
    // With an asset type the source may report, the other members' shape too, so they can all
    // be fixed in one round: nothing they say then describes a type the source may not see.
    const assetType =
      typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        ? (raw as { assetType?: unknown }).assetType
        : undefined;
    if (typeof assetType === 'string' && !assetTypeProblem(assetType)) {
      const nested = typedMemberProblems(raw as object);
      for (const p of nested) bad(p.path, p.message);
      if (!nested.length) {
        const whole = observationEnvelopeSchema.safeParse(raw, { reportInput: true });
        if (!whole.success) addIssues(whole.error.issues);
      }
    }
    return { ok: false, problems };
  }
  const head = header.data;

  // Source and envelope-level checks.
  if (head.sourceId !== source.sourceId)
    bad('sourceId', 'observation names another source than the one it was submitted for');
  if (!source.enabled) bad('sourceId', 'source is disabled');
  if (!source.registryVersion) bad('(context)', 'source registration has no registry version');
  const observedAtValid = isValidDateTime(head.observedAt);
  const receivedAtValid = isValidDateTime(context.receivedAt);
  if (!observedAtValid) bad('observedAt', 'is not an RFC 3339 timestamp with a real calendar date');
  if (!receivedAtValid) bad('(context)', 'receivedAt is not an RFC 3339 timestamp');
  const windowStart = context.observedAtWindowStart ?? context.receivedAt;
  const windowStartValid = isValidDateTime(windowStart);
  if (context.observedAtWindowStart !== undefined && !windowStartValid)
    bad('(context)', 'observedAtWindowStart is not an RFC 3339 timestamp');
  if (observedAtValid && receivedAtValid && windowStartValid) {
    // Newer observations win when views merge, so a fast clock would win every comparison.
    // Compared as canonical UTC instants at the nanosecond precision Muster keeps. No lower
    // bound: late history is welcome. Only admission checks this; stored evidence never is.
    const latest = latestObservedAt(windowStart);
    if (latest !== undefined && toUtcTimestamp(head.observedAt) > latest)
      bad(
        'observedAt',
        `is more than ${MAX_OBSERVED_AHEAD_SECONDS / 60} minutes after the request was received; check the collector's clock`,
      );
  }
  if (!context.schemaRevision) bad('(context)', 'ingestion context has no schema revision');
  // The asset type decides which fields and identifiers apply, so after an unknown or refused
  // one nothing is checked further, not even the shape or nesting of attributes, identifiers or
  // scope: the problems would describe a type the source may not see. Only what was found before
  // it (the envelope's other members, source, times and context) stays.
  const typeProblem = assetTypeProblem(head.assetType);
  if (typeProblem) {
    bad('assetType', typeProblem);
    return { ok: false, problems };
  }
  // Now those members: walked, then the whole envelope parsed. The header has passed, so only
  // they can fail here.
  const nested = typedMemberProblems(raw as object);
  if (nested.length) {
    for (const p of nested) bad(p.path, p.message);
    return { ok: false, problems };
  }
  const parsed = observationEnvelopeSchema.safeParse(raw, { reportInput: true });
  if (!parsed.success) {
    addIssues(parsed.error.issues);
    return { ok: false, problems };
  }
  const env = parsed.data;
  const mode = env.observationMode ?? source.defaultObservationMode;
  const fieldAllowed = (name: string) =>
    source.allowedFields.length === 0 || source.allowedFields.includes(name);

  // Attributes first: namespaces may depend on stored attribute values.
  const attributes: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(env.attributes)) {
    // The envelope checked the name's form; a name past the length limit, or a reserved one,
    // names no field, and is not repeated.
    if (!isFieldName(name)) {
      bad('attributes', MALFORMED_KEY_MESSAGE);
      continue;
    }
    const field = schema.fields.get(name);
    const at = `attributes.${name}`;
    if (!field) {
      bad(at, 'unknown field');
      continue;
    }
    if (!schema.fieldApplies(field, env.assetType)) {
      bad(at, 'field does not apply to this asset type');
      continue;
    }
    if (!fieldAllowed(name)) {
      bad(at, 'this source is not registered to report this field');
      continue;
    }
    if (value === null) {
      attributes[name] = null; // explicit empty
      continue;
    }
    if (value === undefined) continue;
    // Every number in the value, at any depth, must be stored exactly (numbers.ts). The envelope
    // walk above has bounded the value's depth and refused cycles.
    const unstorable = unstorableNumberProblem(value);
    if (unstorable) {
      bad(at, unstorable);
      continue;
    }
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
    if (!isTypeName(typeName)) {
      bad('identifiers', MALFORMED_KEY_MESSAGE);
      continue;
    }
    const type = schema.identifierTypes.get(typeName);
    const at = `identifiers.${typeName}`;
    if (!type) {
      bad(at, 'unknown identifier type');
      continue;
    }
    if (Buffer.byteLength(value, 'utf8') > LIMITS.maxIdentifierBytes) {
      bad(at, `identifier is longer than ${LIMITS.maxIdentifierBytes} bytes`);
      continue;
    }
    if (type.pattern && !matcherFor(type.pattern).test(value)) {
      bad(at, "does not match the identifier type's pattern");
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
      // The length is not repeated: it would show how the value was normalized.
      if (Buffer.byteLength(identifierKey(full), 'utf8') > MAX_KEY_BYTES) {
        bad(
          `identifiers.${ident.type}`,
          `identifier key would be longer than ${MAX_KEY_BYTES} bytes once encoded`,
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
      if (!field) bad(`scope[${i}]`, 'unknown field');
      else if (!schema.fieldApplies(field, env.assetType))
        bad(`scope[${i}]`, 'field does not apply to this asset type');
      else if (!fieldAllowed(name))
        bad(`scope[${i}]`, 'this source is not registered to report this field');
    });
    // At the attribute, whose name is a field of this type that the source may report; the
    // message itself stays fixed.
    for (const name of Object.keys(attributes)) {
      if (!scope.includes(name))
        bad(`attributes.${name}`, 'is reported but not in scope; add it to scope or drop it');
    }
  } else if (mode === 'snapshot') {
    // Freeze the expansion: the source's allowed fields at ingestion, or every applicable field.
    const applicable = (schema.fieldsByAssetType.get(env.assetType) ?? []).map((f) => f.name);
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

  // The whole stored observation must fit comfortably in one item. Ingestion also bounds the
  // item as DynamoDB measures it (backend/src/ingest/service.ts), which only it can build.
  if (serializedBytes(observation) > MAX_OBSERVATION_BYTES) {
    return {
      ok: false,
      problems: [
        {
          path: '(envelope)',
          message: `observation serializes to more than ${MAX_OBSERVATION_BYTES} bytes once normalized`,
        },
      ],
    };
  }
  return { ok: true, problems: [], observation };
}
