/**
 * Schema revisions, cached per function instance by version. The active pointer is read strongly
 * on every request; only the revision it names comes from here.
 *
 * Trust assumption (ADR-0017): a revision, once activated, is never changed or deleted in place.
 * Activation only appends. A restore copies the control table into a new generation with the
 * same revisions, so a cached revision stays correct.
 *
 * An entry holds the revision's stored document as written and its compiled form, never anything
 * that depends on a caller: GET /v1/schema filters the stored document for each caller afresh.
 * An entry is added only after its document compiled; a failed read is never cached.
 */
import type { ActiveSchema } from './types.js';

/** At most this many versions are kept: the most recent, by version number. */
export const SCHEMA_CACHE_VERSIONS = 8;

/** The active schema could not be read or compiled just now: the request answers 503. */
export class SchemaUnavailable extends Error {
  constructor(options?: { cause?: unknown }) {
    super('the active schema could not be read', options);
    this.name = 'SchemaUnavailable';
  }
}

export class SchemaRevisionCache {
  private readonly entries = new Map<number, ActiveSchema>();

  get(version: number): ActiveSchema | undefined {
    return this.entries.get(version);
  }

  set(entry: ActiveSchema): void {
    this.entries.set(entry.version, entry);
    while (this.entries.size > SCHEMA_CACHE_VERSIONS)
      this.entries.delete(Math.min(...this.entries.keys()));
  }
}
