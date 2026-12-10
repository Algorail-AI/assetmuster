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
 * An entry is filed under the pointer's version, and only once the stored item has been found to
 * be that version and its document compiled; a failed read is never cached.
 *
 * No active schema (an absent pointer) and an active schema that cannot be used just now are
 * different answers: the first is `undefined`, the second SchemaUnavailable, which every route
 * answers with 503. A pointer that is not a positive whole number, a revision that is missing,
 * unreadable or not the version the pointer names, and a document that does not compile are all
 * the second.
 */
import { compileSchema } from '@muster/shared';
import { controlKeys } from '../keys.js';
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

/** The message a 503 for an unavailable schema carries: fixed text. */
export const SCHEMA_UNAVAILABLE_MESSAGE = 'the active schema could not be read; retry shortly';

/**
 * True for a schema version as the pointer and the revision items store it: a positive whole
 * number, as a number. Nothing is converted, so text or a list holding a number is refused.
 */
export const isSchemaVersion = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** The highest revision stored evidence can name. */
export const MAX_REVISION = 999_999_999;
const REVISION_TEXT = /^[1-9][0-9]{0,8}$/;

/**
 * True for a schema revision as stored evidence names it: an observation's `schemaRevision`, a
 * decision's, and a merged value's `frozenSchemaRevision` or a default's `schemaRevision` in
 * provenance. That is text holding a whole number from 1 to MAX_REVISION, with no sign, space,
 * leading zero, point or exponent. Processing refuses stored evidence whose revision is not one
 * (processing/validate.ts), and the read paths treat it as no revision at all (read/service.ts):
 * both use this one check, so they agree.
 */
export const isRevision = (value: unknown): value is string =>
  typeof value === 'string' && REVISION_TEXT.test(value);

/** The revision `value` names, when isRevision; anything else is undefined, never converted. */
export const revisionNumber = (value: unknown): number | undefined =>
  isRevision(value) ? Number(value) : undefined;

export class SchemaRevisionCache {
  private readonly entries = new Map<number, ActiveSchema>();

  get size(): number {
    return this.entries.size;
  }

  get(version: number): ActiveSchema | undefined {
    return this.entries.get(version);
  }

  /**
   * File `entry` under `version`, the pointer's. An entry that is not that version, or a version
   * that is not a positive whole number, is not kept. Every key is then a whole number, and each
   * pass of the trim removes one key that exists, so it always ends.
   */
  set(version: number, entry: ActiveSchema): void {
    if (!isSchemaVersion(version) || entry.version !== version) return;
    this.entries.set(version, entry);
    while (this.entries.size > SCHEMA_CACHE_VERSIONS) {
      let oldest: number | undefined;
      for (const k of this.entries.keys()) if (oldest === undefined || k < oldest) oldest = k;
      this.entries.delete(oldest!);
    }
  }
}

/**
 * The active schema: the pointer, then the revision it names, from `cache` when it is there.
 * `read` fetches one control item strongly. A read error is wrapped in SchemaUnavailable, unless
 * `passThrough` says the caller handles it itself (a request's own deadline, for example).
 */
export async function activeRevision(
  cache: SchemaRevisionCache,
  read: (key: { pk: string; sk: string }) => Promise<Record<string, unknown> | undefined>,
  passThrough: (err: unknown) => boolean = () => false,
): Promise<ActiveSchema | undefined> {
  const fetch = async (key: { pk: string; sk: string }) => {
    try {
      return await read(key);
    } catch (err) {
      if (passThrough(err)) throw err;
      throw new SchemaUnavailable({ cause: err });
    }
  };
  const pointer = await fetch(controlKeys.schemaActive());
  // No pointer: no schema has ever been activated.
  if (!pointer) return undefined;
  const version = pointer.version;
  if (!isSchemaVersion(version)) throw new SchemaUnavailable();
  const cached = cache.get(version);
  if (cached) return cached;
  const item = await fetch(controlKeys.schemaVersion(version));
  // Missing, or not the revision the pointer names: nothing is cached, and the next request
  // reads both again.
  if (!item || item.version !== version) throw new SchemaUnavailable();
  let compiled;
  try {
    compiled = compileSchema(item.document);
  } catch {
    // The compiler's message quotes the stored document, so it is not kept as the cause.
    throw new SchemaUnavailable();
  }
  const entry: ActiveSchema = {
    version,
    activatedAt: typeof item.activatedAt === 'string' ? item.activatedAt : '',
    document: item.document,
    compiled,
  };
  cache.set(version, entry);
  return entry;
}
