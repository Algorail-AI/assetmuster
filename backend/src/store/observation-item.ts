/**
 * The observation item exactly as ingestion writes it, built in one place: the store writes this
 * (store/dynamo.ts), and ingestion measures this before writing (ingest/service.ts), so the size
 * check can never be of a different item than the one DynamoDB receives.
 */
import type { NormalizedObservation } from '@muster/shared';
import { observationKeys } from '../keys.js';
import type { ArchiveHousekeeping } from './types.js';

export function observationItem(
  observation: NormalizedObservation,
  housekeeping: ArchiveHousekeeping,
): Record<string, unknown> {
  const { sourceId, observationId, receivedAt } = observation;
  return {
    ...observationKeys.observation(sourceId, observationId),
    sourceId,
    observationId,
    observedAt: observation.observedAt,
    receivedAt,
    assetType: observation.assetType,
    // Housekeeping, not evidence. No `ttl`: only confirmed archival sets it (ADR-0011).
    instance: housekeeping.instance,
    archivePending: housekeeping.archivePending,
    hotUntil: housekeeping.hotUntil,
    observation,
  };
}

/**
 * The largest values the archiver's one update can set: `ttl`, in epoch seconds (it copies
 * `hotUntil` today), and `archivedAt`, an ISO time (the longest one a Date prints).
 */
export const LARGEST_ARCHIVE_MARK = {
  ttl: Number.MAX_SAFE_INTEGER,
  archivedAt: new Date(8.64e15).toISOString(),
} as const;

/**
 * The item as the archiver leaves it, `SET ttl, archivedAt REMOVE archivePending` (ADR-0011),
 * with the largest values that update could set: the item must still fit after it.
 */
export function archivedObservationItem(item: Record<string, unknown>): Record<string, unknown> {
  const archived: Record<string, unknown> = { ...item, ...LARGEST_ARCHIVE_MARK };
  delete archived.archivePending;
  return archived;
}
