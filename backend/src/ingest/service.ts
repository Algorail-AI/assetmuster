/**
 * Ingestion: turn an authenticated request into durable observations.
 *
 * Order of operations per request (data-model.md 3.4): raw bytes to S3 first, then
 * for each valid observation the DynamoDB item and its processing to-do in one transaction
 * (conditional, so a resubmit is a duplicate, never an overwrite; ADR-0017 section 2), then
 * the occurrence's version-2 S3 archive object written from the same values; on a duplicate
 * the archive is re-attempted from the stored item, which repairs an interrupted earlier
 * request. Each observation is checked on its own (the shared validator, then the stored size
 * of its item), and a refusal is that observation's result: the rest of the batch goes on.
 * Processing is driven by the observations table's change stream, so there
 * is no separate publish step that could fail after the item exists. Nothing is ever
 * updated or deleted here (INV-D1). No expiry is stamped either: the item carries an
 * `instance` and an `archivePending` shard, and the archiver sets `ttl` only after it
 * has confirmed the S3 copy (ADR-0011).
 */
import {
  OBSERVATION_ID_PATTERN,
  SOURCE_ID_PATTERN,
  validateObservation,
  type NormalizedObservation,
  type ObservationProblem,
} from '@muster/shared';
import { archiveShard } from '../archive/shard.js';
import { newRecordId } from '../ids.js';
import { hotUntilOf } from '../occurrence.js';
import type { Logger } from '../logging.js';
import { admissionItemBytes, MAX_ITEM_BYTES } from '../store/item-size.js';
import { archivedObservationItem, observationItem } from '../store/observation-item.js';
import type {
  ArchiveHousekeeping,
  CollectorRecord,
  ControlStore,
  EvidenceStore,
  ObservationStore,
  SourceRecord,
  StoredObservation,
} from '../store/types.js';

export interface IngestDeps {
  control: ControlStore;
  observations: ObservationStore;
  evidence: EvidenceStore;
  log: Logger;
  maxBatchSize: number;
  /** Days an observation stays in DynamoDB; frozen into each one as `hotUntil` (ADR-0017 section 1). */
  observationHotDays: number;
  now: () => Date;
  /** Fresh `instance` per created item; injectable for tests. */
  newInstance?: () => string;
}

export type ItemStatus = 'accepted' | 'duplicate' | 'rejected';

export interface ItemResult {
  index: number;
  observationId?: string;
  status: ItemStatus;
  problems?: ObservationProblem[];
}

export interface IngestResult {
  statusCode: number;
  body: {
    requestId: string;
    clientRequestId?: string;
    receivedAt: string;
    sourceId?: string;
    accepted: number;
    duplicate: number;
    rejected: number;
    results: ItemResult[];
    error?: string;
    problems?: ObservationProblem[];
  };
}

export interface IngestRequest {
  /** Platform-generated; keys the raw evidence object and the receipt. */
  requestId: string;
  /** The caller's own correlation id, echoed and logged only. */
  clientRequestId?: string;
  collector: CollectorRecord;
  /** Parsed JSON body: one envelope, or an array of envelopes for a batch. */
  body: unknown;
  rawBody: Buffer;
  batch: boolean;
  /**
   * When the API's gateway received the request, in milliseconds since 1970 (the HTTP API
   * event's `requestContext.timeEpoch`, set by API Gateway). The 5-minute allowance for
   * `observedAt` runs from it, so time spent before this function reads its clock (looking up
   * the collector, parsing the body) does not lengthen the allowance. Missing in tests and local
   * calls, where the function's clock is used.
   */
  gatewayReceivedAtMs?: number;
}

/**
 * Where the 5-minute allowance for `observedAt` starts: the earlier of the gateway's receipt time
 * and the function's clock. The clock alone when the gateway's time is missing, or is not a
 * number of milliseconds that names a time in years 1 to 9999.
 */
