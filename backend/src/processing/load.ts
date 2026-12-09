/**
 * Load an occurrence's content and validate it against its frozen schema revision and its
 * source's registration at the frozen registry version (ADR-0017 section 1). The content comes
 * from the hot observation item while it holds this occurrence; otherwise, when the item expired
 * or a later occurrence of the same observation id replaced it, from the occurrence's version-2
 * archive object (ADR-0018 section 6). Both go through the one stored-observation validator, with
 * ingestion's identifier checks, so the worker and the rebuild accept exactly the same evidence.
 */
import { createHash } from 'node:crypto';
import { isUlid } from '../ids.js';
import { evidenceKeys } from '../keys.js';
import { ARCHIVE_FORMAT, occurrenceArchiveBody } from '../occurrence.js';
import { decisionObjectKey, type OccurrenceId } from './keys.js';
import type { Decision, Occurrence } from './model.js';
import type { ProcessingStore, RawObservationItem } from './ports.js';
import {
  isRevision,
  parseCanonical,
  validateDecision,
  validateStoredObservation,
  ValidationFailure,
} from './validate.js';

/** The shared normalizer's fixed-width UTC timestamp, which every receivedAt is. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/;

/** SHA-256 of the canonical occurrence object: what the decision was decided from (section 1). */
export function evidenceDigestOf(o: Occurrence): string {
  return createHash('sha256').update(occurrenceArchiveBody(o)).digest('hex');
}

/** What validation reads: the frozen schema revision and the frozen registration. */
export type FrozenReads = Pick<ProcessingStore, 'getSchemaRevision' | 'getRegistration'>;

/** What loading reads: the hot item, the archive object, and the frozen rules. */
export type OccurrenceReads = FrozenReads &
  Pick<ProcessingStore, 'getObservationItem' | 'readObject'>;

/**
 * The occurrence, validated. `receivedAt` locates the archive object (it is part of its key);
 * without it only the hot item can be read.
 */
export async function loadOccurrence(
  store: OccurrenceReads,
  occ: OccurrenceId,
  receivedAt: string | undefined,
): Promise<Occurrence> {
  const hot = await store.getObservationItem(occ);
  if (hot && hot.instance === occ.instance) return validateLoaded(store, occ, hot);
  if (receivedAt === undefined)
    throw new ValidationFailure('the occurrence is not hot and its receivedAt is unknown');
  // Checked before it becomes part of a key.
  if (!TIMESTAMP.test(receivedAt))
    throw new ValidationFailure('the occurrence receivedAt is not a canonical timestamp');

  const key = evidenceKeys.occurrence(occ.sourceId, receivedAt, occ.observationId, occ.instance);
  const body = await readArchiveBody(store, key);
  // The key's date comes from receivedAt; the object must say the same receivedAt.
  if (body.receivedAt !== receivedAt)
    throw new ValidationFailure('the archive object names another receivedAt');
  return validateLoaded(store, occ, {
    observation: body.observation,
    receivedAt: body.receivedAt,
    instance: body.instance,
    hotUntil: body.hotUntil,
  });
}

/**
 * An archive object's body: bounded, UTF-8, canonical JSON, format 2. Failures never name the
 * key, which holds the source and observation ids: the caller knows which object it read, and a
 * rebuild names it by reference.
 */
async function readArchiveBody(
  store: Pick<ProcessingStore, 'readObject'>,
  key: string,
): Promise<Record<string, unknown>> {
  const r = await store.readObject(key);
  if (r.kind === 'missing')
    throw new ValidationFailure('the occurrence is in neither the hot table nor the archive');
  if (r.kind === 'invalid') throw new ValidationFailure('the archive object is not UTF-8');
  if (r.kind !== 'found') throw new ValidationFailure(`the archive object is ${r.kind}`);
  // Fixed reasons only: a parser's message quotes the stored text.
  const parsed = parseCanonical(r.body, 'the archive object');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new ValidationFailure('the archive object is not an object');
  const body = parsed as Record<string, unknown>;
  if (body.format !== ARCHIVE_FORMAT)
    throw new ValidationFailure(`the archive object is not format ${ARCHIVE_FORMAT}`);
  return body;
}

