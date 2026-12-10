/**
 * Bounded validators at the pipeline's boundaries (ADR-0017 section 1). Nothing read from storage
 * is used before it passes: a decision before it deletes a to-do or continues after a lost
 * response, and a stored observation before it is resolved or folded. A failure is counted,
 * alarmed, and leaves the work item for an operator; it is never "fixed up".
 *
 * A failure's message is logged, and a stopped rebuild saves it, so it is fixed text: it never
 * quotes a parser's message (which repeats the stored text), a stored value, or a name read from
 * the damaged item. It names a field, asset type or identifier type only once that name has been
 * found in the schema revision, and a revision only once it has the form of one.
 */
import {
  artifactReferenceSchema,
  canonicalJson,
  identifierKey,
  LIMITS,
  MAX_KEY_BYTES,
  MAX_NAMESPACE_BYTES,
  storedIdentifierFault,
  valueProblem,
  type CompiledSchema,
  type NormalizedIdentifier,
  type NormalizedObservation,
  type StoredIdentifierRule,
} from '@muster/shared';
import { isUlid } from '../ids.js';
import type { OccurrenceId } from './keys.js';
import { DECISION_FORMAT, MAX_LISTED_CANDIDATES, type Decision, type Occurrence } from './model.js';

export class ValidationFailure extends Error {}

const MAX_DECISION_BYTES = 40 * 1024;
const MAX_OBSERVATION_BYTES = 320 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;
const REVISION = /^[1-9][0-9]{0,8}$/;

/** True when `value` has the form of a schema revision: a positive whole number, as text. */
export const isRevision = (value: unknown): value is string =>
  typeof value === 'string' && REVISION.test(value);
/** The shared normalizer's fixed-width UTC timestamp: nine fraction digits. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;
const fail = (m: string): never => {
  throw new ValidationFailure(m);
};

/** The canonical JSON form of `value`, or undefined when it has none. */
function canonicalOrNothing(value: unknown): string | undefined {
  try {
    return canonicalJson(value);
  } catch {
    // Its message names the property at fault, which is part of the damaged item.
    return undefined;
  }
}

/**
 * Stored text that must be canonical JSON, parsed. `what` names the kind of object in the
 * failure ("stored decision archive"); the parser's own message is never passed on.
 */
export function parseCanonical(body: string, what: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return fail(`${what} is not valid JSON`);
  }
  if (canonicalOrNothing(parsed) !== body) fail(`${what} is not canonical JSON`);
  return parsed;
}

const COMMON = [
  'kind',
  'sourceId',
  'observationId',
  'instance',
  'receivedAt',
  'observedAt',
  'evidenceDigest',
  'schemaRevision',
  'decidedAt',
  'decisionFormat',
  'resolverVersion',
  'hotUntil',
  'rule',
  'reasons',
];
const ALLOWED: Record<Decision['kind'], Set<string>> = {
  assigned: new Set([...COMMON, 'assetId', 'created']),
  parked: new Set([...COMMON, 'parked']),
};

/** Check a decision read from DynamoDB or S3 before using it for anything. */
export function validateDecision(value: unknown, expected: OccurrenceId): Decision {
  if (!isObject(value)) fail('decision is not an object');
  const d = value as Record<string, unknown>;
  const canonical = canonicalOrNothing(d);
  if (canonical === undefined) return fail('decision is not canonical JSON');
  if (Buffer.byteLength(canonical, 'utf8') > MAX_DECISION_BYTES) fail('decision exceeds 40 KB');
  if (d.kind !== 'assigned' && d.kind !== 'parked') fail('decision kind is unknown');
  const allowed = ALLOWED[d.kind as Decision['kind']];
  for (const k of Object.keys(d)) if (!allowed.has(k)) fail('decision has an unexpected field');
  if (d.sourceId !== expected.sourceId || d.observationId !== expected.observationId)
    fail('decision names a different observation than its key');
  if (d.instance !== expected.instance) fail('decision names a different occurrence than its key');
  if (d.decisionFormat !== DECISION_FORMAT) fail('decision format is unknown');
  if (!isRevision(d.schemaRevision)) fail('decision schemaRevision is malformed');
  if (typeof d.evidenceDigest !== 'string' || !HEX64.test(d.evidenceDigest))
    fail('decision evidenceDigest is missing or malformed');
  if (!Number.isSafeInteger(d.hotUntil)) fail('decision hotUntil is missing');
  if (!str(d.receivedAt, 30) || !str(d.observedAt, 40) || !str(d.decidedAt, 40))
    fail('decision times are malformed');
  if (!str(d.rule, 200) || !str(d.resolverVersion, 64)) fail('decision rule is malformed');
  if (!Array.isArray(d.reasons) || d.reasons.length > 20 || !d.reasons.every((r) => str(r, 200)))
    fail('decision reasons are malformed');
  if (d.kind === 'assigned') {
    if (typeof d.assetId !== 'string' || !isUlid(d.assetId))
      fail('decision assetId is not an asset id');
    if (typeof d.created !== 'boolean') fail('decision created flag is missing');
  } else {
    validateParked(d.parked);
  }
  return d as unknown as Decision;
}