export function observedAtWindowStart(now: Date, gatewayReceivedAtMs: unknown): Date {
  if (typeof gatewayReceivedAtMs !== 'number' || !Number.isFinite(gatewayReceivedAtMs)) return now;
  const gateway = new Date(gatewayReceivedAtMs);
  if (Number.isNaN(gateway.getTime()) || !/^\d{4}-/.test(gateway.toISOString())) return now;
  const year = gateway.getUTCFullYear();
  if (year < 1 || year > 9999) return now;
  return gateway.getTime() < now.getTime() ? gateway : now;
}

function fail(
  requestId: string,
  receivedAt: string,
  statusCode: number,
  error: string,
  problems: ObservationProblem[] = [],
): IngestResult {
  return {
    statusCode,
    body: {
      requestId,
      receivedAt,
      accepted: 0,
      duplicate: 0,
      rejected: 0,
      results: [],
      error,
      problems,
    },
  };
}

export async function ingest(deps: IngestDeps, req: IngestRequest): Promise<IngestResult> {
  const now = deps.now();
  // Stored with every observation, and in the receipt: the function's own clock, as always.
  const receivedAt = now.toISOString();
  // Checked against, never stored.
  const windowStart = observedAtWindowStart(now, req.gatewayReceivedAtMs).toISOString();
  const log = deps.log.child({
    requestId: req.requestId,
    clientRequestId: req.clientRequestId,
    collectorId: req.collector.collectorId,
  });

  // A refusal before anything is stored, logged by its status so every request has a line.
  const refuse = (statusCode: number, error: string, problems?: ObservationProblem[]) => {
    log.info('request refused', { status: statusCode });
    return fail(req.requestId, receivedAt, statusCode, error, problems);
  };

  if (!req.collector.enabled) return refuse(403, 'collector is disabled');

  const items: unknown[] = req.batch ? (Array.isArray(req.body) ? req.body : []) : [req.body];
  if (req.batch && !Array.isArray(req.body))
    return refuse(400, 'a batch body must be a JSON array of observations');
  if (items.length === 0) return refuse(400, 'no observations in request');
  if (items.length > deps.maxBatchSize)
    return refuse(413, `batch has ${items.length} observations; the limit is ${deps.maxBatchSize}`);

  // Every observation in one request must name one source, and the collector must be allowed to submit for it.
  const sourceIds = new Set(
    items.map((i) =>
      typeof i === 'object' && i !== null ? (i as { sourceId?: unknown }).sourceId : undefined,
    ),
  );
  if (sourceIds.size !== 1 || typeof [...sourceIds][0] !== 'string')
    return refuse(400, 'every observation in a request must carry the same sourceId', [
      { path: 'sourceId', message: `found ${sourceIds.size} distinct values` },
    ]);
  const sourceId = [...sourceIds][0] as string;
  if (!req.collector.sourceIds.includes(sourceId)) {
    // The collector's scope has decided the 403 already. The id is the caller's text until it is
    // known to be a registered source's: a well-formed string can still be something
    // confidential sent in the wrong field, so only a registered source's id is logged, and the
    // reply never repeats it. The lookup only names the source in the log, so a failed one
    // changes nothing but that.
    const known = await isRegisteredSource(deps.control, sourceId);
    log.warn('collector not allowed for source', {
      reason: 'source-not-allowed',
      sourceKnown: known,
      ...(known ? { sourceId } : {}),
    });
    return fail(req.requestId, receivedAt, 403, 'this collector may not submit for that source');
  }
  // The collector's own registration names this source, so its id is not the caller's text.
  const source = await deps.control.getSource(sourceId);
  if (!source) return refuse(404, `source '${sourceId}' is not registered`);
  if (!source.enabled) return refuse(403, `source '${sourceId}' is disabled`);
  const schema = await deps.control.getActiveSchema();
  if (!schema) return refuse(503, 'no active inventory schema; an administrator must activate one');

  // Raw evidence first: the exact bytes, before any interpretation.
  await deps.evidence.putRaw(sourceId, receivedAt, req.requestId, req.rawBody);

  const registration = sourceRegistrationOf(source);
  const results: ItemResult[] = [];
  let accepted = 0;
  let duplicate = 0;
  let rejected = 0;
  const seenInRequest = new Set<string>();

  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const v = validateObservation(schema.compiled, registration, item, {
      receivedAt,
      observedAtWindowStart: windowStart,
      schemaRevision: String(schema.version),
    });
    const observationId =
      typeof item === 'object' && item !== null
        ? (item as { observationId?: unknown }).observationId
        : undefined;
    // Only a well-formed id can name a committed observation, so only those reach storage.
    const idLabel =
      typeof observationId === 'string' && OBSERVATION_ID_PATTERN.test(observationId)
        ? observationId
        : undefined;
    let problems: ObservationProblem[] | undefined = v.ok ? undefined : v.problems;
    let admitted: { obs: NormalizedObservation; housekeeping: ArchiveHousekeeping } | undefined;
    if (!problems && v.observation) {
      const obs = v.observation;
      if (obs.collectorId && obs.collectorId !== req.collector.collectorId) {
        rejected++;
        results.push({
          index,
          observationId: obs.observationId,
          status: 'rejected',
          problems: [
            {
              path: 'collectorId',
              message: 'observation names another collector than the one that submitted it',
            },
          ],
        });
        continue;
      }
      obs.collectorId = req.collector.collectorId;
      // No expiry here: the archiver sets it once the S3 copy is confirmed (ADR-0011). The hot
      // window is frozen now, so a later retention change applies only to later observations.
      const housekeeping: ArchiveHousekeeping = {
        instance: (deps.newInstance ?? newRecordId)(),
        archivePending: archiveShard(obs.observationId),
        hotUntil: hotUntilOf(receivedAt, deps.observationHotDays),
      };
      // One of the per-observation checks, so it comes before the request's seen set: a refused
      // item leaves its id free for a valid one later in the batch.
      const size = storedSizeProblem(obs, housekeeping);
      if (size) problems = [size];
      else admitted = { obs, housekeeping };
    }
    if (!admitted) {
      // A resubmission of an observation that was already committed under earlier rules must
      // still be able to repair its archive, so check the identity before rejecting. The archive
      // is written from this one read: a second could find the item expired, or another.
      const committed = idLabel
        ? await deps.observations.getObservation(sourceId, idLabel)
        : undefined;
      if (idLabel && committed) {
        await archiveCommitted(deps, sourceId, idLabel, committed);
        duplicate++;
        results.push({ index, observationId: idLabel, status: 'duplicate' });
        continue;
      }
      rejected++;
      results.push({
        index,
        ...(idLabel ? { observationId: idLabel } : {}),
        status: 'rejected',
        problems: problems ?? v.problems,
      });
      continue;
    }
    const { obs, housekeeping } = admitted;
    if (seenInRequest.has(obs.observationId)) {
      duplicate++;
      results.push({
        index,
        observationId: obs.observationId,
        status: 'duplicate',
        problems: [{ path: 'observationId', message: 'repeated within this request' }],
      });
      continue;
    }
    seenInRequest.add(obs.observationId);
    // The stored, fixed-width `receivedAt`, exactly as the item holds it: the archiver rebuilds
    // the archive object from the item and compares bytes.
    const occurrence = {
      observation: obs,
      instance: housekeeping.instance,
      receivedAt: obs.receivedAt,
      hotUntil: housekeeping.hotUntil,
    };
    const put = await deps.observations.putObservation(obs, housekeeping);
    if (put === 'duplicate') {
      // Repair path: archive whatever was committed earlier (write-once, so a no-op when present).
      await repairArchive(deps, sourceId, obs.observationId);
      duplicate++;
      results.push({ index, observationId: obs.observationId, status: 'duplicate' });
      continue;
    }
    await deps.evidence.putOccurrence(occurrence);
    accepted++;
    results.push({ index, observationId: obs.observationId, status: 'accepted' });
  }

  await deps.observations.putBatchReceipt({
    sourceId,
    requestId: req.requestId,
    receivedAt,
    collectorId: req.collector.collectorId,
    accepted,
    duplicate,
    rejected,
  });
  await deps.control.touchSource(sourceId, receivedAt, accepted + duplicate > 0);
  log.info('ingested', {
    sourceId,
    count: items.length,
    accepted,
    duplicate,
    rejected,
    schemaVersion: schema.version,
  });

  // Single: the item's own outcome decides the status. Batch: 200 with per-item results
  // (partial success is normal), or 400 when nothing at all was usable.
  let statusCode: number;
  if (!req.batch) statusCode = results[0]?.status === 'rejected' ? 400 : 202;
  else statusCode = accepted + duplicate === 0 ? 400 : 200;
  return {
    statusCode,
    body: {
      requestId: req.requestId,
      receivedAt,
      sourceId,
      accepted,
      duplicate,
      rejected,
      results,
    },
  };
}

