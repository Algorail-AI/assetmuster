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
  type Sensitivity,
} from '@muster/shared';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { checkAccess, type AccessConfig, type Principal } from '../admin/access.js';
import { clearanceOf, loadClearance } from '../clearance.js';
import { loadConfig } from '../config.js';
import { json, problem, requestIdFrom, toResult } from '../http.js';
import { failureFields, logFailure } from '../error-log.js';
import { createLogger, type Logger } from '../logging.js';
import { controlKeys, observationKeys } from '../keys.js';
import { BOUNDED_REQUESTS } from '../store/bounded-requests.js';
import { documentClient } from '../store/dynamo.js';
import {
  activeRevision,
  isSchemaVersion,
  SCHEMA_UNAVAILABLE_MESSAGE,
  SchemaRevisionCache,
  SchemaUnavailable,
} from '../store/schema-revisions.js';
import { LineageWalk, MAX_LINEAGE_PAIRS, type Lineage, type LineageRevision } from './lineage.js';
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
import { getAsset, listAssets, ReadDeadline, type Deadline, type ReadSchema } from './service.js';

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

/**
 * A pause between retries that ends at once, with ReadDeadline, when `signal` fires, so a
 * cancelled request does not sleep on after its answer.
 */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ReadDeadline());
    const stop = () => {
      clearTimeout(timer);
      reject(new ReadDeadline());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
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

/**
 * The store's own deadline for the schema reads and the lineage walk of a request that has none
 * (every route but search and export): well inside the function's 29-second timeout, so a slow
 * walk answers 503 and the next request goes on from where it stopped.
 */
export const LINEAGE_STOP_MS = 20_000;

/** Why an older schema revision cannot be used for lineage: the reason code its warning logs. */
export type UnusableRevision = 'missing' | 'mislabelled' | 'does-not-compile';

export interface ReadStoreOptions {
  /**
   * Where the store's own warnings go: the lineage walk passing its pair limit, and an older
   * revision it cannot use.
   */
  log?: Logger;
  /** Milliseconds, for the store's own deadline; tests set it. */
  clock?: () => number;
  /** The lineage walk's pair limit; tests lower it. */
  maxLineagePairs?: number;
}

/** A deadline of the store's own: `stop` ends it and cancels whatever still runs under it. */
function ownDeadline(clock: () => number, ms: number) {
  const started = clock();
  const stopping = new AbortController();
  const timer = setTimeout(() => stopping.abort(), ms);
  const deadline: Deadline = {
    expired: () => clock() - started >= ms,
    signal: stopping.signal,
  };
  return {
    deadline,
    stop: () => {
      clearTimeout(timer);
      stopping.abort();
    },
  };
}

export class DynamoReadStore implements SearchStore, ReviewStore, ChangeStore {
  /** Schema revisions by version, for this function instance (store/schema-revisions.ts). */
  private readonly schemas = new SchemaRevisionCache();
  /** The lineage's running result, for this function instance (lineage.ts). */
  private readonly lineage: LineageWalk;
  /** Older revisions found unusable and logged, at most one entry per revision. */
  private readonly unusable = new Set<number>();
  private readonly inventory: string;
  private readonly control: string;
  private readonly observations: string;
  private readonly clock: () => number;
  private readonly log: Logger | undefined;

  constructor(
    private readonly doc: DynamoDBDocumentClient,
    tables: ReadTables,
    private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void> = pause,
    options: ReadStoreOptions = {},
  ) {
    this.inventory = tables.inventory;
    this.control = tables.control;
    this.observations = tables.observations;
    this.clock = options.clock ?? Date.now;
    this.log = options.log;
    const limit = options.maxLineagePairs ?? MAX_LINEAGE_PAIRS;
    this.lineage = new LineageWalk({
      maxPairs: limit,
      // Once per function instance: from then on every field counts as broken.
      onLimit: () =>
        this.log?.warn(
          'schema history passes the lineage limit; every field is treated as ambiguous',
          { limit },
        ),
    });
  }

  async listType(
    assetType: string,
    startAfter: string | undefined,
    limit: number,
    deadline?: Deadline,
  ) {
    const pk = `TYPE#${encodeKeyComponent(assetType)}`;
    if (deadline?.expired()) throw new ReadDeadline();
    const r = await this.doc
      .send(
        new QueryCommand({
          TableName: this.inventory,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :a)',
          ExpressionAttributeValues: { ':pk': pk, ':a': 'ASSET#' },
          ProjectionExpression: 'pk, sk, assetId',
          // One extra item says whether another page exists without a second request.
          Limit: limit + 1,
          ...(startAfter ? { ExclusiveStartKey: { pk, sk: `ASSET#${startAfter}` } } : {}),
        }),
        cancelledBy(deadline),
      )
      .catch(cancelled(deadline));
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
          // Cut short when the deadline's signal fires: at the hard stop, or when a sibling read
          // of the same export failed and the rest were cancelled.
          await this.sleep(50 * 2 ** attempt, deadline?.signal);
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

  /**
   * Strongly consistent, so a sensitivity raised a moment ago is already applied to masking. The
   * pointer is read every time; the revision it names comes from this instance's cache once it
   * has been read, found to be that version, and compiled (store/schema-revisions.ts). Undefined
   * only when no pointer exists; otherwise a revision that cannot be used throws
   * SchemaUnavailable (503), with a failed read as its cause.
   *
   * With it comes the active revision's lineage (lineage.ts), computed once per instance and
   * active revision from the older revisions, each read with an individual strongly consistent
   * GetItem under the same deadline. A failed read of one is SchemaUnavailable too, and is read
   * again by the next request; nothing read before it is read again.
   *
   * With a deadline, as getCurrent: the deadline's own ReadDeadline is thrown as it is. Without
   * one, the store sets its own (LINEAGE_STOP_MS), and running out of it is SchemaUnavailable.
   * Either way, time is checked before anything is returned, no schema and a warm cache's answer
   * included: an answer that comes after the deadline is not used, though what was read and
   * computed for it is kept for the next request.
   */
  async getActiveSchema(deadline?: Deadline): Promise<ReadSchema | undefined> {
    const own = deadline ? undefined : ownDeadline(this.clock, LINEAGE_STOP_MS);
    const within = deadline ?? own!.deadline;
    try {
      const active = await activeRevision(
        this.schemas,
        (key) => this.readControl(key, within),
        (err) => err instanceof ReadDeadline,
      );
      if (within.expired()) throw new ReadDeadline();
      if (!active) return undefined;
      let lineage: Lineage;
      try {
        lineage = await this.lineage.lineage(
          active.version,
          active.compiled,
          // Each read under the walk's round deadline: this one, cancelled early with its round.
          (n, roundDeadline) => this.olderRevision(n, roundDeadline),
          within,
        );
      } catch (err) {
        if (err instanceof ReadDeadline) throw err;
        throw new SchemaUnavailable({ cause: err });
      }
      if (within.expired()) throw new ReadDeadline();
      return { revision: active.version, compiled: active.compiled, lineage };
    } catch (err) {
      // The store's own deadline is not a caller's: the schema could not be read in time.
      if (own && err instanceof ReadDeadline) throw new SchemaUnavailable({ cause: err });
      throw err;
    } finally {
      own?.stop();
    }
  }

  /** One control item, strongly, under `deadline`. */
  private async readControl(key: { pk: string; sk: string }, deadline: Deadline) {
    if (deadline.expired()) throw new ReadDeadline();
    const r = await this.doc
      .send(
        new GetCommand({ TableName: this.control, Key: key, ConsistentRead: true }),
        cancelledBy(deadline),
      )
      .catch(cancelled(deadline));
    return r.Item as Record<string, unknown> | undefined;
  }

  /**
   * An older revision for the lineage walk: from this instance's revision cache, or read. A
   * revision read successfully and found missing, labelled with another version, or not
   * compiling is unknown history, which withholds rather than fails: revisions never change, so
   * reading it again would find the same. A failed read is thrown, never recorded.
   */
  private async olderRevision(n: number, deadline: Deadline): Promise<LineageRevision> {
    const cached = this.schemas.get(n);
    if (cached) return cached.compiled;
    const item = await this.readControl(controlKeys.schemaVersion(n), deadline);
    if (!item) return this.unknownHistory(n, 'missing');
    if (!isSchemaVersion(item.version) || item.version !== n)
      return this.unknownHistory(n, 'mislabelled');
    try {
      return compileSchema(item.document);
    } catch {
      // The compiler's message quotes the stored document: only the fixed reason is logged.
      return this.unknownHistory(n, 'does-not-compile');
    }
  }

  /**
   * Unknown history, logged once per revision and function instance, however often the revision
   * is read: a fixed warning with the revision's number and a reason code, never the stored item
   * or a compiler's text. Every field is treated as changed after it (lineage.ts), so this says
   * why old values are masked as ambiguous and every search is refused.
   */
  private unknownHistory(n: number, reason: UnusableRevision): 'unknown' {
    if (!this.unusable.has(n)) {
      this.unusable.add(n);
      this.log?.warn(
        'an older schema revision cannot be used; every field is treated as changed after it',
        { revision: n, reason },
      );
    }
    return 'unknown';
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
  /** Builds a finished export's gateway response (csvResponse by default); tests replace it. */
  respond?: typeof csvResponse;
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
        const audit = exportAudit(log, access.principal, ceiling);
        let exported: ExportResult;
        let sent: APIGatewayProxyResultV2 | undefined;
        try {
          exported = await exportAssets(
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
          // A file's gateway response is built inside this guard, so a failure building it is
          // recorded as a failed export, and the file is recorded as sent only once it is built.
          if ('filename' in exported)
            sent = toResult((deps.respond ?? csvResponse)(exported, requestId));
        } catch (err) {
          audit.failed(err);
          return toResult(
            problem(500, requestId, 'internal error; quote the request id when reporting it'),
          );
        }
        audit.finished(exported);
        if (sent) return sent;
        // The audit stays in the log; the caller gets the answer.
        result = { statusCode: exported.statusCode, body: exported.body };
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
      if (err instanceof SchemaUnavailable) {
        log.warn('active schema unavailable', failureFields(err.cause));
        return toResult(problem(503, requestId, SCHEMA_UNAVAILABLE_MESSAGE));
      }
      // A category and AWS's identifiers only: an error's text can quote the request or a value.
      logFailure(log, 'read request failed', err);
      return toResult(
        problem(500, requestId, 'internal error; quote the request id when reporting it'),
      );
    }
  };
}

/**
 * Who exported what, or tried to, is an audit event (requirements §13): names and counts only,
 * never a value. An authorized export logs `inventory.export.started` at once, then
 * `inventory.export.finished` with its status and reason for every outcome it handles: a file,
 * a refusal, the work budget (413), a storage timeout or the hard stop (503), or a failure
 * (500). A function killed before it answers leaves only the started line; a request the gateway
 * or the access check refuses is in the access log, not here. Each line records the clearance
 * the export ran under and the roles it came from (ADR-0012), so two people's different files
 * for the same request can be explained. The IAM path has no roles; it carries the
 * administrator's ceiling (`authority: iam`). The asset type and columns are recorded only as
 * names the schema defines (export.ts), never as the caller typed them.
 */
function exportAudit(log: Logger, principal: Principal, ceiling: Sensitivity) {
  const under = {
    clearance: ceiling,
    authority: principal.kind,
    roles: principal.kind === 'user' ? [...principal.roles].sort() : [],
  };
  log.info('audit', { action: 'inventory.export.started', ...under });
  return {
    finished(exported: ExportResult) {
      if ('filename' in exported) {
        log.info('audit', {
          action: 'inventory.export.finished',
          status: 200,
          reason: 'exported',
          assetType: exported.assetType,
          columns: exported.columns,
          header: exported.header,
          system: exported.system,
          rows: exported.rows,
          bytes: exported.body.length,
          ...under,
        });
        return;
      }
      const problems = (exported.body as { problems?: { path: string }[] }).problems;
      log.warn('audit', {
        action: 'inventory.export.finished',
        status: exported.statusCode,
        ...exported.audit,
        // Which parameter was refused: one of the fixed names type, columns, header or system.
        ...(problems ? { problems: problems.map((p) => p.path) } : {}),
        ...under,
      });
    },
    failed(err: unknown) {
      log.warn('audit', {
        action: 'inventory.export.finished',
        status: 500,
        reason: 'error',
        ...failureFields(err),
        ...under,
      });
    },
  };
}

/** A path parameter, percent-decoded; '' when it is absent or malformed, which no id matches. */
function decoded(raw: string | undefined): string {
  try {
    return decodeURIComponent(raw ?? '');
  } catch {
    return '';
  }
}

/**
 * The read and export functions' DynamoDB client: at most three attempts at a call, each with
 * bounded connection, request and socket times, as the processing sweeps use. With the request's
 * deadline on top, no call can run on past the function's own timeout.
 */
export function readDynamoClient(): DynamoDBClient {
  return new DynamoDBClient({ maxAttempts: 3, requestHandler: BOUNDED_REQUESTS });
}

function fromEnvironment() {
  const config = loadConfig();
  // A missing or malformed setting stops the function: every request gets a 500 (ADR-0012).
  const clearance = loadClearance();
  const inventory = process.env.MUSTER_INVENTORY_TABLE;
  if (!inventory) throw new Error('missing environment variable MUSTER_INVENTORY_TABLE');
  if (!config.peopleIssuer) throw new Error('missing environment variable MUSTER_PEOPLE_ISSUER');
  const doc = documentClient(readDynamoClient());
  const log = createLogger({ service: 'read' });
  return createHandler({
    store: new DynamoReadStore(
      doc,
      { inventory, control: config.controlTable, observations: config.observationsTable },
      pause,
      { log },
    ),
    access: { issuer: config.peopleIssuer, clientIds: config.peopleClientIds },
    clearance,
    log,
  });
}

let cached: ReturnType<typeof createHandler> | undefined;
export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  cached ??= fromEnvironment();
  return cached(event);
};
