/**
 * An occurrence's content for the rebuild: the hot observation item while it holds this
 * occurrence, otherwise the occurrence's version-2 archive object (ADR-0017 section 1). Both go
 * through the pipeline's one stored-observation validator, and the caller compares the result's
 * digest with the decision's `evidenceDigest`, so an archive object that differs from what the
 * worker decided on is refused.
 */
import { canonicalJson } from '@muster/shared';
import { evidenceKeys } from '../keys.js';
import { ARCHIVE_FORMAT } from '../occurrence.js';
import type { OccurrenceId } from '../processing/keys.js';
import { validateLoaded } from '../processing/load.js';
import type { Occurrence } from '../processing/model.js';
import { ValidationFailure } from '../processing/validate.js';
import type { RebuildStore } from './ports.js';

export async function loadEvidence(
  store: Pick<
    RebuildStore,
    'getObservationItem' | 'readObject' | 'getSchemaRevision' | 'getRegistration'
  >,
  occ: OccurrenceId,
  receivedAt: string,
): Promise<Occurrence> {
  const hot = await store.getObservationItem(occ);
  if (hot && hot.instance === occ.instance) return validateLoaded(store, occ, hot);

  // The hot item expired, or a later occurrence of the same observation id replaced it.
  const key = evidenceKeys.occurrence(occ.sourceId, receivedAt, occ.observationId, occ.instance);
  const r = await store.readObject(key);
  if (r.kind === 'missing')
    throw new ValidationFailure('the occurrence is in neither the hot table nor the archive');
  if (r.kind === 'invalid') throw new ValidationFailure(`archive object ${key} is not UTF-8`);
  if (r.kind !== 'found') throw new ValidationFailure(`archive object ${key} is ${r.kind}`);
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(r.body);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new Error('not an object');
    if (canonicalJson(parsed) !== r.body) throw new Error('not canonical JSON');
    body = parsed as Record<string, unknown>;
  } catch (err) {
    throw new ValidationFailure(`archive object ${key} is malformed: ${(err as Error).message}`);
  }
  if (body.format !== ARCHIVE_FORMAT)
    throw new ValidationFailure(`archive object ${key} is not format ${ARCHIVE_FORMAT}`);
  return validateLoaded(store, occ, {
    observation: body.observation,
    receivedAt: body.receivedAt,
    instance: body.instance,
    hotUntil: body.hotUntil,
  });
}