/**
 * The refusal of an observation too large to store. Its size is not given: the count depends on
 * how values were normalized, which the message would otherwise describe.
 */
export const TOO_LARGE_TO_STORE: ObservationProblem = {
  path: '(envelope)',
  message:
    'observation is too large to store as one item (400 KB as DynamoDB counts it, with a margin); send fewer or smaller values, or move large content to an artifact',
};

/**
 * Whether the observation, as the one item ingestion writes (with the collector's id stamped),
 * and that item as the archiver later leaves it, both fit DynamoDB's item limit by an upper bound
 * that never under-counts (store/item-size.ts). Only ingestion can check this: it alone knows the
 * final item. The JSON size check in the shared validator does not bound it, since DynamoDB
 * counts nested lists and numbers above their JSON size.
 */
export function storedSizeProblem(
  observation: NormalizedObservation,
  housekeeping: ArchiveHousekeeping,
): ObservationProblem | undefined {
  const item = observationItem(observation, housekeeping);
  const bound = Math.max(
    admissionItemBytes(item),
    admissionItemBytes(archivedObservationItem(item)),
  );
  return bound > MAX_ITEM_BYTES ? TOO_LARGE_TO_STORE : undefined;
}

/**
 * True when `sourceId` is a registered source's id. Best effort, for a log line only: a read that
 * fails counts as not registered.
 */
