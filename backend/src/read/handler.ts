/**
 * Lambda entry point for the inventory read routes and the review queue. The gateway
 * authenticates (a people-pool access token on /v1, IAM on /iam/v1); checkAccess authorizes
 * against the same permission table as the administration routes (ADR-0016). This function has
 * read-only access to current records, the schema, review items, reports at their observation
 * keys, the field index's keys (search), and the change log (history), nothing else.
 */
import {
  BatchGetCommand,
  GetCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  compileSchema,
  encodeKeyComponent,
  type ClearanceMap,
  type CompiledSchema,
  type Sensitivity,
} from '@muster/shared';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { checkAccess, type AccessConfig, type Principal } from '../admin/access.js';
import { clearanceOf, loadClearance } from '../clearance.js';
import { loadConfig } from '../config.js';
import { json, problem, requestIdFrom, toResult } from '../http.js';
import { createLogger, type Logger } from '../logging.js';
import { controlKeys, observationKeys } from '../keys.js';
import { documentClient } from '../store/dynamo.js';
import {
  getReview,
  listReviews,
  type IndexPosition,
  type ReviewStore,
  type StoredReport,
  type StoredReview,
} from './review.js';
import { acceptsGzip, csvResponse, exportAssets, type ExportResult } from './export.js';
import { gen12 } from '../processing/keys.js';
import { getChanges, type ChangeCursor, type ChangeItem, type ChangeStore } from './changes.js';
import { isSearch, searchAssets, type IndexEntry, type SearchStore } from './search.js';
import { getAsset, listAssets, ReadDeadline, type Deadline } from './service.js';

/** Attributes of a current record: the only ones the read role may fetch (section 11 spirit). */
export const CURRENT_ATTRIBUTES = [
  'pk',
  'sk',
  'assetId',
  'assetType',
  'curationState',
  'lastObservedAt',
  'updatedAt',
  'attributes',
  'artifacts',
  'sources',
  'blocked',
  'sizes',
  'schemaRevision',
  'schemaVersion',
  'registryVersion',
  'mergeEngineVersion',
];

/**
 * Attributes of a change-log item (processing/change-log.ts): the only ones the read role may
 * fetch from `CHANGE#` keys. Must match CHANGE_ITEM_ATTRIBUTES in the ingestion stack.
 */
export const CHANGE_ATTRIBUTES = [
  'pk',
  'sk',
  'assetId',
  'mergeGen',
  'part',
  'parts',
  'kind',
  'at',
  'runId',
  'assetType',
  'created',
  'blocked',
  'curationState',
  'sources',
  'artifacts',
  'rules',
  'fields',
  'truncated',
  'changedFields',
  'changedFieldsOmitted',
];

/**
 * Attributes of a review item: the only ones the read role may fetch from `REVIEW#` keys and the
 * `byStatus` index. They include both key pairs, the table's and the index's.
 */
export const REVIEW_ATTRIBUTES = [
  'pk',
  'sk',
  'kind',
  'reviewId',
  'status',
  'createdAt',
  'updatedAt',
  'occurrence',
  'parked',
];

/**
 * Attributes of a report at its observation key that the read role may fetch: not the archive
 * housekeeping (`archivePending`, `hotUntil`, `ttl`, `archivedAt`).
 */
export const REPORT_ATTRIBUTES = ['pk', 'sk', 'instance', 'receivedAt', 'observation'];

/** `#a0, #a1, ...` names for a projection, since several attribute names are reserved words. */
function projection(attributes: readonly string[]) {
  const names = Object.fromEntries(attributes.map((a, i) => [`#a${i}`, a]));
  return { ProjectionExpression: Object.keys(names).join(', '), ExpressionAttributeNames: names };
}

/** A search's deadline as SDK options: the call is cancelled when it passes. */
function cancelledBy(deadline: Deadline | undefined) {
  return deadline ? { abortSignal: deadline.signal } : {};
}

/** A call the deadline cancelled failed for want of time: ReadDeadline, not an error. */
function cancelled(deadline: Deadline | undefined) {
  return (err: unknown): never => {
    throw deadline?.signal.aborted ? new ReadDeadline() : err;
  };
}

/** The placeholder `projection` gives an attribute. */
function nameOf(attributes: readonly string[], attribute: string): string {
  const i = attributes.indexOf(attribute);
  if (i < 0) throw new Error(`${attribute} is not projected`);
  return `#a${i}`;
}