/**
 * The occurrence archived at `key`, read with no decision to name it (ADR-0018 section 5, the
 * evidence pass): the occurrence is taken from the object itself, and the object must sit at
 * exactly the key that occurrence derives, or it is evidence at the wrong key. Then the same
 * validation as every other stored observation, with ingestion's identifier checks.
 */
export async function readArchivedOccurrence(
  store: FrozenReads & Pick<ProcessingStore, 'readObject'>,
  key: string,
): Promise<{ occ: OccurrenceId; occurrence: Occurrence }> {
  const body = await readArchiveBody(store, key);
  const obs = body.observation as { sourceId?: unknown; observationId?: unknown } | null;
  const { instance, receivedAt } = body;
  if (
    typeof obs !== 'object' ||
    obs === null ||
    typeof obs.sourceId !== 'string' ||
    typeof obs.observationId !== 'string' ||
    typeof instance !== 'string' ||
    typeof receivedAt !== 'string'
  )
    throw new ValidationFailure('the archive object does not name its occurrence');
  if (!TIMESTAMP.test(receivedAt))
    throw new ValidationFailure('the archive object has a receivedAt that is not canonical');
  const occ = { sourceId: obs.sourceId, observationId: obs.observationId, instance };
  if (evidenceKeys.occurrence(occ.sourceId, receivedAt, occ.observationId, instance) !== key)
    throw new ValidationFailure('the archive object holds an occurrence of another key');
  const occurrence = await validateLoaded(store, occ, {
    observation: body.observation,
    receivedAt,
    instance,
    hotUntil: body.hotUntil,
  });
  return { occ, occurrence };
}

/** Validate an occurrence item, from the hot table or an archive object, against its frozen rules. */
export async function validateLoaded(
  store: FrozenReads,
  occ: OccurrenceId,
  item: RawObservationItem,
): Promise<Occurrence> {
  const obs = (item.observation ?? {}) as {
    schemaRevision?: unknown;
    sourceRegistryVersion?: unknown;
  };
  // Both are read from the stored item, so each is named in a failure only once it has the form
  // it should: anything else could be any text at all.
  const revision = obs.schemaRevision;
  if (!isRevision(revision))
    throw new ValidationFailure('stored observation has an invalid schema revision');
  const schema = await store.getSchemaRevision(revision);
  if (!schema) throw new ValidationFailure(`schema revision ${revision} does not exist`);
  // Registry versions are ULIDs. Checked as stored, with no conversion, before it is read: a
  // one-element array or a number would otherwise turn into a valid-looking version.
  const version = obs.sourceRegistryVersion;
  if (typeof version !== 'string' || !isUlid(version))
    throw new ValidationFailure('stored observation has an invalid source registry version');
  const registration = await store.getRegistration(occ.sourceId, version);
  if (!registration || registration.registryVersion !== version)
    throw new ValidationFailure(`the source has no registration at version ${version}`);
  return validateStoredObservation(item, occ, schema.compiled, revision, registration);
}

/**
 * The occurrence's recorded decision: the hot decision item while it exists, otherwise its S3
 * copy (ADR-0017 section 10), validated. A fold uses it to check that what it folds is what was
 * decided (ADR-0018 section 6).
 */
export async function recordedDecision(
  store: Pick<ProcessingStore, 'snapshot' | 'readDecisionObject'>,
  occ: OccurrenceId,
): Promise<Decision> {
  const snap = await store.snapshot(occ);
  if (snap.decision !== undefined) return validateDecision(snap.decision, occ);
  const r = await store.readDecisionObject(decisionObjectKey(occ));
  if (r.kind !== 'found') throw new ValidationFailure(`the occurrence's decision is ${r.kind}`);
  return validateDecision(parseCanonical(r.body, "the occurrence's decision archive"), occ);
}
