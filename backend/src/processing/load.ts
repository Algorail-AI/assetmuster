/**
 * Load an occurrence's content from its hot observation item and validate it against its frozen
 * schema revision and its source's registration at the frozen registry version (ADR-0017
 * section 1). The repair rebuild also reads archive objects; it passes the item it read to
 * `validateLoaded`, so both paths share one validator.
 */
import type { OccurrenceId } from './keys.js';
import type { Occurrence } from './model.js';
import type { ProcessingStore, RawObservationItem } from './ports.js';
import { validateStoredObservation, ValidationFailure } from './validate.js';

/** What validation reads: the frozen schema revision and the frozen registration. */
export type FrozenReads = Pick<ProcessingStore, 'getSchemaRevision' | 'getRegistration'>;

export async function loadOccurrence(
  store: FrozenReads & Pick<ProcessingStore, 'getObservationItem'>,
  occ: OccurrenceId,
): Promise<Occurrence> {
  const item = await store.getObservationItem(occ);
  if (!item || item.instance !== occ.instance)
    throw new ValidationFailure(
      'the occurrence is not in the hot table (archive-only reads are not supported yet)',
    );
  return validateLoaded(store, occ, item);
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
  const revision = String(obs.schemaRevision);
  const schema = await store.getSchemaRevision(revision);
  if (!schema) throw new ValidationFailure(`schema revision ${revision} does not exist`);
  const version = String(obs.sourceRegistryVersion);
  const registration = await store.getRegistration(occ.sourceId, version);
  if (!registration || registration.registryVersion !== version)
    throw new ValidationFailure(`the source has no registration at version ${version}`);
  return validateStoredObservation(item, occ, schema.compiled, revision, registration);
}