export interface ReadTables {
  inventory: string;
  control: string;
  observations: string;
}

export class DynamoReadStore implements SearchStore, ReviewStore, ChangeStore {
  private readonly schemas = new Map<number, CompiledSchema>();
  private readonly inventory: string;
  private readonly control: string;
  private readonly observations: string;

  constructor(
    private readonly doc: DynamoDBDocumentClient,
    tables: ReadTables,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
  ) {
    this.inventory = tables.inventory;
    this.control = tables.control;
    this.observations = tables.observations;
  }

  async listType(assetType: string, startAfter: string | undefined, limit: number) {
    const pk = `TYPE#${encodeKeyComponent(assetType)}`;
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.inventory,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :a)',
        ExpressionAttributeValues: { ':pk': pk, ':a': 'ASSET#' },
        ProjectionExpression: 'pk, sk, assetId',
        // One extra item says whether another page exists without a second request.
        Limit: limit + 1,
        ...(startAfter ? { ExclusiveStartKey: { pk, sk: `ASSET#${startAfter}` } } : {}),
      }),
    );
    const ids = (r.Items ?? []).map((i) => String(i.assetId));
    // A query also stops at 1 MB read; its LastEvaluatedKey then says another page exists.
    return {
      assetIds: ids.slice(0, limit),
      more: ids.length > limit || r.LastEvaluatedKey !== undefined,
    };
  }

  /** Key attributes only: the read role may query the field index for nothing else. */
  async queryIndex(
    partition: string,
    prefix: string,
    after: string | undefined,
    descending: boolean,
    limit: number,
    deadline?: Deadline,
  ) {
    let start: Record<string, unknown> | undefined = after
      ? { pk: partition, sk: after }
      : undefined;
    // A page can come back empty with more to read; a few such pages in a row is not normal.
    for (let page = 0; page < 5; page++) {
      if (deadline?.expired()) throw new ReadDeadline();
      const r = await this.doc
        .send(
          new QueryCommand({
            TableName: this.inventory,
            KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
            ExpressionAttributeValues: { ':pk': partition, ':p': prefix },
            ProjectionExpression: 'pk, sk, assetId',
            ScanIndexForward: !descending,
            Limit: limit,
            ...(start ? { ExclusiveStartKey: start } : {}),
          }),
          cancelledBy(deadline),
        )
        .catch(cancelled(deadline));
      const entries: IndexEntry[] = (r.Items ?? []).map((i) => ({
        sk: String(i.sk),
        assetId: String(i.assetId),
      }));
      if (entries.length || !r.LastEvaluatedKey) return { entries, done: !r.LastEvaluatedKey };
      start = r.LastEvaluatedKey;
    }
    throw new Error('the field index returned empty pages; retry');
  }

  /** Newest first. `below` is a generation: the sort key is `<generation, 12 digits>#<part>`. */
  async queryChanges(
    assetId: string,
    below: number | undefined,
    start: ChangeCursor | undefined,
    limit: number,
  ) {
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.inventory,
        KeyConditionExpression: below === undefined ? 'pk = :pk' : 'pk = :pk AND sk < :below',
        ExpressionAttributeValues: {
          ':pk': `CHANGE#${assetId}`,
          ...(below === undefined ? {} : { ':below': `${gen12(below)}#` }),
        },
        ...projection(CHANGE_ATTRIBUTES),
        // Strongly consistent, so a committed entry is read whole (changes.ts).
        ConsistentRead: true,
        ScanIndexForward: false,
        Limit: limit,
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
    );
    return {
      items: (r.Items ?? []) as ChangeItem[],
      ...(r.LastEvaluatedKey ? { next: r.LastEvaluatedKey } : {}),
    };
  }

  async getCurrent(assetIds: string[], deadline?: Deadline) {
    const out = new Map<string, Record<string, unknown>>();
    const names = Object.fromEntries(CURRENT_ATTRIBUTES.map((a, i) => [`#a${i}`, a]));
    for (let i = 0; i < assetIds.length; i += 100) {
      let keys: Record<string, unknown>[] = assetIds
        .slice(i, i + 100)
        .map((id) => ({ pk: `ASSET#${id}`, sk: 'CURRENT' }));
      // BatchGetItem may return part of a batch when throttled: back off and retry the rest, and
      // fail rather than report a record that exists as missing.
      for (let attempt = 0; keys.length; attempt++) {
        if (attempt > 0) {
          if (attempt > 5) throw new Error('current records could not all be read; retry');
          if (deadline?.expired()) throw new ReadDeadline();
          await this.sleep(50 * 2 ** attempt);
        }
        if (deadline?.expired()) throw new ReadDeadline();
        const r = await this.doc
          .send(
            new BatchGetCommand({
              RequestItems: {
                [this.inventory]: {
                  Keys: keys,
                  ProjectionExpression: Object.keys(names).join(', '),
                  ExpressionAttributeNames: names,
                },
              },
            }),
            cancelledBy(deadline),
          )
          .catch(cancelled(deadline));
        for (const item of r.Responses?.[this.inventory] ?? [])
          out.set(String(item.assetId), item as Record<string, unknown>);
        keys = (r.UnprocessedKeys?.[this.inventory]?.Keys as Record<string, unknown>[]) ?? [];
      }
    }
    return out;
  }

  /** Strongly consistent, so a sensitivity raised a moment ago is already applied to masking. */
  async getActiveSchema() {
    const active = await this.doc.send(
      new GetCommand({
        TableName: this.control,
        Key: controlKeys.schemaActive(),
        ConsistentRead: true,
      }),
    );
    const version = Number(active.Item?.version);
    if (!Number.isSafeInteger(version) || version < 1) return undefined;
    const cached = this.schemas.get(version);
    if (cached) return cached;
    const item = await this.doc.send(
      new GetCommand({
        TableName: this.control,
        Key: controlKeys.schemaVersion(version),
        ConsistentRead: true,
      }),
    );
    if (!item.Item) return undefined;
    const compiled = compileSchema(item.Item.document);
    this.schemas.set(version, compiled);
    return compiled;
  }

  async listOpenReviews(startAfter: IndexPosition | undefined, limit: number) {
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.control,
        IndexName: 'byStatus',
        KeyConditionExpression: `${nameOf(REVIEW_ATTRIBUTES, 'status')} = :open`,
        // Only review items are open today; the filter keeps the list right if another kind is.
        FilterExpression: `${nameOf(REVIEW_ATTRIBUTES, 'kind')} = :review`,
        ExpressionAttributeValues: { ':open': 'open', ':review': 'review' },
        ...projection(REVIEW_ATTRIBUTES),
        ScanIndexForward: false,
        Limit: limit,
        ...(startAfter ? { ExclusiveStartKey: { status: 'open', ...startAfter } } : {}),
      }),
    );
    const k = r.LastEvaluatedKey;
    const last =
      k && typeof k.updatedAt === 'string' && typeof k.pk === 'string' && typeof k.sk === 'string'
        ? { updatedAt: k.updatedAt, pk: k.pk, sk: k.sk }
        : undefined;
    return { items: (r.Items ?? []) as StoredReview[], ...(last ? { last } : {}) };
  }

  async getReview(month: string, sk: string) {
    const r = await this.doc.send(
      new GetCommand({
        TableName: this.control,
        Key: { pk: `REVIEW#${month}`, sk },
        ...projection(REVIEW_ATTRIBUTES),
      }),
    );
    return r.Item?.kind === 'review' ? (r.Item as StoredReview) : undefined;
  }

  async getReport(sourceId: string, observationId: string) {
    const r = await this.doc.send(
      new GetCommand({
        TableName: this.observations,
        Key: observationKeys.observation(sourceId, observationId),
        ...projection(REPORT_ATTRIBUTES),
      }),
    );
    return r.Item?.observation ? (r.Item as StoredReport) : undefined;
  }
}

