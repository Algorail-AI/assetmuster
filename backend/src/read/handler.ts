/**
 * Lambda entry point for the inventory read routes. The gateway authenticates (a people-pool
 * access token on /v1, IAM on /iam/v1); checkAccess authorizes against the same permission
 * table as the administration routes (ADR-0016). This function has read-only access to the
 * inventory table and the schema, nothing else.
 */
import { BatchGetCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { encodeKeyComponent } from '@muster/shared';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { checkAccess, type AccessConfig } from '../admin/access.js';
import { loadConfig } from '../config.js';
import { json, problem, requestIdFrom, toResult } from '../http.js';
import { createLogger, type Logger } from '../logging.js';
import { DynamoControlStore, documentClient } from '../store/dynamo.js';
import { getAsset, listAssets, type ReadStore } from './service.js';

export class DynamoReadStore implements ReadStore {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly inventory: string,
    private readonly control: DynamoControlStore,
  ) {}

  async listType(assetType: string, startAfter: string | undefined, limit: number) {
    const pk = `TYPE#${encodeKeyComponent(assetType)}`;
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.inventory,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :a)',
        ExpressionAttributeValues: { ':pk': pk, ':a': 'ASSET#' },
        // One extra item says whether another page exists without a second request.
        Limit: limit + 1,
        ...(startAfter ? { ExclusiveStartKey: { pk, sk: `ASSET#${startAfter}` } } : {}),
      }),
    );
    const ids = (r.Items ?? []).map((i) => String(i.assetId));
    return { assetIds: ids.slice(0, limit), more: ids.length > limit };
  }

  async getCurrent(assetIds: string[]) {
    const out = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < assetIds.length; i += 100) {
      let keys: Record<string, unknown>[] = assetIds
        .slice(i, i + 100)
        .map((id) => ({ pk: `ASSET#${id}`, sk: 'CURRENT' }));
      // Retry unprocessed keys a few times; BatchGetItem may return part of a batch.
      for (let attempt = 0; keys.length && attempt < 5; attempt++) {
        const r = await this.doc.send(
          new BatchGetCommand({ RequestItems: { [this.inventory]: { Keys: keys } } }),
        );
        for (const item of r.Responses?.[this.inventory] ?? [])
          out.set(String(item.assetId), item as Record<string, unknown>);
        keys = (r.UnprocessedKeys?.[this.inventory]?.Keys as Record<string, unknown>[]) ?? [];
      }
    }
    return out;
  }

  async getActiveSchema() {
    return (await this.control.getActiveSchema())?.compiled;
  }
}

export interface ReadHandlerDeps {
  store: ReadStore;
  access: AccessConfig;
  log?: Logger;
}

export function createHandler(deps: ReadHandlerDeps) {
  const baseLog = deps.log ?? createLogger({ service: 'read' });
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
    const requestId = requestIdFrom(event);
    const access = checkAccess(event, deps.access);
    if (!access.ok) {
      baseLog.warn('access denied', { requestId, reason: access.reason });
      return toResult(problem(access.statusCode, requestId, access.reason));
    }
    const log = baseLog.child({ requestId, actor: access.principal.actor });
    try {
      let result;
      if (access.route === 'GET /v1/assets') {
        const q = event.queryStringParameters ?? {};
        result = await listAssets(deps.store, {
          ...(q.type !== undefined ? { type: q.type } : {}),
          ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        });
      } else if (access.route === 'GET /v1/assets/{assetId}') {
        const raw = event.pathParameters?.assetId ?? '';
        let assetId = '';
        try {
          assetId = decodeURIComponent(raw);
        } catch {
          assetId = '';
        }
        result = await getAsset(deps.store, assetId);
      } else {
        return toResult(problem(404, requestId, `no route for ${access.route}`));
      }
      const body =
        typeof result.body === 'object' && result.body !== null
          ? { requestId, ...(result.body as object) }
          : result.body;
      return toResult(json(result.statusCode, body, requestId));
    } catch (err) {
      log.error('read request failed', { error: (err as Error).message });
      return toResult(
        problem(500, requestId, 'internal error; quote the request id when reporting it'),
      );
    }
  };
}

function fromEnvironment() {
  const config = loadConfig();
  const inventory = process.env.MUSTER_INVENTORY_TABLE;
  if (!inventory) throw new Error('missing environment variable MUSTER_INVENTORY_TABLE');
  if (!config.peopleIssuer) throw new Error('missing environment variable MUSTER_PEOPLE_ISSUER');
  const doc = documentClient(new DynamoDBClient({}));
  return createHandler({
    store: new DynamoReadStore(doc, inventory, new DynamoControlStore(doc, config.controlTable)),
    access: { issuer: config.peopleIssuer, clientIds: config.peopleClientIds },
  });
}

let cached: ReturnType<typeof createHandler> | undefined;
export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  cached ??= fromEnvironment();
  return cached(event);
};
