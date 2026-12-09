/**
 * Lambda entry point for the administration routes. The gateway authenticates the caller (a
 * people-pool access token on /v1, IAM on /iam/v1); checkAccess authorizes every request
 * against the permission table before any route runs (ADR-0016).
 */
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { ClearanceMap } from '@muster/shared';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { clearanceOf, loadClearance } from '../clearance.js';
import { loadConfig } from '../config.js';
import {
  json,
  maintenance,
  parseJsonBody,
  problem,
  requestIdFrom,
  toResult,
  type HttpResponse,
} from '../http.js';
import { failureFields, logFailure } from '../error-log.js';
import { createLogger, type Logger } from '../logging.js';
import { CognitoCollectorIdentity } from '../store/cognito.js';
import { documentClient, DynamoControlStore } from '../store/dynamo.js';
import { SchemaUnavailable } from '../store/schema-revisions.js';
import type { CollectorIdentity, ControlStore } from '../store/types.js';
import {
  createCollector,
  deleteCollector,
  getSchema,
  getSource,
  listCollectors,
  listSources,
  putSchema,
  putSource,
  updateCollector,
  type AdminDeps,
  type AdminResult,
} from './service.js';
import { checkAccess, type AccessConfig } from './access.js';

export const MAX_ADMIN_BODY_BYTES = 2 * 1024 * 1024;

export interface AdminHandlerDeps {
  control: ControlStore;
  identity: CollectorIdentity;
  access: AccessConfig;
  /** Each role's ceiling (ADR-0012), from MUSTER_CLEARANCE: GET /v1/schema reports and applies it. */
  clearance: ClearanceMap;
  now: () => Date;
  log?: Logger;
  /** maintenance.configuration (ADR-0018 section 5): refuse every write; reads keep working. */
  paused?: boolean;
}

/** The last path segment, decoded, when the path has exactly the expected parent. */
function idAfter(path: string, parent: string): string | undefined {
  const m = new RegExp(`^${parent}/([^/]+)$`).exec(path);
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return undefined;
  }
}

export function createHandler(deps: AdminHandlerDeps) {
  const baseLog = deps.log ?? createLogger({ service: 'admin' });
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
    const requestId = requestIdFrom(event);
    const access = checkAccess(event, deps.access);
    if (!access.ok) {
      baseLog.warn('access denied', {
        requestId,
        routeKey: typeof event.routeKey === 'string' ? event.routeKey : '',
        reason: access.reason,
      });
      return toResult(problem(access.statusCode, requestId, access.reason));
    }
    const { principal, route } = access;
    // After the access check, so a caller who may not write learns that first.
    if (deps.paused && !route.startsWith('GET '))
      return toResult(maintenance(requestId, 'configuration'));
    const actor = principal.actor;
    const log = baseLog.child({
      requestId,
      actor,
      ...(principal.kind === 'user' && principal.username ? { actorName: principal.username } : {}),
    });
    const admin: AdminDeps = { control: deps.control, identity: deps.identity, log, now: deps.now };
    // The gateway matched the route; the path below only supplies the ids.
    const path = event.rawPath.replace(/\/+$/, '').replace(/^\/iam(?=\/v1\/)/, '');
    const body = () => parseJsonBody(event, MAX_ADMIN_BODY_BYTES);
    const withBody = async (fn: (value: unknown) => Promise<AdminResult>) => {
      const b = body();
      if (b.problem) return problem(400, requestId, b.problem);
      return wrap(await fn(b.value), requestId);
    };
    const notFound = () => problem(404, requestId, `no route for ${route}`);
    try {
      const sourceId = idAfter(path, '/v1/sources');
      const collectorId = idAfter(path, '/v1/collectors');
      let res: HttpResponse;
      switch (route) {
        case 'GET /v1/sources':
          res = wrap(await listSources(admin), requestId);
          break;
        case 'GET /v1/sources/{sourceId}':
          res = sourceId ? wrap(await getSource(admin, sourceId), requestId) : notFound();
          break;
        case 'PUT /v1/sources/{sourceId}':
          res = sourceId ? await withBody((v) => putSource(admin, sourceId, v, actor)) : notFound();
          break;
        case 'GET /v1/collectors':
          res = wrap(await listCollectors(admin), requestId);
          break;
        case 'POST /v1/collectors':
          res = await withBody((v) => createCollector(admin, v, actor));
          break;
        case 'PUT /v1/collectors/{collectorId}':
          res = collectorId
            ? await withBody((v) => updateCollector(admin, collectorId, v, actor))
            : notFound();
          break;
        case 'DELETE /v1/collectors/{collectorId}':
          res = collectorId
            ? wrap(await deleteCollector(admin, collectorId, actor), requestId)
            : notFound();
          break;
        case 'GET /v1/schema':
          res = wrap(await getSchema(admin, clearanceOf(principal, deps.clearance)), requestId);
          break;
        case 'PUT /v1/schema':
          res = await withBody((v) => putSchema(admin, v, actor));
          break;
        default:
          res = notFound();
      }
      return toResult(res);
    } catch (err) {
      if (err instanceof SchemaUnavailable) {
        log.warn('active schema unavailable', failureFields(err.cause));
        return toResult(
          problem(503, requestId, 'the active schema could not be read; retry shortly'),
        );
      }
      // A category and AWS's identifiers only: an error's text can quote the request or a value.
      logFailure(log, 'admin request failed', err);
      return toResult(
        problem(500, requestId, 'internal error; quote the request id when reporting it'),
      );
    }
  };
}

function wrap(result: { statusCode: number; body: unknown }, requestId: string): HttpResponse {
  if (result.statusCode === 204) {
    return {
      statusCode: 204,
      headers: { 'x-request-id': requestId, 'cache-control': 'no-store' },
      body: '',
    };
  }
  const body =
    typeof result.body === 'object' && result.body !== null
      ? { requestId, ...(result.body as object) }
      : result.body;
  return json(result.statusCode, body, requestId);
}

function missing(name: string): never {
  throw new Error(`missing environment variable ${name}`);
}

function fromEnvironment() {
  const config = loadConfig();
  // A missing or malformed setting stops the function: every request gets a 500 (ADR-0012).
  const clearance = loadClearance();
  const doc = documentClient(new DynamoDBClient({}));
  return createHandler({
    control: new DynamoControlStore(doc, config.controlTable),
    identity: new CognitoCollectorIdentity(
      new CognitoIdentityProviderClient({}),
      config.userPoolId ?? missing('MUSTER_USER_POOL_ID'),
      process.env.MUSTER_INGEST_SCOPE ?? 'muster-ingest/observations:write',
    ),
    access: {
      issuer: config.peopleIssuer ?? missing('MUSTER_PEOPLE_ISSUER'),
      clientIds: config.peopleClientIds,
    },
    clearance,
    now: () => new Date(),
    paused: config.maintenance.configuration,
  });
}

let cached: ReturnType<typeof createHandler> | undefined;
export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  cached ??= fromEnvironment();
  return cached(event);
};