const PARKED_REASONS = new Set([
  'ambiguous',
  'other-asset-type',
  'holder-overflow',
  'ambiguous-raw',
  'source-limit',
  'retired-asset-type',
]);

/** The complete parked summary: reason, candidates, per-rule counts, and the completeness proof. */
function validateParked(value: unknown): void {
  if (!isObject(value)) fail('parked decision has no summary');
  const p = value as Record<string, unknown>;
  const allowed = new Set([
    'reason',
    'candidates',
    'rules',
    'total',
    'candidatesHash',
    'truncated',
    'countAtLeast',
  ]);
  for (const k of Object.keys(p))
    if (!allowed.has(k)) fail('parked summary has an unexpected field');
  if (typeof p.reason !== 'string' || !PARKED_REASONS.has(p.reason))
    fail('parked reason is unknown');
  const c = p.candidates;
  if (
    !Array.isArray(c) ||
    c.length > MAX_LISTED_CANDIDATES ||
    !c.every((a) => typeof a === 'string' && isUlid(a))
  )
    fail('parked decision candidates are malformed');
  const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
  const flag = (v: unknown) => v === undefined || v === true;
  const rules = p.rules;
  if (
    !Array.isArray(rules) ||
    rules.length > 100 ||
    !rules.every(
      (r) =>
        isObject(r) &&
        str(r.rule, 64) &&
        count(r.count) &&
        flag(r.truncated) &&
        flag(r.ambiguousRaw) &&
        Object.keys(r).every((k) => ['rule', 'count', 'truncated', 'ambiguousRaw'].includes(k)),
    )
  )
    fail('parked decision rules are malformed');
  // Exactly one of the two forms: complete (total and hash) or truncated (countAtLeast).
  const completeForm = p.total !== undefined || p.candidatesHash !== undefined;
  const truncatedForm = p.truncated !== undefined || p.countAtLeast !== undefined;
  if (completeForm === truncatedForm)
    fail('parked decision must be either complete (total and hash) or truncated, not both');
  if (
    completeForm &&
    !(count(p.total) && typeof p.candidatesHash === 'string' && HEX64.test(p.candidatesHash))
  )
    fail('parked decision total or hash is malformed');
  if (truncatedForm && !(p.truncated === true && count(p.countAtLeast)))
    fail('parked decision truncation is malformed');
}

/** A fixed reason for each of ingestion's identifier checks, naming only the identifier type. */
const IDENTIFIER_FAULTS: Record<StoredIdentifierRule, (type: string) => string> = {
  type: () => 'stored identifier type is not in its schema revision',
  pattern: (t) => `identifier ${t} does not match the pattern of its type`,
  normalized: (t) => `identifier ${t} is not stored as its value normalized`,
  format: (t) => `identifier ${t} fails its type's checks`,
  namespace: (t) => `identifier ${t} has a namespace its type and observation do not give`,
};

/** What the stored-observation validator needs of the source's registration at its frozen version. */
export interface FrozenRegistration {
  enabled: boolean;
  allowedAssetTypes?: string[];
  allowedFields?: string[];
}

/**
 * Check a stored observation against its occurrence and its frozen schema revision: shape,
 * identity, size, and that its asset type and identifier types exist there with the strength
 * it records, each stored value under its field, and ingestion's identifier checks run again
 * (ADR-0018). The same checks apply whether the item came from the hot table or from S3.
 */
