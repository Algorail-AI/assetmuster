/**
 * confirmArchive: the one routine that lets an observation expire (ADR-0011 decision 2).
 *
 * 1. Strongly consistent read of the item.
 * 2. Make sure the S3 archive holds exactly this occurrence's version-2 object (ADR-0017
 *    section 1), byte for byte: read it first (ingestion has almost always written it already);
 *    write it once with If-None-Match only when it is missing or the read is refused; never
 *    overwrite a copy that differs.
 * 3. One conditional update, `SET ttl, archivedAt REMOVE archivePending`, for this exact
 *    instance, once, with `ttl` = the `hotUntil` frozen at ingestion. A failed condition is
 *    re-read and classified.
 *
 * Idempotent: running it again on a confirmed item writes nothing. Safe under concurrency: two
 * workers race only on the conditional update, and a stale worker cannot touch a replacement
 * item because the instance differs.
 */
import { evidenceKeys } from '../keys.js';
import { occurrenceArchiveBody } from '../occurrence.js';
import type { Logger } from '../logging.js';
import type { ArchiveEvidence, ArchiveObservationStore, ItemKey } from '../store/types.js';

export type ConfirmOutcome =
  /** This call confirmed the item: it now has `ttl` and `archivedAt`. */
  | 'confirmed'
  /** Someone confirmed it first. */
  | 'alreadyConfirmed'
  /** The item no longer exists (expired after confirmation, or never existed). */
  | 'missing'
  /** The key now holds a different occurrence (another `instance`); not ours to touch. */
  | 'replaced'
  /**
   * Written before ADR-0017 (no `instance` or `hotUntil`). Fresh deployments only: it never
   * expires, and it counts toward the content-mismatch alarm, since both need a human.
   */
  | 'legacy'
  /** The archive differs from the item. Left unconfirmed, so it never expires; alarmed. */
  | 'mismatch'
  /** The archive could not be confirmed this time (refused, or a write conflict that persisted). */
  | 'failed';

export interface ConfirmDeps {
  observations: ArchiveObservationStore;
  evidence: ArchiveEvidence;
  now: () => Date;
  log: Logger;
  /** Backoff between retries of an S3 409; injectable so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

const CONFLICT_RETRIES = 3;

export async function confirmArchive(deps: ConfirmDeps, key: ItemKey): Promise<ConfirmOutcome> {
  const item = await deps.observations.getForArchive(key);
  if (!item) return 'missing';
  if (item.archivedAt) return 'alreadyConfirmed';
  if (!item.instance || item.hotUntil === undefined) return 'legacy';

  const obs = item.observation;
  const objectKey = evidenceKeys.occurrence(
    obs.sourceId,
    item.receivedAt,
    obs.observationId,
    item.instance,
  );
  const log = deps.log.child({ pk: key.pk, sk: key.sk, instance: item.instance, objectKey });

  const body = occurrenceArchiveBody({
    observation: obs,
    instance: item.instance,
    receivedAt: item.receivedAt,
    hotUntil: item.hotUntil,
  });
  const archive = await ensureArchive(deps, objectKey, body, log);
  if (archive !== 'match') return archive;

  // Expiry is the hot window frozen at ingestion, so neither a late confirmation nor a later
  // retention change moves it.
  const marked = await deps.observations.markArchived(
    key,
    item.instance,
    item.hotUntil,
    deps.now().toISOString(),
  );
  if (marked === 'marked') return 'confirmed';

  const after = await deps.observations.getForArchive(key);
  if (!after) return 'missing';
  if (after.instance !== item.instance) return 'replaced';
  if (after.archivedAt) return 'alreadyConfirmed';
  // Same instance, still unconfirmed, yet the condition failed: nothing should cause this.
  throw new Error(`archive confirmation of ${key.pk}/${key.sk} failed its condition unexpectedly`);
}

type ArchiveCheck = 'match' | 'mismatch' | 'failed';

async function ensureArchive(
  deps: ConfirmDeps,
  objectKey: string,
  body: string,
  log: Logger,
): Promise<ArchiveCheck> {
  const read = await deps.evidence.readObservation(objectKey);
  if (read.kind === 'found') return compare(read.malformed ? undefined : read.body, body, log);
  // Missing, or refused. A refusal is not proof of absence, but the write-once PUT is safe
  // either way: it cannot overwrite, and a 412 sends us back to read and compare.
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    const write = await deps.evidence.writeObservationOnce(objectKey, body);
    if (write === 'written') return 'match';
    if (write === 'forbidden') {
      log.error('archive write refused; observation stays unconfirmed', {
        readResult: read.kind,
      });
      return 'failed';
    }
    if (write === 'exists') {
      const again = await deps.evidence.readObservation(objectKey);
      if (again.kind === 'found')
        return compare(again.malformed ? undefined : again.body, body, log);
      log.error('archive exists but cannot be read back; observation stays unconfirmed', {
        readResult: again.kind,
      });
      return 'failed';
    }
    // 409: another write to the same key is in flight. Back off and try again.
    if (attempt >= CONFLICT_RETRIES) {
      log.error('archive write kept conflicting; observation stays unconfirmed');
      return 'failed';
    }
    await sleep(100 * 2 ** attempt);
  }
}

/** Byte comparison of canonical encodings (ADR-0017 section 0): equal content is equal bytes. */
function compare(stored: string | undefined, expected: string, log: Logger): ArchiveCheck {
  if (stored === expected) return 'match';
  // Never log either copy: attribute values may be sensitive. The keys identify the pair.
  log.error('archive content differs from the stored observation; it will not expire', {
    finding: 'archive-mismatch',
  });
  return 'mismatch';
}