export interface ReadHandlerDeps {
  store: SearchStore & ReviewStore & ChangeStore;
  access: AccessConfig;
  /** Each role's ceiling (ADR-0012), from MUSTER_CLEARANCE. */
  clearance: ClearanceMap;
  log?: Logger;
  now?: () => Date;
  /** Milliseconds, for the export's time budget; tests set it. */
  clock?: () => number;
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
    // The highest sensitivity this caller may read; every route below masks above it.
    const ceiling = clearanceOf(access.principal, deps.clearance);
    try {
      let result;
      if (access.route === 'GET /v1/assets.csv') {
        const q = event.queryStringParameters ?? {};
        const exported = await exportAssets(
          deps.store,
          {
            ...(q.type !== undefined ? { type: q.type } : {}),
            ...(q.columns !== undefined ? { columns: q.columns } : {}),
            ...(q.header !== undefined ? { header: q.header } : {}),
            ...(q.system !== undefined ? { system: q.system } : {}),
          },
          {
            now: deps.now?.() ?? new Date(),
            gzip: acceptsGzip(event.headers?.['accept-encoding']),
            clearance: ceiling,
            ...(deps.clock ? { clock: deps.clock } : {}),
          },
        );
        auditExport(exported, q, log, access.principal, ceiling);
        if ('filename' in exported) return toResult(csvResponse(exported, requestId));
        result = exported;
      } else if (access.route === 'GET /v1/assets') {
        const q = event.queryStringParameters ?? {};
        // The gateway joins repeated parameters with commas, which a filter's value may hold:
        // read the filters from the raw query string instead.
        const where = new URLSearchParams(event.rawQueryString ?? '').getAll('where');
        const search = {
          where,
          ...(q.sort !== undefined ? { sort: q.sort } : {}),
          ...(q.order !== undefined ? { order: q.order } : {}),
        };
        const page = {
          ...(q.type !== undefined ? { type: q.type } : {}),
          ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        };
        result = isSearch(search)
          ? await searchAssets(deps.store, { ...page, ...search }, ceiling, deps.clock)
          : await listAssets(deps.store, page, ceiling);
      } else if (access.route === 'GET /v1/assets/{assetId}') {
        result = await getAsset(deps.store, decoded(event.pathParameters?.assetId), ceiling);
      } else if (access.route === 'GET /v1/assets/{assetId}/changes') {
        const q = event.queryStringParameters ?? {};
        result = await getChanges(
          deps.store,
          decoded(event.pathParameters?.assetId),
          {
            ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
            ...(q.limit !== undefined ? { limit: q.limit } : {}),
          },
          ceiling,
        );
      } else if (access.route === 'GET /v1/review') {
        const q = event.queryStringParameters ?? {};
        result = await listReviews(deps.store, {
          ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        });
      } else if (access.route === 'GET /v1/review/{itemId}') {
        result = await getReview(deps.store, decoded(event.pathParameters?.itemId), ceiling);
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

/**
 * Who exported what, or tried to, is an audit event (requirements §13): names and counts only,
 * never a value. It records the clearance the export ran under and the roles it came from
 * (ADR-0012), so two people's different files for the same request can be explained. The IAM
 * path has no roles; it carries the administrator's ceiling (`authority: iam`).
 */
function auditExport(
  exported: ExportResult,
  q: Record<string, string | undefined>,
  log: Logger,
  principal: Principal,
  ceiling: Sensitivity,
) {
  const under = {
    clearance: ceiling,
    authority: principal.kind,
    roles: principal.kind === 'user' ? [...principal.roles].sort() : [],
  };
  if ('filename' in exported)
    log.info('audit', {
      action: 'inventory.export',
      assetType: exported.assetType,
      columns: exported.columns,
      header: exported.header,
      system: exported.system,
      rows: exported.rows,
      bytes: exported.body.length,
      ...under,
    });
  else
    log.warn('audit', {
      action: 'inventory.export.refused',
      status: exported.statusCode,
      ...under,
      // As asked for, cut short: field and type names, which the caller chose.
      assetType: q.type?.slice(0, 64),
      columns: q.columns?.slice(0, 1024),
      problems: ((exported.body as { problems?: { path: string }[] }).problems ?? []).map(
        (p) => p.path,
      ),
    });
}

/** A path parameter, percent-decoded; '' when it is absent or malformed, which no id matches. */
function decoded(raw: string | undefined): string {
  try {
    return decodeURIComponent(raw ?? '');
  } catch {
    return '';
  }
}

function fromEnvironment() {
  const config = loadConfig();
  // A missing or malformed setting stops the function: every request gets a 500 (ADR-0012).
  const clearance = loadClearance();
  const inventory = process.env.MUSTER_INVENTORY_TABLE;
  if (!inventory) throw new Error('missing environment variable MUSTER_INVENTORY_TABLE');
  if (!config.peopleIssuer) throw new Error('missing environment variable MUSTER_PEOPLE_ISSUER');
  const doc = documentClient(new DynamoDBClient({}));
  return createHandler({
    store: new DynamoReadStore(doc, {
      inventory,
      control: config.controlTable,
      observations: config.observationsTable,
    }),
    access: { issuer: config.peopleIssuer, clientIds: config.peopleClientIds },
    clearance,
  });
}

let cached: ReturnType<typeof createHandler> | undefined;
export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  cached ??= fromEnvironment();
  return cached(event);
};