export function validateStoredObservation(
  item: { observation?: unknown; receivedAt?: unknown; instance?: unknown; hotUntil?: unknown },
  expected: OccurrenceId,
  schema: CompiledSchema,
  revision: string,
  registration?: FrozenRegistration,
): Occurrence {
  const o = item.observation;
  if (!isObject(o)) fail('stored observation has no observation map');
  const obs = o as Record<string, unknown>;
  const canonical = canonicalOrNothing(obs);
  if (canonical === undefined) return fail('stored observation is not canonical JSON');
  if (Buffer.byteLength(canonical, 'utf8') > MAX_OBSERVATION_BYTES)
    fail('stored observation exceeds 320 KB');
  if (item.instance !== expected.instance) fail('stored observation is a different occurrence');
  if (!Number.isSafeInteger(item.hotUntil)) fail('stored observation has no hotUntil');
  if (obs.sourceId !== expected.sourceId || obs.observationId !== expected.observationId)
    fail('stored observation names a different observation');
  if (typeof item.receivedAt !== 'string' || obs.receivedAt !== item.receivedAt)
    fail('stored observation receivedAt does not match its item');
  if (!TIMESTAMP.test(String(obs.receivedAt)) || !TIMESTAMP.test(String(obs.observedAt)))
    fail('stored observation timestamps are not canonical');
  if (obs.schemaRevision !== revision) fail('stored observation names another schema revision');
  if (obs.observationMode !== 'snapshot' && obs.observationMode !== 'patch')
    fail('stored observation mode is unknown');
  if (typeof obs.assetType !== 'string' || !schema.assetTypes.has(obs.assetType))
    fail('stored observation asset type is not in its schema revision');
  if (!Array.isArray(obs.scope) || !obs.scope.every((s) => typeof s === 'string'))
    fail('stored observation scope is malformed');
  if (!isObject(obs.attributes)) fail('stored observation attributes are malformed');
  const assetType = obs.assetType as string;
  // Each stored value under its frozen field definition, without re-normalizing it.
  for (const [name, value] of Object.entries(obs.attributes as Record<string, unknown>)) {
    const field = schema.fields.get(name);
    if (!field)
      fail('stored observation has an attribute that is not a field in its schema revision');
    if (!schema.fieldApplies(field!, assetType))
      fail(`attribute ${name} is not a field of ${assetType} in its schema revision`);
    // The field's own message can repeat the value and list the values it allows.
    if (value !== null && valueProblem(field!, value))
      fail(`attribute ${name} holds a value its field does not allow`);
  }
  for (const name of obs.scope as string[]) {
    const field = schema.fields.get(name);
    if (!field) fail('stored observation scope names a field that is not in its schema revision');
    if (!schema.fieldApplies(field!, assetType))
      fail(`scope names ${name}, which is not a field of ${assetType} in its schema revision`);
  }
  // Ingestion makes every reported attribute part of the scope, in either mode.
  const scopeSet = new Set(obs.scope as string[]);
  for (const name of Object.keys(obs.attributes as Record<string, unknown>))
    if (!scopeSet.has(name)) fail(`attribute ${name} is outside the observation's scope`);
  if (obs.artifacts !== undefined) {
    if (!Array.isArray(obs.artifacts) || obs.artifacts.length > 100)
      fail('stored observation artifacts are malformed');
    for (const a of obs.artifacts as unknown[])
      if (!artifactReferenceSchema.safeParse(a).success)
        fail('stored artifact reference is malformed');
  }
  // The source, at its frozen registry version, was allowed to report this (section 1).
  if (registration) {
    if (!registration.enabled) fail('the source was disabled at its frozen registry version');
    const types = registration.allowedAssetTypes ?? [];
    if (types.length && !types.includes(assetType)) fail(`the source may not report ${assetType}`);
    const fields = registration.allowedFields ?? [];
    if (fields.length) {
      for (const name of Object.keys(obs.attributes as Record<string, unknown>))
        if (!fields.includes(name)) fail(`the source may not report field ${name}`);
      // A snapshot retracts what is in its scope, so its scope needs the same permission.
      for (const name of obs.scope as string[])
        if (!fields.includes(name)) fail(`the source may not retract field ${name}`);
    }
  }
  const ids = obs.identifiers;
  if (!Array.isArray(ids) || ids.length > 24) fail('stored observation identifiers are malformed');
  const seen = new Set<string>();
  for (const i of ids as unknown[]) {
    if (!isObject(i)) fail('stored identifier is not an object');
    const id = i as Record<string, unknown>;
    const type = typeof id.type === 'string' ? schema.identifierTypes.get(id.type) : undefined;
    if (!type) fail('stored identifier type is not in its schema revision');
    if (id.strength !== type!.strength)
      fail(`identifier ${String(id.type)} has the wrong strength`);
    if (
      typeof id.value !== 'string' ||
      id.value === '' ||
      Buffer.byteLength(id.value, 'utf8') > LIMITS.maxIdentifierBytes ||
      typeof id.normalized !== 'string' ||
      id.normalized === '' ||
      Buffer.byteLength(id.normalized, 'utf8') > LIMITS.maxIdentifierBytes ||
      typeof id.namespace !== 'string' ||
      Buffer.byteLength(id.namespace, 'utf8') > MAX_NAMESPACE_BYTES
    )
      fail(`identifier ${String(id.type)} is malformed`);
    const key = identifierKey({
      type: String(id.type),
      namespace: id.namespace as string,
      value: id.value as string,
      normalized: id.normalized as string,
      strength: type!.strength,
    });
    if (Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES)
      fail(`identifier ${String(id.type)} key exceeds ${MAX_KEY_BYTES} bytes`);
    if (seen.has(String(id.type))) fail(`identifier type ${String(id.type)} appears twice`);
    seen.add(String(id.type));
  }
  // Ingestion's own identifier checks, again: pattern, normalized form and its shape, and the
  // exact namespace the type and this observation's values give. A source-scoped identifier can
  // never speak for another source, and nothing read from S3 is taken on trust.
  // The check's own message can quote the normalized value, so only the type, found in the
  // schema above, and which check failed are passed on.
  const fault = storedIdentifierFault(
    schema,
    expected.sourceId,
    obs.attributes as Record<string, unknown>,
    ids as NormalizedIdentifier[],
  );
  if (fault) fail(IDENTIFIER_FAULTS[fault.rule](fault.type));
  return {
    sourceId: expected.sourceId,
    observationId: expected.observationId,
    instance: expected.instance,
    receivedAt: item.receivedAt as string,
    hotUntil: item.hotUntil as number,
    observation: obs as unknown as NormalizedObservation,
  };
}
