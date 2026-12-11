/**
 * DynamoDB and S3 implementation of the processing store. Every write the pipeline makes is one
 * of the transactions ADR-0017 specifies; every read is strongly consistent. Items are measured
 * before they are written (section 0).
 */
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  GetCommand,
  QueryCommand,
  TransactGetCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { compileSchema, type CompiledSchema } from '@muster/shared';
import { controlKeys, observationKeys } from '../keys.js';
import { readBoundedObject } from '../store/bounded-object.js';
import { at, type EvidenceBucket } from '../store/evidence-bucket.js';
import { estimateItemBytes } from '../store/item-size.js';
import type { SourceRecord } from '../store/types.js';
import { gen12, processingKeys, VIEW_PARTS, type OccurrenceId, type ViewPart } from './keys.js';
import { ChangeLogCollision } from './change-log.js';
import type { Head, HolderRecord, PendingMarker, SourceView } from './model.js';
import type {
  DecisionArchiveItem,
  DecisionCommit,
  DecisionSnapshot,
  FrozenSchema,
  MergeCommit,
  ProcessingStore,
  RawObservationItem,
} from './ports.js';
import { isRevision, ValidationFailure } from './validate.js';
import { emptyView } from './views.js';

type TransactItem = NonNullable<
  ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']
>[number];

export interface ProcessingTables {
  observations: string;
  inventory: string;
  control: string;
  evidenceBucket: EvidenceBucket;
}

const ITEM_LIMIT = 400 * 1024;

export function measured<T extends Record<string, unknown>>(item: T): T {
  const bytes = estimateItemBytes(item);
  if (bytes > ITEM_LIMIT)
    throw new Error(`item ${String(item.pk)}/${String(item.sk)} is ${bytes} bytes`);
  return item;
}

const isCancel = (err: unknown) =>
  (err as { name?: string }).name === 'TransactionCanceledException';
const isConditionFailure = (err: unknown) =>
  (err as { name?: string }).name === 'ConditionalCheckFailedException';

function s3Status(err: unknown): { name?: string; status?: number } {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return { name: e.name, status: e.$metadata?.httpStatusCode };
}

/** One of a source view's three items, as the worker and the rebuild both write it. */
export function viewItem(assetId: string, view: SourceView, part: ViewPart, version: number) {
  const body =
    part === 'VALUES'
      ? { values: view.values }
      : part === 'ORIGINS'
        ? { origins: view.origins, ...(view.latest ? { latest: view.latest } : {}) }
        : { ...(view.artifacts ? { artifacts: view.artifacts } : {}) };
  return {
    ...processingKeys.view(assetId, view.sourceId, part),
    sourceId: view.sourceId,
    part,
    version,
    ...body,
  };
}

function toHead(item: Record<string, unknown>): Head {
  const sources = item.sources;
  return {
    assetId: String(item.assetId),
    assetType: String(item.assetType),
    headShard: String(item.headShard),
    sources: sources instanceof Set ? [...(sources as Set<string>)].sort() : [],
    assignGen: Number(item.assignGen ?? 0),
    foldedGen: Number(item.foldedGen ?? 0),
    viewsVersion: Number(item.viewsVersion ?? 0),
    mergeGen: Number(item.mergeGen ?? 0),
    ...(item.mergedState ? { mergedState: item.mergedState as Head['mergedState'] } : {}),
    ...(item.mergeBlocked ? { mergeBlocked: item.mergeBlocked as Head['mergeBlocked'] } : {}),
  };
}

export function toHolder(item: Record<string, unknown>): HolderRecord {
  return {
    assetId: String(item.assetId),
    raws: Array.isArray(item.raws) ? (item.raws as string[]) : [],
    ...(item.rawOverflow === true ? { rawOverflow: true as const } : {}),
    ...(typeof item.version === 'number' ? { version: item.version } : {}),
  };
}

