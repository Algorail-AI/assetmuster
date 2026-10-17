/**
 * Occurrences and their version-2 archive objects (ADR-0017 section 1).
 *
 * Ingestion writes the archive object; the archiver compares it, byte for byte, with what it
 * builds from the hot item. Both build it here, through the one canonical encoder, so equal
 * content is always equal bytes.
 */
import { canonicalJson } from '@muster/shared';
import type { Occurrence } from './store/types.js';

export const ARCHIVE_FORMAT = 2;

/** `receivedAt` plus the hot window, in epoch seconds, frozen at ingestion. */
export function hotUntilOf(receivedAt: string, observationHotDays: number): number {
  const seconds = Math.floor(Date.parse(receivedAt) / 1000);
  if (!Number.isFinite(seconds)) throw new Error(`receivedAt '${receivedAt}' is not a time`);
  return seconds + observationHotDays * 86_400;
}

/** The archive object's body: `{format: 2, instance, receivedAt, hotUntil, observation}`, canonical. */
export function occurrenceArchiveBody(o: Occurrence): string {
  return canonicalJson({
    format: ARCHIVE_FORMAT,
    instance: o.instance,
    receivedAt: o.receivedAt,
    hotUntil: o.hotUntil,
    observation: o.observation,
  });
}
