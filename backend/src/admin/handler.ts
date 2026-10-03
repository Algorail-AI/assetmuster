/**
 * Lambda entry point for the administration routes. Authorization is IAM (SigV4)
 * at the gateway in Phase 1 (ADR-0010); the caller's ARN is logged as the actor.
 */
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { loadConfig } from '../config.js';
import {
  json,
  parseJsonBody,
  problem,
  requestIdFrom,
  toResult,
  type HttpResponse,
} from '../http.js';
import { createLogger } from '../logging.js';
import { CognitoCollectorIdentity } from '../store/cognito.js';
import { documentClient, DynamoControlStore } from '../store/dynamo.js';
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
} from './service.js';

export const MAX_ADMIN_BODY_BYTES = 2 * 1024 * 1024;

export function actorFrom(event: APIGatewayProxyEventV2): string | undefined {
  const iam = (event.requestContext as { authorizer?: { iam?: { userArn?: string } } }).authorizer
    ?.iam;
  return iam?.userArn;
}

export function createHandler(deps: {
  control: ControlStore;
  identity: CollectorIdentity;
  now: () => Date;
}) {
  const baseLog = createLogger({ service: 'admin' });
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
    const requestId = requestIdFrom(event);
    const log = baseLog.child({ requestId });
    const admin: AdminDeps = { control: deps.control, identity: deps.identity, log, now: deps.now };
    const actor = actorFrom(event);
    const method = event.requestContext.http.method;
    const path = event.rawPath.replace(/\/+$/, '');
    const body = () => parseJsonBody(event, MAX_ADMIN_BODY_BYTES);
    try {
      let m: RegExpExecArray | null;
      if (method === 'GET' && path === '/v1/sources')
        return toResult(wrap(await listSources(admin), requestId));
      if ((m = /^\/v1\/sources\/([^/]+)$/.exec(path))) {
        const sourceId = decodeURIComponent(m[1]!);
        if (method === 'GET') return toResult(wrap(await getSource(admin, sourceId), requestId));
        if (method === 'PUT') {
          const b = body();
          if (b.problem) return toResult(problem(400, requestId, b.problem));
          return toResult(wrap(await putSource(admin, sourceId, b.value, actor), requestId));
        }
      }
      if (path === '/v1/collectors') {
        if (method === 'GET') return toResult(wrap(await listCollectors(admin), requestId));
        if (method === 'POST') {
          const b = body();
          if (b.problem) return toResult(problem(400, requestId, b.problem));
          return toResult(wrap(await createCollector(admin, b.value, actor), requestId));
        }
      }
      if ((m = /^\/v1\/collectors\/([^/]+)$/.exec(path))) {
        const collectorId = decodeURIComponent(m[1]!);
        if (method === 'PUT') {
          const b = body();
          if (b.problem) return toResult(problem(400, requestId, b.problem));
          return toResult(
            wrap(await updateCollector(admin, collectorId, b.value, actor), requestId),
          );
        }
        if (method === 'DELETE')
          return toResult(wrap(await deleteCollector(admin, collectorId, actor), requestId));
      }
      if (path === '/v1/schema') {
        if (method === 'GET') return toResult(wrap(await getSchema(admin), requestId));
        if (method === 'PUT') {
          const b = body();
          if (b.problem) return toResult(problem(400, requestId, b.problem));
          return toResult(wrap(await putSchema(admin, b.value, actor), requestId));
        }
      }
      return toResult(problem(404, requestId, `no route for ${method} ${path}`));
    } catch (err) {
      log.error('admin request failed', {
        error: (err as Error).message,
        stack: (err as Error).stack,
      });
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
  const doc = documentClient(new DynamoDBClient({}));
  return createHandler({
    control: new DynamoControlStore(doc, config.controlTable),
    identity: new CognitoCollectorIdentity(
      new CognitoIdentityProviderClient({}),
      config.userPoolId ?? missing('MUSTER_USER_POOL_ID'),
      process.env.MUSTER_INGEST_SCOPE ?? 'muster-ingest/observations:write',
    ),
    now: () => new Date(),
  });
}

let cached: ReturnType<typeof createHandler> | undefined;
export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  cached ??= fromEnvironment();
  return cached(event);
};
