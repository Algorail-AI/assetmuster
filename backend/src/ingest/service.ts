/**
 * Ingestion: turn an authenticated request into durable observations.
 *
 * Order of operations per request (data-model.md 3.4): raw bytes to S3 first,
 * then for each valid observation the DynamoDB item (conditional, so a resubmit
 * is a duplicate, never an overwrite), the S3 archive copy, and finally the
 * processing message. Nothing is ever updated or deleted here (INV-D1).
 */
import {
  validateObservation,
  type NormalizedObservation,
  type ObservationProblem,
} from '@muster/shared';
import type { Logger } from '../logging.js';
import type {
  CollectorRecord,
  ControlStore,
  EvidenceStore,
  ObservationStore,
  ProcessingMessage,
  QueuePublisher,
  SourceRecord,
} from '../store/types.js';

export interface IngestDeps {
  control: ControlStore;
  observations: ObservationStore;
  evidence: EvidenceStore;
  queue: QueuePublisher;
  log: Logger;
  maxBatchSize: number;
  observationHotDays: number;
  now: () => Date;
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
  const receivedAt = deps.now().toISOString();
  const log = deps.log.child({
    requestId: req.requestId,
    clientRequestId: req.clientRequestId,
    collectorId: req.collector.collectorId,
  });

  if (!req.collector.enabled) return fail(req.requestId, receivedAt, 403, 'collector is disabled');

  const items: unknown[] = req.batch ? (Array.isArray(req.body) ? req.body : []) : [req.body];
  if (req.batch && !Array.isArray(req.body))
    return fail(
      req.requestId,
      receivedAt,
      400,
      'a batch body must be a JSON array of observations',
    );
  if (items.length === 0) return fail(req.requestId, receivedAt, 400, 'no observations in request');
  if (items.length > deps.maxBatchSize) {
    return fail(
      req.requestId,
      receivedAt,
      413,
      `batch has ${items.length} observations; the limit is ${deps.maxBatchSize}`,
    );
  }

  // Every observation in one request must name one source, and the collector must be allowed to submit for it.
  const sourceIds = new Set(
    items.map((i) =>
      typeof i === 'object' && i !== null ? (i as { sourceId?: unknown }).sourceId : undefined,
    ),
  );
  if (sourceIds.size !== 1 || typeof [...sourceIds][0] !== 'string') {
    return fail(
      req.requestId,
      receivedAt,
      400,
      'every observation in a request must carry the same sourceId',
      [{ path: 'sourceId', message: `found ${sourceIds.size} distinct values` }],
    );
  }
  const sourceId = [...sourceIds][0] as string;
  if (!req.collector.sourceIds.includes(sourceId)) {
    log.warn('collector not allowed for source', { sourceId });
    return fail(
      req.requestId,
      receivedAt,
      403,
      `collector '${req.collector.collectorId}' may not submit for source '${sourceId}'`,
    );
  }
  const source = await deps.control.getSource(sourceId);
  if (!source)
    return fail(req.requestId, receivedAt, 404, `source '${sourceId}' is not registered`);
  if (!source.enabled)
    return fail(req.requestId, receivedAt, 403, `source '${sourceId}' is disabled`);
  const schema = await deps.control.getActiveSchema();
  if (!schema)
    return fail(
      req.requestId,
      receivedAt,
      503,
      'no active inventory schema; an administrator must activate one',
    );

  // Raw evidence first: the exact bytes, before any interpretation.
  await deps.evidence.putRaw(sourceId, receivedAt, req.requestId, req.rawBody);

  const registration = sourceRegistrationOf(source, await deps.control.getRegistryVersion());
  const results: ItemResult[] = [];
  const toPublish: ProcessingMessage[] = [];
  const ttl = Math.floor(deps.now().getTime() / 1000) + deps.observationHotDays * 86400;
  let accepted = 0;
  let duplicate = 0;
  let rejected = 0;
  const seenInRequest = new Set<string>();

  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const v = validateObservation(schema.compiled, registration, item, { receivedAt });
    const observationId =
      typeof item === 'object' && item !== null
        ? (item as { observationId?: unknown }).observationId
        : undefined;
    const idLabel = typeof observationId === 'string' ? observationId : undefined;
    if (!v.ok || !v.observation) {
      rejected++;
      results.push({
        index,
        ...(idLabel ? { observationId: idLabel } : {}),
        status: 'rejected',
        problems: v.problems,
      });
      continue;
    }
    const obs: NormalizedObservation = v.observation;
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
    // Archive first (write-once, idempotent), then the conditional item, so a retry after a
    // failure between the two never leaves an accepted observation without its archive copy.
    await deps.evidence.putObservation(obs);
    const put = await deps.observations.putObservation(obs, ttl);
    if (put === 'duplicate') {
      duplicate++;
      results.push({ index, observationId: obs.observationId, status: 'duplicate' });
      continue;
    }
    toPublish.push({ kind: 'observation', sourceId, observationId: obs.observationId, receivedAt });
    accepted++;
    results.push({ index, observationId: obs.observationId, status: 'accepted' });
  }

  if (toPublish.length) await deps.queue.publish(toPublish);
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

/** The slice of a source record the validator needs, plus the registry version to freeze. */
export function sourceRegistrationOf(source: SourceRecord, registryVersion: string) {
  return {
    sourceId: source.sourceId,
    enabled: source.enabled,
    defaultObservationMode: source.defaultObservationMode,
    allowedAssetTypes: source.allowedAssetTypes,
    allowedFields: source.allowedFields,
    registryVersion,
  };
}
