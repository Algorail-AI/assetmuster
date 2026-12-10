/** Lambda entry point for POST /v1/observations and POST /v1/observations/batch. */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { loadConfig } from '../config.js';
import {
  clientRequestIdFrom,
  json,
  maintenance,
  type HttpResponse,
  parseJsonBody,
  problem,
  requestIdFrom,
  toResult,
} from '../http.js';
import { failureFields, logFailure } from '../error-log.js';
import { createLogger, type Logger } from '../logging.js';
import { documentClient, DynamoControlStore, DynamoObservationStore } from '../store/dynamo.js';
import { S3EvidenceStore } from '../store/evidence.js';
import { SCHEMA_UNAVAILABLE_MESSAGE, SchemaUnavailable } from '../store/schema-revisions.js';
import type { ControlStore } from '../store/types.js';
import { ingest, type IngestDeps } from './service.js';

/** 6 MB is API Gateway's payload ceiling; a batch of 500 observations at 300 KB each cannot fit anyway. */
export const MAX_BODY_BYTES = 6 * 1024 * 1024;

/**
 * Identity established by the Lambda authorizer (context.clientId / context.scope).
 * The JWT-authorizer shape is also understood so a deployment that uses a fixed
 * audience list keeps working.
 */
export function clientIdFrom(event: APIGatewayProxyEventV2): string | undefined {
  const auth = (
    event.requestContext as {
      authorizer?: { lambda?: Record<string, unknown>; jwt?: { claims?: Record<string, unknown> } };
    }
  ).authorizer;
  const fromLambda = auth?.lambda?.clientId;
  if (typeof fromLambda === 'string' && fromLambda.length > 0) return fromLambda;
  const claims = auth?.jwt?.claims;
  const id = claims?.client_id ?? claims?.sub;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

export function scopesFrom(event: APIGatewayProxyEventV2): string[] {
  const auth = (
    event.requestContext as {
      authorizer?: {
        lambda?: Record<string, unknown>;
        jwt?: { scopes?: string[]; claims?: Record<string, unknown> };
      };
    }
  ).authorizer;
  const fromLambda = auth?.lambda?.scope;
  if (typeof fromLambda === 'string') return fromLambda.split(' ').filter(Boolean);
  const fromList = auth?.jwt?.scopes;
  if (Array.isArray(fromList)) return fromList;
  const claim = auth?.jwt?.claims?.scope;
  return typeof claim === 'string' ? claim.split(' ') : [];
}

export interface HandlerDeps extends Omit<IngestDeps, 'log'> {
  control: ControlStore;
  requiredScope: string;
  /** maintenance.ingestion (ADR-0018 section 5): refuse every submission before reading it. */
  paused?: boolean;
  log?: Logger;
}

/**
 * The response, with the caller's X-Request-Id (when it matched its pattern) after Muster's own
 * request id, so a collector can match every answer to its own records.
 */
function withClientRequestId(res: HttpResponse, clientRequestId: string | undefined) {
  if (!clientRequestId) return res;
  const { requestId, ...rest } = JSON.parse(res.body) as Record<string, unknown>;
  return { ...res, body: JSON.stringify({ requestId, clientRequestId, ...rest }) };
}

export function createHandler(deps: HandlerDeps) {
  const baseLog = deps.log ?? createLogger({ service: 'ingest' });
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
    // The gateway's own receipt time, taken before anything is awaited. Read defensively: the
    // service checks it and falls back to the function's clock.
    const timeEpoch: unknown = (event.requestContext as { timeEpoch?: unknown } | undefined)
      ?.timeEpoch;
    const requestId = requestIdFrom(event);
    const clientRequestId = clientRequestIdFrom(event);
    // Every line of the request carries both ids, and every request has at least one line: the
    // service logs its outcome, and a refusal made here is logged here.
    const log = baseLog.child({ requestId, ...(clientRequestId ? { clientRequestId } : {}) });
    const answer = (res: HttpResponse) => toResult(withClientRequestId(res, clientRequestId));
    const refuse = (res: HttpResponse) => {
      log.info('request refused', { status: res.statusCode });
      return answer(res);
    };
    // Nothing is read or written while paused, so a restore sees no new evidence.
    if (deps.paused) return refuse(maintenance(requestId, 'ingestion'));
    try {
      const clientId = clientIdFrom(event);
      if (!clientId) return refuse(problem(401, requestId, 'missing client identity'));
      if (!scopesFrom(event).includes(deps.requiredScope))
        return refuse(problem(403, requestId, `token lacks scope ${deps.requiredScope}`));
      const collector = await deps.control.getCollectorByClientId(clientId);
      if (!collector)
        return refuse(problem(403, requestId, 'no collector is registered for this client'));

      const batch = event.rawPath.endsWith('/batch');
      const parsed = parseJsonBody(event, MAX_BODY_BYTES);
      if (!parsed.ok) return refuse(problem(parsed.status, requestId, parsed.message));
      const rawBody = event.isBase64Encoded
        ? Buffer.from(event.body ?? '', 'base64')
        : Buffer.from(event.body ?? '', 'utf8');

      const result = await ingest(
        { ...deps, log },
        {
          requestId,
          ...(clientRequestId ? { clientRequestId } : {}),
          collector,
          body: parsed.value,
          rawBody,
          batch,
          ...(typeof timeEpoch === 'number' ? { gatewayReceivedAtMs: timeEpoch } : {}),
        },
      );
      return answer(json(result.statusCode, result.body, requestId));
    } catch (err) {
      if (err instanceof SchemaUnavailable) {
        log.warn('active schema unavailable', failureFields(err.cause));
        return answer(problem(503, requestId, SCHEMA_UNAVAILABLE_MESSAGE));
      }
      // A category and AWS's identifiers only: an error's text can quote the request.
      logFailure(log, 'ingest failed', err);
      return answer(
        problem(500, requestId, 'internal error; quote the request id when reporting it'),
      );
    }
  };
}

/** Wire real AWS clients. Created once per container. */
function fromEnvironment() {
  const config = loadConfig();
  const doc = documentClient(new DynamoDBClient({}));
  return createHandler({
    control: new DynamoControlStore(doc, config.controlTable),
    observations: new DynamoObservationStore(doc, config.observationsTable),
    evidence: new S3EvidenceStore(new S3Client({}), config.evidenceBucket),
    maxBatchSize: config.maxBatchSize,
    observationHotDays: config.observationHotDays,
    now: () => new Date(),
    requiredScope: process.env.MUSTER_INGEST_SCOPE ?? 'muster-ingest/observations:write',
    paused: config.maintenance.ingestion,
  });
}

let cached: ReturnType<typeof createHandler> | undefined;
export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  cached ??= fromEnvironment();
  return cached(event);
};