export class DynamoProcessingStore implements ProcessingStore {
  private readonly schemas = new Map<string, FrozenSchema>();

  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly s3: S3Client,
    private readonly t: ProcessingTables,
    private readonly options: {
      /**
       * Bound each S3 read as a whole, every attempt and the body included (the to-do sweep).
       * Unset, reads are as the SDK's own settings allow.
       */
      objectReadTimeoutMs?: number;
    } = {},
  ) {}

  private readOptions() {
    const ms = this.options.objectReadTimeoutMs;
    return ms === undefined ? {} : { abortSignal: AbortSignal.timeout(ms) };
  }

  private async get(table: string, key: { pk: string; sk: string }) {
    // Only the key attributes: callers may pass a richer key object (the review key carries its
    // reviewId), and DynamoDB refuses a Key with anything else in it.
    const r = await this.doc.send(
      new GetCommand({ TableName: table, Key: { pk: key.pk, sk: key.sk }, ConsistentRead: true }),
    );
    return r.Item as Record<string, unknown> | undefined;
  }

  // ----- Resolution reads

  async getClaim(idPk: string) {
    const item = await this.get(this.t.inventory, processingKeys.claim(idPk));
    return item ? toHolder(item) : undefined;
  }

  async getGuard(idPk: string) {
    const item = await this.get(this.t.inventory, processingKeys.guard(idPk));
    return Number(item?.generation ?? 0);
  }

  async probeHolders(idPk: string, limit: number) {
    // One page: a lookup holds at most eight raw spellings of up to 256 bytes (about 3.2 KB with
    // its key), so 26 fit in 1 MB (section 0). A page that still ends early is treated as truncated.
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.t.inventory,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :a)',
        ExpressionAttributeValues: { ':pk': idPk, ':a': 'ASSET#' },
        Limit: limit,
        ConsistentRead: true,
      }),
    );
    const holders = (r.Items ?? []).map((i) => toHolder(i as Record<string, unknown>));
    // A page cut short by size, not by the limit, is still incomplete: pad it to look truncated.
    if (r.LastEvaluatedKey && holders.length < limit)
      while (holders.length < limit) holders.push({ assetId: '', raws: [] });
    return holders;
  }

  async getLookup(idPk: string, assetId: string) {
    const item = await this.get(this.t.inventory, processingKeys.lookup(idPk, assetId));
    return item ? toHolder(item) : undefined;
  }

  async getHead(assetId: string) {
    const item = await this.get(this.t.inventory, processingKeys.head(assetId));
    return item ? toHead(item) : undefined;
  }

  // ----- Occurrences and schema

  async getObservationItem(o: OccurrenceId): Promise<RawObservationItem | undefined> {
    return this.get(this.t.observations, observationKeys.observation(o.sourceId, o.observationId));
  }

  async getSchemaRevision(revision: string): Promise<FrozenSchema | undefined> {
    const cached = this.schemas.get(revision);
    if (cached) return cached;
    if (!isRevision(revision)) return undefined;
    // Revisions are immutable, so a worker may cache them (section 4).
    const item = await this.get(this.t.control, controlKeys.schemaVersion(Number(revision)));
    if (!item) return undefined;
    // A stored revision that no longer compiles is damage, not a passing failure: retrying cannot
    // help, so it stops the work item for an operator. The compiler's message quotes the document.
    let compiled: CompiledSchema;
    try {
      compiled = compileSchema(item.document);
    } catch {
      throw new ValidationFailure(`schema revision ${revision} does not compile`);
    }
    const document = item.document as { schemaVersion?: unknown };
    const frozen: FrozenSchema = {
      revision,
      schemaVersion: String(document.schemaVersion),
      compiled,
    };
    this.schemas.set(revision, frozen);
    return frozen;
  }

  // ----- The decision transaction (section 3)

  async commitDecision(c: DecisionCommit): Promise<'committed' | 'cancelled'> {
    const { occurrence: o, decision: d } = c;
    const now = d.decidedAt;
    const items: TransactItem[] = [
      {
        Delete: {
          TableName: this.t.observations,
          Key: observationKeys.todo(o.sourceId, o.observationId, o.instance),
          ConditionExpression: 'attribute_exists(pk)',
        },
      },
      {
        Put: {
          TableName: this.t.observations,
          Item: measured({
            ...processingKeys.decision(o),
            receivedAt: d.receivedAt,
            archivePending: c.archiveShard,
            decision: d,
          }),
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      },
    ];
    const inv = this.t.inventory;
    if (c.assigned) {
      const a = c.assigned;
      const gen = a.readAssignGen + 1;
      if (a.newAsset) {
        items.push({
          Put: {
            TableName: inv,
            Item: {
              ...processingKeys.head(a.assetId),
              assetId: a.assetId,
              assetType: a.assetType,
              headShard: a.headShard,
              sources: new Set([o.sourceId]),
              assignGen: 1,
              foldedGen: 0,
              viewsVersion: 0,
              mergeGen: 0,
              projectPendingShard: a.projectPendingShard,
              projectPendingAt: now,
            },
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        });
        items.push({
          Put: {
            TableName: inv,
            Item: { ...processingKeys.typeListing(a.assetType, a.assetId), assetId: a.assetId },
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        });
      } else {
        items.push({
          Update: {
            TableName: inv,
            Key: processingKeys.head(a.assetId),
            UpdateExpression:
              'SET assignGen = :g1, projectPendingShard = :q, projectPendingAt = if_not_exists(projectPendingAt, :now)' +
              (a.sourceIsNew ? ' ADD sources :s' : ''),
            ConditionExpression: 'assignGen = :g',
            ExpressionAttributeValues: {
              ':g': a.readAssignGen,
              ':g1': gen,
              ':q': a.projectPendingShard,
              ':now': now,
              ...(a.sourceIsNew ? { ':s': new Set([o.sourceId]) } : {}),
            },
          },
        });
      }
      const ref = {
        sourceId: o.sourceId,
        observationId: o.observationId,
        instance: o.instance,
        receivedAt: d.receivedAt,
        observedAt: d.observedAt,
      };
      items.push({
        Put: {
          TableName: inv,
          Item: { pk: `ASSET#${a.assetId}`, sk: a.ledgerSk, gen, occurrence: ref },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      });
      items.push({
        Put: {
          TableName: inv,
          Item: {
            ...processingKeys.pending(a.assetId, gen),
            gen,
            sourceId: o.sourceId,
            ledgerSk: a.ledgerSk,
            occurrence: ref,
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      });
      for (const cl of a.claims) {
        const key = processingKeys.claim(cl.idPk);
        if (cl.action === 'put') {
          items.push({
            Put: {
              TableName: inv,
              Item: measured({
                ...key,
                assetId: a.assetId,
                version: 1,
                raws: cl.raws,
                ...(cl.rawOverflow ? { rawOverflow: true } : {}),
              }),
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          });
        } else if (cl.action === 'update') {
          items.push({
            Update: {
              TableName: inv,
              Key: key,
              UpdateExpression: `SET raws = :r, version = :v1${cl.rawOverflow ? ', rawOverflow = :t' : ''}`,
              ConditionExpression: 'assetId = :a AND version = :v',
              ExpressionAttributeValues: {
                ':r': cl.raws,
                ':v': cl.readVersion,
                ':v1': (cl.readVersion ?? 0) + 1,
                ':a': a.assetId,
                ...(cl.rawOverflow ? { ':t': true } : {}),
              },
            },
          });
        } else {
          items.push({
            ConditionCheck: {
              TableName: inv,
              Key: key,
              ConditionExpression: 'assetId = :a AND version = :v',
              ExpressionAttributeValues: { ':a': a.assetId, ':v': cl.readVersion },
            },
          });
        }
      }
      for (const lk of a.lookups) {
        const key = processingKeys.lookup(lk.idPk, a.assetId);
        if (lk.action === 'put') {
          items.push({
            Put: {
              TableName: inv,
              Item: measured({
                ...key,
                assetId: a.assetId,
                raws: lk.raws,
                ...(lk.rawOverflow ? { rawOverflow: true } : {}),
              }),
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          });
        } else if (lk.action === 'update') {
          items.push({
            Update: {
              TableName: inv,
              Key: key,
              UpdateExpression: `SET raws = :r${lk.rawOverflow ? ', rawOverflow = :t' : ''}`,
              ConditionExpression: 'attribute_exists(pk)',
              ExpressionAttributeValues: {
                ':r': lk.raws,
                ...(lk.rawOverflow ? { ':t': true } : {}),
              },
            },
          });
        }
        if (lk.guard !== 'none')
          items.push(this.guardItem(lk.idPk, lk.guardRead, lk.guard === 'bump'));
      }
    }
    if (c.parked) {
      const p = c.parked;
      items.push({
        Put: {
          TableName: this.t.control,
          Item: measured({
            pk: p.review.pk,
            sk: p.review.sk,
            kind: 'review',
            reviewId: p.review.reviewId,
            status: 'open',
            createdAt: now,
            updatedAt: now,
            occurrence: {
              sourceId: o.sourceId,
              observationId: o.observationId,
              instance: o.instance,
              receivedAt: d.receivedAt,
            },
            ...(d.kind === 'parked' ? { parked: d.parked } : {}),
          }),
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      });
      for (const g of p.guardChecks) items.push(this.guardItem(g.idPk, g.generation, false));
      for (const cl of p.claimChecks) {
        items.push({
          ConditionCheck: {
            TableName: inv,
            Key: processingKeys.claim(cl.idPk),
            ...(cl.version === undefined
              ? { ConditionExpression: 'attribute_not_exists(pk)' }
              : {
                  ConditionExpression: 'version = :v',
                  ExpressionAttributeValues: { ':v': cl.version },
                }),
          },
        });
      }
      for (const h of p.headChecks) {
        items.push({
          ConditionCheck: {
            TableName: inv,
            Key: processingKeys.head(h.assetId),
            ConditionExpression: 'assignGen = :g',
            ExpressionAttributeValues: { ':g': h.assignGen },
          },
        });
      }
    }
    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: items }));
      return 'committed';
    } catch (err) {
      if (isCancel(err)) return 'cancelled';
      throw err;
    }
  }

  /** A guard bump (`generation + 1`) or check, conditioned on the generation read. */
  private guardItem(idPk: string, read: number, bump: boolean): TransactItem {
    const key = processingKeys.guard(idPk);
    const cond =
      read === 0
        ? { ConditionExpression: 'attribute_not_exists(pk)' }
        : { ConditionExpression: 'generation = :g', ExpressionAttributeValues: { ':g': read } };
    if (!bump) return { ConditionCheck: { TableName: this.t.inventory, Key: key, ...cond } };
    return {
      Update: {
        TableName: this.t.inventory,
        Key: key,
        UpdateExpression: 'SET generation = :g1',
        ConditionExpression: cond.ConditionExpression,
        ExpressionAttributeValues: { ...(cond.ExpressionAttributeValues ?? {}), ':g1': read + 1 },
      },
    };
  }

  async snapshot(o: OccurrenceId): Promise<DecisionSnapshot> {
    const r = await this.doc.send(
      new TransactGetCommand({
        TransactItems: [
          { Get: { TableName: this.t.observations, Key: processingKeys.decision(o) } },
          {
            Get: {
              TableName: this.t.observations,
              Key: observationKeys.todo(o.sourceId, o.observationId, o.instance),
            },
          },
        ],
      }),
    );
    const [dec, todo] = r.Responses ?? [];
    const todoReceivedAt = (todo?.Item as { receivedAt?: unknown } | undefined)?.receivedAt;
    return {
      ...(dec?.Item ? { decision: (dec.Item as { decision?: unknown }).decision ?? null } : {}),
      todo: !!todo?.Item,
      ...(typeof todoReceivedAt === 'string' ? { todoReceivedAt } : {}),
    };
  }

  async reviewExists(key: { pk: string; sk: string }) {
    return !!(await this.get(this.t.control, key));
  }

  async deleteTodoGivenDecision(o: OccurrenceId): Promise<'deleted' | 'cancelled'> {
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: this.t.observations,
                Key: processingKeys.decision(o),
                ConditionExpression: 'attribute_exists(pk)',
              },
            },
            {
              Delete: {
                TableName: this.t.observations,
                Key: observationKeys.todo(o.sourceId, o.observationId, o.instance),
                ConditionExpression: 'attribute_exists(pk)',
              },
            },
          ],
        }),
      );
      return 'deleted';
    } catch (err) {
      if (isCancel(err)) return 'cancelled';
      throw err;
    }
  }

  // ----- Decision archive (section 10)

  async putDecisionObject(key: string, body: string) {
    try {
      await this.s3.send(
        new PutObjectCommand({
          ...at(this.t.evidenceBucket),
          Key: key,
          Body: body,
          ContentType: 'application/json',
          IfNoneMatch: '*',
        }),
      );
      return 'written' as const;
    } catch (err) {
      const { name, status } = s3Status(err);
      if (name === 'PreconditionFailed' || status === 412) return 'exists' as const;
      if (name === 'ConditionalRequestConflict' || status === 409) return 'conflict' as const;
      if (name === 'AccessDenied' || status === 403) return 'forbidden' as const;
      throw err;
    }
  }

  readObject(key: string) {
    return readBoundedObject(this.s3, this.t.evidenceBucket, key, this.options.objectReadTimeoutMs);
  }

  async readDecisionObject(key: string) {
    try {
      const r = await this.s3.send(
        new GetObjectCommand({ ...at(this.t.evidenceBucket), Key: key }),
        this.readOptions(),
      );
      const bytes = (await r.Body?.transformToByteArray()) ?? new Uint8Array();
      try {
        return {
          kind: 'found' as const,
          body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
        };
      } catch {
        // Malformed UTF-8 can never equal the canonical decision.
        return { kind: 'found' as const, body: '' };
      }
    } catch (err) {
      const { name, status } = s3Status(err);
      if (name === 'NoSuchKey' || status === 404) return { kind: 'missing' as const };
      if (name === 'AccessDenied' || status === 403) return { kind: 'forbidden' as const };
      throw err;
    }
  }

  async markDecisionArchived(o: OccurrenceId, shard: string, hotUntil: number, archivedAt: string) {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.t.observations,
          Key: processingKeys.decision(o),
          UpdateExpression: 'SET #ttl = :h, #at = :now REMOVE #pending',
          ConditionExpression:
            'attribute_exists(#pk) AND attribute_not_exists(#at) AND #pending = :shard',
          ExpressionAttributeNames: {
            '#ttl': 'ttl',
            '#at': 'archivedAt',
            '#pending': 'archivePending',
            '#pk': 'pk',
          },
          ExpressionAttributeValues: { ':h': hotUntil, ':now': archivedAt, ':shard': shard },
          ReturnValues: 'NONE',
        }),
      );
      return 'marked' as const;
    } catch (err) {
      if (isConditionFailure(err)) return 'conditionFailed' as const;
      throw err;
    }
  }

  async decisionArchived(o: OccurrenceId) {
    const item = await this.get(this.t.observations, processingKeys.decision(o));
    return typeof item?.archivedAt === 'string';
  }

  async getDecisionForArchive(o: OccurrenceId): Promise<DecisionArchiveItem | undefined> {
    const item = await this.get(this.t.observations, processingKeys.decision(o));
    if (!item) return undefined;
    return {
      decision: item.decision,
      ...(typeof item.archivePending === 'string' ? { archivePending: item.archivePending } : {}),
      ...(typeof item.archivedAt === 'string' ? { archivedAt: item.archivedAt } : {}),
    };
  }

  // ----- Projection sweep (section 12)

  async projectionPending(assetId: string) {
    const item = await this.get(this.t.inventory, processingKeys.head(assetId));
    if (!item) return 'absent' as const;
    return typeof item.projectPendingAt === 'string' ? ('pending' as const) : ('clear' as const);
  }

  // ----- Fold (section 6)

  async queryPending(assetId: string, fromGen: number, toGen: number): Promise<PendingMarker[]> {
    const out: PendingMarker[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const r = await this.doc.send(
        new QueryCommand({
          TableName: this.t.inventory,
          KeyConditionExpression: 'pk = :pk AND sk BETWEEN :a AND :b',
          ExpressionAttributeValues: {
            ':pk': `PENDING#${assetId}`,
            ':a': gen12(fromGen),
            ':b': gen12(toGen),
          },
          ConsistentRead: true,
          ...(cursor ? { ExclusiveStartKey: cursor } : {}),
        }),
      );
      for (const i of r.Items ?? []) {
        const m = i as { gen: number; sourceId: string; occurrence: PendingMarker['occurrence'] };
        out.push({ gen: Number(m.gen), sourceId: m.sourceId, occurrence: m.occurrence });
      }
      cursor = r.LastEvaluatedKey;
    } while (cursor);
    return out;
  }

  private viewFromItems(sourceId: string, items: Record<string, unknown>[]): SourceView {
    const view = emptyView(sourceId);
    for (const it of items) {
      const part = String(it.part) as ViewPart;
      const version = Number(it.version ?? 0);
      if (part === 'VALUES') {
        view.values = (it.values as SourceView['values']) ?? {};
        view.versions.VALUES = version;
      } else if (part === 'ORIGINS') {
        view.origins = (it.origins as SourceView['origins']) ?? {};
        if (typeof it.latest === 'string') view.latest = it.latest;
        view.versions.ORIGINS = version;
      } else if (part === 'ARTIFACTS') {
        if (it.artifacts) view.artifacts = it.artifacts as SourceView['artifacts'];
        view.versions.ARTIFACTS = version;
      }
    }
    return view;
  }

  async getView(assetId: string, sourceId: string): Promise<SourceView> {
    // One atomic read of the three items, so a fold never mixes items from two different writes.
    const r = await this.doc.send(
      new TransactGetCommand({
        TransactItems: VIEW_PARTS.map((part) => ({
          Get: { TableName: this.t.inventory, Key: processingKeys.view(assetId, sourceId, part) },
        })),
      }),
    );
    const items = (r.Responses ?? [])
      .map((x) => x?.Item as Record<string, unknown> | undefined)
      .filter((x): x is Record<string, unknown> => !!x);
    return this.viewFromItems(sourceId, items);
  }

  async writeView(assetId: string, view: SourceView, folded: number) {
    // All three items, each on the version read, so the view is replaced as a whole or not at all:
    // a concurrent folder that changed any item makes this write lose, never half-apply.
    const items: TransactItem[] = VIEW_PARTS.map((part) => {
      const read = view.versions[part];
      return {
        Put: {
          TableName: this.t.inventory,
          Item: measured(viewItem(assetId, view, part, read + 1)),
          ...(read === 0
            ? { ConditionExpression: 'attribute_not_exists(pk)' }
            : { ConditionExpression: 'version = :v', ExpressionAttributeValues: { ':v': read } }),
        },
      };
    });
    items.push({
      Update: {
        TableName: this.t.inventory,
        Key: processingKeys.head(assetId),
        UpdateExpression: 'ADD viewsVersion :one',
        ConditionExpression: 'foldedGen = :f',
        ExpressionAttributeValues: { ':one': 1, ':f': folded },
      },
    });
    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: items }));
      return 'ok' as const;
    } catch (err) {
      if (isCancel(err)) return 'conflict' as const;
      throw err;
    }
  }

  async advanceFolded(assetId: string, from: number, to: number) {
    // A transaction of one: every head write is transactional, so the role needs no standalone
    // write on ASSET# (section 11).
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.t.inventory,
                Key: processingKeys.head(assetId),
                UpdateExpression: 'SET foldedGen = :to',
                ConditionExpression: 'foldedGen = :from AND assignGen >= :to',
                ExpressionAttributeValues: { ':from': from, ':to': to },
              },
            },
          ],
        }),
      );
      return 'ok' as const;
    } catch (err) {
      if (isCancel(err)) return 'conflict' as const;
      throw err;
    }
  }

  async deleteMarkers(assetId: string, gens: number[]) {
    const sorted = [...gens].sort((a, b) => a - b);
    // One head check covers up to 99 markers (section 6).
    for (let i = 0; i < sorted.length; i += 99) {
      const chunk = sorted.slice(i, i + 99);
      try {
        await this.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: this.t.inventory,
                  Key: processingKeys.head(assetId),
                  ConditionExpression: 'foldedGen >= :g',
                  ExpressionAttributeValues: { ':g': chunk.at(-1) },
                },
              },
              ...chunk.map((g) => ({
                Delete: { TableName: this.t.inventory, Key: processingKeys.pending(assetId, g) },
              })),
            ],
          }),
        );
      } catch (err) {
        // A lost clean-up only leaves markers behind a folded head; the next fold skips them.
        if (!isCancel(err)) throw err;
      }
    }
  }

  // ----- Merge (section 6)

  async getAllViews(assetId: string, beforeNextPage?: () => void): Promise<SourceView[]> {
    const bySource = new Map<string, Record<string, unknown>[]>();
    let cursor: Record<string, unknown> | undefined;
    do {
      if (cursor) beforeNextPage?.();
      const r = await this.doc.send(
        new QueryCommand({
          TableName: this.t.inventory,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :s)',
          ExpressionAttributeValues: { ':pk': `ASSET#${assetId}`, ':s': 'SRC#' },
          ConsistentRead: true,
          ...(cursor ? { ExclusiveStartKey: cursor } : {}),
        }),
      );
      for (const i of r.Items ?? []) {
        const it = i as Record<string, unknown>;
        const s = String(it.sourceId);
        bySource.set(s, [...(bySource.get(s) ?? []), it]);
      }
      cursor = r.LastEvaluatedKey;
    } while (cursor);
    return [...bySource.entries()].map(([s, items]) => this.viewFromItems(s, items));
  }

  async getPointers() {
    const schema = await this.get(this.t.control, controlKeys.schemaActive());
    const registry = await this.get(this.t.control, controlKeys.registry());
    if (!schema || !registry) return undefined;
    return { schemaRevision: String(schema.version), registryVersion: String(registry.version) };
  }

  async getRegistration(
    sourceId: string,
    registryVersion: string,
  ): Promise<SourceRecord | undefined> {
    const pk = controlKeys.source(sourceId).pk;
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.t.control,
        KeyConditionExpression: 'pk = :pk AND sk BETWEEN :a AND :b',
        ExpressionAttributeValues: { ':pk': pk, ':a': 'V#', ':b': `V#${registryVersion}` },
        ScanIndexForward: false,
        Limit: 1,
        ConsistentRead: true,
      }),
    );
    const item = r.Items?.[0] as { record?: SourceRecord } | undefined;
    return item?.record;
  }

  async getCurrent(assetId: string) {
    return this.get(this.t.inventory, processingKeys.current(assetId));
  }

  async commitMerge(m: MergeCommit) {
    const items: TransactItem[] = [
      {
        Update: {
          TableName: this.t.inventory,
          Key: processingKeys.head(m.assetId),
          UpdateExpression: m.blocked
            ? 'SET mergeGen = :m1, mergedState = :st, mergeBlocked = :st REMOVE projectPendingShard, projectPendingAt'
            : 'SET mergeGen = :m1, mergedState = :st REMOVE mergeBlocked, projectPendingShard, projectPendingAt',
          ConditionExpression:
            'mergeGen = :m AND viewsVersion = :v AND assignGen = :g AND foldedGen = :g',
          ExpressionAttributeValues: {
            ':m': m.read.mergeGen,
            ':m1': m.read.mergeGen + 1,
            ':v': m.read.viewsVersion,
            ':g': m.read.assignGen,
            ':st': m.state,
          },
        },
      },
      {
        Put: {
          TableName: this.t.inventory,
          Item: measured({ ...processingKeys.current(m.assetId), ...m.current }),
        },
      },
      {
        ConditionCheck: {
          TableName: this.t.control,
          Key: controlKeys.schemaActive(),
          ConditionExpression: 'version = :r',
          ExpressionAttributeValues: { ':r': Number(m.pointers.schemaRevision) },
        },
      },
      {
        ConditionCheck: {
          TableName: this.t.control,
          Key: controlKeys.registry(),
          ConditionExpression: 'version = :reg',
          ExpressionAttributeValues: { ':reg': m.pointers.registryVersion },
        },
      },
      ...m.index.delete.map((key): TransactItem => ({
        Delete: { TableName: this.t.inventory, Key: key },
      })),
      ...m.index.put.map((item): TransactItem => ({
        Put: { TableName: this.t.inventory, Item: item },
      })),
    ];
    // The change-log parts last, each only where its key is absent: history is never rewritten.
    const firstChange = items.length;
    for (const part of m.changes)
      items.push({
        Put: {
          TableName: this.t.inventory,
          Item: measured(part),
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      });
    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: items }));
      return 'ok' as const;
    } catch (err) {
      if (!isCancel(err)) throw err;
      // The head's conditions held but an entry already exists at the generation it commits:
      // corruption, not a race. Retrying would only fail the same way.
      const codes = (
        (err as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []
      ).map((r) => r.Code);
      if (codes[0] === 'None' && codes.slice(firstChange).includes('ConditionalCheckFailed'))
        throw new ChangeLogCollision(m.assetId, m.read.mergeGen + 1);
      return 'conflict' as const;
    }
  }
}
