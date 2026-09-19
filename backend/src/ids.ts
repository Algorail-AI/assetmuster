import { decodeTime, monotonicFactory } from 'ulid';

/**
 * Identifier generation. Every Muster-owned ID is a ULID: 26 characters,
 * Crockford base32, sortable by creation time. See docs/design/data-model.md 4.1.
 */

// First character is limited to 0-7: anything higher overflows ULID's 128 bits.
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

// Monotonic within a process: ids created in the same millisecond still sort in creation order.
const ulid = monotonicFactory();

/** A new internal asset identifier. Never derived from anything a source reports. */
export function newAssetId(): string {
  return ulid();
}

/** A new identifier for a Muster-generated record (assignment, review item, export job, ...). */
export function newRecordId(): string {
  return ulid();
}

/**
 * A new record identifier guaranteed to sort after `floor` (a ULID committed elsewhere, possibly
 * by a process whose clock runs ahead of ours). The monotonic factory never goes backwards, so
 * seeding it one millisecond past the floor's time yields a strictly greater id.
 */
export function newRecordIdAfter(floor: string): string {
  if (!isUlid(floor)) return ulid(); // not one of ours: nothing to sort after
  return ulid(Math.max(Date.now(), decodeTime(floor) + 1));
}

/** True when `value` has the shape of a ULID this system would have generated. */
export function isUlid(value: string): boolean {
  return ULID_PATTERN.test(value);
}
