/** Shard labels for the sparse `byArchivePending` index (ADR-0011 decision 1). */
import { createHash } from 'node:crypto';

export const ARCHIVE_SHARD_COUNT = 16;

/** Every shard label, `P00` to `P15`. */
export const ARCHIVE_SHARDS: readonly string[] = Array.from(
  { length: ARCHIVE_SHARD_COUNT },
  (_, i) => `P${String(i).padStart(2, '0')}`,
);

/**
 * The shard an observation's pending entry lives in. A hash of the observation id spreads one
 * source's burst across all shards, so no single index partition takes the whole write load.
 */
export function archiveShard(observationId: string): string {
  const n = createHash('sha256').update(observationId).digest().readUInt16BE(0);
  return ARCHIVE_SHARDS[n % ARCHIVE_SHARD_COUNT]!;
}