async function isRegisteredSource(control: ControlStore, sourceId: string): Promise<boolean> {
  if (sourceId.length > 64 || !SOURCE_ID_PATTERN.test(sourceId)) return false;
  try {
    return (await control.getSource(sourceId)) !== undefined;
  } catch {
    return false;
  }
}

/** Archive the committed copy of an observation. Failing to find it after a duplicate is an error, never silent. */
async function repairArchive(
  deps: IngestDeps,
  sourceId: string,
  observationId: string,
): Promise<void> {
  const committed = await deps.observations.getObservation(sourceId, observationId);
  if (!committed) {
    throw new Error(
      `observation ${sourceId}/${observationId} reported duplicate but could not be read back`,
    );
  }
  await archiveCommitted(deps, sourceId, observationId, committed);
}

/** Archive a committed observation from the copy of it already read (write-once, so a no-op when present). */
async function archiveCommitted(
  deps: IngestDeps,
  sourceId: string,
  observationId: string,
  committed: StoredObservation,
): Promise<void> {
  // Fresh deployments only (ADR-0017 section 0): every committed item carries both.
  if (committed.instance === undefined || committed.hotUntil === undefined) {
    throw new Error(
      `observation ${sourceId}/${observationId} has no instance or hotUntil; it predates ADR-0017`,
    );
  }
  await deps.evidence.putOccurrence({
    observation: committed.observation,
    instance: committed.instance,
    receivedAt: committed.receivedAt,
    hotUntil: committed.hotUntil,
  });
}

/**
 * The slice of a source record the validator needs. The registry version is the one stamped
 * on the record when it was last written, so the frozen version always matches the
 * configuration that was actually applied (never a separately read, possibly newer, value).
 */
export function sourceRegistrationOf(source: SourceRecord) {
  return {
    sourceId: source.sourceId,
    enabled: source.enabled,
    defaultObservationMode: source.defaultObservationMode,
    allowedAssetTypes: source.allowedAssetTypes,
    allowedFields: source.allowedFields,
    registryVersion: source.registryVersion,
  };
}
