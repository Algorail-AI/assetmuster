import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_PENDING_INDEX,
  DynamoArchiveStore,
  DynamoObservationStore,
  DynamoSweepCheckpoints,
  SWEEP_PARTITION,
} from '../src/store/dynamo.js';
import { todoShard } from '../src/archive/shard.js';
import { S3ArchiveEvidence } from '../src/store/evidence.js';
import { evidenceBucket } from '../src/store/evidence-bucket.js';

const B = evidenceBucket('b', '111111111111');
import { observationItem } from '../src/store/observation-item.js';
import { observation } from './archive-fakes.js';

type Cmd = GetCommand | PutCommand | QueryCommand | ScanCommand | UpdateCommand;

/** A document client that records commands and answers from a script. */
function stubDoc(answer: (cmd: Cmd, n: number) => unknown = () => ({})) {
  const sent: Cmd[] = [];
  const doc = {
    async send(cmd: Cmd) {
      sent.push(cmd);
      const r = answer(cmd, sent.length - 1);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { doc: doc as unknown as DynamoDBDocumentClient, sent };
}

const conditionFailed = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

/** Every attribute name an expression touches, as IAM's dynamodb:Attributes would see them. */
const namesIn = (cmd: UpdateCommand) =>
  Object.values(cmd.input.ExpressionAttributeNames ?? {}).sort();

const KEY = { pk: 'SRC#example-cmdb', sk: 'OBS#obs-0001' };
const HOUSEKEEPING = ['archivePending', 'archivedAt', 'instance', 'pk', 'sk', 'ttl'];

describe('DynamoObservationStore (ADR-0017 ingest shape)', () => {
  const housekeeping = {
    instance: '01J0000000000000000000000A',
    archivePending: 'P07',
    hotUntil: 1_800_000_000,
  };

  it('writes the observation and its to-do in one transaction, both conditional, no ttl', async () => {
    const { doc, sent } = stubDoc();
    const o = observation(1);
    expect(await new DynamoObservationStore(doc, 'obs').putObservation(o, housekeeping)).toBe(
      'created',
    );
    expect(sent).toHaveLength(1);
    const items = (sent[0] as unknown as TransactWriteCommand).input.TransactItems!;
    expect(items).toHaveLength(2);
    const obsPut = items[0]!.Put!;
    expect(obsPut.TableName).toBe('obs');
    expect(obsPut.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(obsPut.Item).not.toHaveProperty('ttl');
    expect(obsPut.Item).toMatchObject({
      pk: 'SRC#example-cmdb',
      sk: 'OBS#obs-0001',
      instance: '01J0000000000000000000000A',
      archivePending: 'P07',
      hotUntil: 1_800_000_000,
      observation: o,
    });
    // Exactly the item ingestion's size check measured: one builder for both.
    expect(obsPut.Item).toEqual(observationItem(o, housekeeping));
    const todo = items[1]!.Put!;
    expect(todo.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(todo.Item).toEqual({
      pk: 'TODO#example-cmdb#obs-0001',
      sk: '01J0000000000000000000000A',
      receivedAt: o.receivedAt,
      archivePending: todoShard('example-cmdb', 'obs-0001', '01J0000000000000000000000A'),
    });
    expect(String(todo.Item!.archivePending)).toMatch(/^T\d\d$/);
  });

  it("reports a duplicate only when the observation's own condition failed", async () => {
    const cancelled = (codes: string[]) =>
      Object.assign(new Error('Transaction cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: codes.map((Code) => ({ Code })),
      });
    const store = (err: Error) => new DynamoObservationStore(stubDoc(() => err).doc, 'obs');
    expect(
      await store(cancelled(['ConditionalCheckFailed', 'None'])).putObservation(
        observation(1),
        housekeeping,
      ),
    ).toBe('duplicate');
    await expect(
      store(cancelled(['None', 'ConditionalCheckFailed'])).putObservation(
        observation(1),
        housekeeping,
      ),
    ).rejects.toThrow('cancelled');
    await expect(
      store(cancelled(['ThrottlingError', 'None'])).putObservation(observation(1), housekeeping),
    ).rejects.toThrow('cancelled');
    await expect(
      store(new Error('boom')).putObservation(observation(1), housekeeping),
    ).rejects.toThrow('boom');
  });

  it('reads back the stored occurrence strongly, with instance and hotUntil', async () => {
    const o = observation(1);
    const { doc, sent } = stubDoc(() => ({
      Item: { observation: o, receivedAt: o.receivedAt, ...housekeeping },
    }));
    expect(
      await new DynamoObservationStore(doc, 'obs').getObservation('example-cmdb', 'obs-0001'),
    ).toEqual({
      observation: o,
      receivedAt: o.receivedAt,
      instance: housekeeping.instance,
      hotUntil: housekeeping.hotUntil,
    });
    expect((sent[0] as GetCommand).input.ConsistentRead).toBe(true);
    const missing = stubDoc(() => ({}));
    expect(
      await new DynamoObservationStore(missing.doc, 'obs').getObservation('s', 'o'),
    ).toBeUndefined();
  });
});

describe('DynamoArchiveStore', () => {
  it('reads strongly consistently and returns only what the archiver needs', async () => {
    const o = observation(1);
    const { doc, sent } = stubDoc(() => ({
      Item: { ...KEY, receivedAt: o.receivedAt, observation: o, instance: 'I1', ttl: 5 },
    }));
    const store = new DynamoArchiveStore(doc, 'obs');
    expect(await store.getForArchive(KEY)).toEqual({
      key: KEY,
      receivedAt: o.receivedAt,
      observation: o,
      instance: 'I1',
    });
    expect((sent[0] as GetCommand).input.ConsistentRead).toBe(true);
    expect(await new DynamoArchiveStore(stubDoc(() => ({})).doc, 'obs').getForArchive(KEY)).toBe(
      undefined,
    );
  });

  it('marks archived with exactly the permitted update, touching only housekeeping attributes', async () => {
    const { doc, sent } = stubDoc();
    expect(await new DynamoArchiveStore(doc, 'obs').markArchived(KEY, 'I1', 123, 'now')).toBe(
      'marked',
    );
    const cmd = sent[0] as UpdateCommand;
    expect(cmd.input.UpdateExpression).toBe(
      'SET #ttl = :expiry, #archivedAt = :now REMOVE #pending',
    );
    expect(cmd.input.ConditionExpression).toBe(
      'attribute_exists(#pk) AND #instance = :instance AND attribute_not_exists(#archivedAt)',
    );
    expect(cmd.input.ReturnValues).toBe('NONE');
    expect(namesIn(cmd).every((n) => HOUSEKEEPING.includes(n))).toBe(true);
    expect(cmd.input.ExpressionAttributeValues).toEqual({
      ':expiry': 123,
      ':now': 'now',
      ':instance': 'I1',
    });
  });

  it('reports a failed condition, and rethrows anything else', async () => {
    const store = (e: Error) => new DynamoArchiveStore(stubDoc(() => e).doc, 'obs');
    expect(await store(conditionFailed()).markArchived(KEY, 'I', 1, 'n')).toBe('conditionFailed');
    await expect(store(new Error('throttled')).markArchived(KEY, 'I', 1, 'n')).rejects.toThrow(
      'throttled',
    );
  });

  it('pages pending entries of one shard below the cutoff from the sparse index', async () => {
    const { doc, sent } = stubDoc(() => ({
      Items: [{ ...KEY, receivedAt: 't1', archivePending: 'P01', instance: 'I1' }],
      LastEvaluatedKey: { pk: 'x' },
    }));
    const page = await new DynamoArchiveStore(doc, 'obs').listPending('P01', 'cut', 50, {
      pk: 'start',
    });
    expect(page).toEqual({
      entries: [{ key: KEY, receivedAt: 't1', instance: 'I1' }],
      next: { pk: 'x' },
    });
    const q = (sent[0] as QueryCommand).input;
    expect(q.IndexName).toBe(ARCHIVE_PENDING_INDEX);
    expect(q.KeyConditionExpression).toBe('#pending = :shard AND #receivedAt < :cutoff');
    expect(q.ExpressionAttributeValues).toEqual({ ':shard': 'P01', ':cutoff': 'cut' });
    expect(q.Limit).toBe(50);
    expect(q.ExclusiveStartKey).toEqual({ pk: 'start' });

    const empty = await new DynamoArchiveStore(stubDoc(() => ({})).doc, 'obs').listPending(
      'P01',
      'cut',
      50,
    );
    expect(empty).toEqual({ entries: [] });
  });

  it('builds a start key that resumes just after an entry (index keys plus table keys)', () => {
    const store = new DynamoArchiveStore(stubDoc().doc, 'obs');
    expect(store.resumeAfter('P04', { key: KEY, receivedAt: 't9' })).toEqual({
      archivePending: 'P04',
      receivedAt: 't9',
      pk: KEY.pk,
      sk: KEY.sk,
    });
  });

  it('finds the oldest pending entry and counts the backlog across pages', async () => {
    const oldest = stubDoc(() => ({ Items: [{ receivedAt: 't0' }] }));
    expect(await new DynamoArchiveStore(oldest.doc, 'obs').oldestPending('P02')).toBe('t0');
    expect((oldest.sent[0] as QueryCommand).input).toMatchObject({
      ScanIndexForward: true,
      Limit: 1,
    });
    expect(
      await new DynamoArchiveStore(stubDoc(() => ({ Items: [] })).doc, 'obs').oldestPending('P02'),
    ).toBeUndefined();

    const counted = stubDoc((_c, n) =>
      n === 0 ? { Count: 3, LastEvaluatedKey: { k: 1 } } : { Count: 2 },
    );
    expect(await new DynamoArchiveStore(counted.doc, 'obs').countPending('P02')).toEqual({
      count: 5,
      complete: true,
    });
    expect((counted.sent[1] as QueryCommand).input).toMatchObject({
      Select: 'COUNT',
      ExclusiveStartKey: { k: 1 },
    });
  });
});

describe('DynamoArchiveStore count time limit', () => {
  it('stops counting at the time limit and says the count is partial', async () => {
    const pages = stubDoc(() => ({ Count: 4, LastEvaluatedKey: { k: 1 } }));
    const store = new DynamoArchiveStore(pages.doc, 'obs');
    expect(await store.countPending('P02', Date.now() - 1)).toEqual({ count: 0, complete: false });
    expect(pages.sent).toHaveLength(0);
  });
});

describe('DynamoSweepCheckpoints', () => {
  it('keeps one checkpoint per shard under the sweep partition', async () => {
    const { doc, sent } = stubDoc((cmd) =>
      cmd instanceof GetCommand ? { Item: { checkpoint: { lastRunAt: 't' } } } : {},
    );
    const store = new DynamoSweepCheckpoints(doc, 'control');
    await store.putCheckpoint('P03', { lastRunAt: 't' });
    expect(await store.getCheckpoint('P03')).toEqual({ lastRunAt: 't' });
    expect((sent[0] as PutCommand).input.Item).toEqual({
      pk: SWEEP_PARTITION,
      sk: 'SHARD#P03',
      checkpoint: { lastRunAt: 't' },
    });
    expect((sent[1] as GetCommand).input.Key).toEqual({ pk: SWEEP_PARTITION, sk: 'SHARD#P03' });
  });

  it("keeps the next run's starting shard under the same partition", async () => {
    const { doc, sent } = stubDoc((cmd) =>
      cmd instanceof GetCommand ? { Item: { startShard: 5 } } : {},
    );
    const store = new DynamoSweepCheckpoints(doc, 'control');
    expect(await store.getStartShard()).toBe(5);
    await store.putStartShard(7);
    expect((sent[1] as PutCommand).input.Item).toEqual({
      pk: SWEEP_PARTITION,
      sk: 'ROTATION',
      startShard: 7,
    });
    const blank = new DynamoSweepCheckpoints(stubDoc(() => ({})).doc, 'control');
    expect(await blank.getStartShard()).toBe(0);
    const junk = new DynamoSweepCheckpoints(
      stubDoc(() => ({ Item: { startShard: 'x' } })).doc,
      'c',
    );
    expect(await junk.getStartShard()).toBe(0);
  });

  it("keeps another sweep's checkpoints under its own partition, read strongly when asked", async () => {
    const { doc, sent } = stubDoc(() => ({}));
    const store = new DynamoSweepCheckpoints(doc, 'control', 'SWEEP#process-todo', true);
    await store.getCheckpoint('T03');
    await store.getStartShard();
    await store.putCheckpoint('T03', { lastRunAt: 't', retry: [{ pk: 'TODO#a#b', sk: 'i' }] });
    await store.putStartShard(2);
    expect((sent[0] as GetCommand).input).toEqual({
      TableName: 'control',
      Key: { pk: 'SWEEP#process-todo', sk: 'SHARD#T03' },
      ConsistentRead: true,
    });
    expect((sent[1] as GetCommand).input.Key).toEqual({ pk: 'SWEEP#process-todo', sk: 'ROTATION' });
    expect((sent[1] as GetCommand).input.ConsistentRead).toBe(true);
    expect((sent[2] as PutCommand).input.Item).toEqual({
      pk: 'SWEEP#process-todo',
      sk: 'SHARD#T03',
      checkpoint: { lastRunAt: 't', retry: [{ pk: 'TODO#a#b', sk: 'i' }] },
    });
    expect((sent[3] as PutCommand).input.Item!.pk).toBe('SWEEP#process-todo');
    // The archiver's reads stay eventually consistent.
    const archive = stubDoc(() => ({}));
    await new DynamoSweepCheckpoints(archive.doc, 'control').getCheckpoint('P01');
    expect((archive.sent[0] as GetCommand).input.ConsistentRead).toBeUndefined();
  });
});

describe('S3ArchiveEvidence', () => {
  const err = (name: string, status: number) =>
    Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
  function stubS3(answer: (cmd: GetObjectCommand | PutObjectCommand) => unknown) {
    const sent: (GetObjectCommand | PutObjectCommand)[] = [];
    const s3 = {
      async send(cmd: GetObjectCommand | PutObjectCommand) {
        sent.push(cmd);
        const r = answer(cmd);
        if (r instanceof Error) throw r;
        return r;
      },
    };
    return { s3: s3 as unknown as S3Client, sent };
  }

  it('reads an archive, and tells a missing object from a refused read', async () => {
    const bytes = (b: number[] | string) => ({
      Body: {
        transformToByteArray: async () =>
          typeof b === 'string' ? new TextEncoder().encode(b) : Uint8Array.from(b),
      },
    });
    const found = stubS3(() => bytes('{"a":1}'));
    expect(await new S3ArchiveEvidence(found.s3, B).readObservation('k')).toEqual({
      kind: 'found',
      body: '{"a":1}',
    });
    expect((found.sent[0] as GetObjectCommand).input).toEqual({
      Bucket: 'b',
      ExpectedBucketOwner: '111111111111',
      Key: 'k',
    });
    const read = (e: unknown) => new S3ArchiveEvidence(stubS3(() => e).s3, B).readObservation('k');
    expect(await read({})).toEqual({ kind: 'found', body: '' });
    expect(await read(err('NoSuchKey', 404))).toEqual({ kind: 'missing' });
    expect(await read(err('AccessDenied', 403))).toEqual({ kind: 'forbidden' });
    await expect(read(err('InternalError', 500))).rejects.toThrow('InternalError');
  });

  it('decodes strictly: malformed UTF-8 is flagged, and a byte-order mark is kept', async () => {
    const read = (b: number[]) =>
      new S3ArchiveEvidence(
        stubS3(() => ({ Body: { transformToByteArray: async () => Uint8Array.from(b) } })).s3,
        B,
      ).readObservation('k');
    // 0xFF is never valid UTF-8; a lenient decoder would turn it into U+FFFD.
    expect(await read([0x22, 0xff, 0x22])).toEqual({ kind: 'found', body: '', malformed: true });
    expect(await read([0xef, 0xbb, 0xbf, 0x7b, 0x7d])).toEqual({ kind: 'found', body: '\ufeff{}' });
    // An overlong encoding of "/" is refused too.
    expect((await read([0xc0, 0xaf])) as { malformed?: true }).toMatchObject({ malformed: true });
  });

  it('writes only with If-None-Match, and reports 412, 409, and 403 instead of hiding them', async () => {
    const ok = stubS3(() => ({}));
    expect(await new S3ArchiveEvidence(ok.s3, B).writeObservationOnce('k', '{}')).toBe('written');
    expect((ok.sent[0] as PutObjectCommand).input).toMatchObject({
      Bucket: 'b',
      ExpectedBucketOwner: '111111111111',
      Key: 'k',
      IfNoneMatch: '*',
    });
    const write = (e: Error) =>
      new S3ArchiveEvidence(stubS3(() => e).s3, B).writeObservationOnce('k', '{}');
    expect(await write(err('PreconditionFailed', 412))).toBe('exists');
    expect(await write(err('ConditionalRequestConflict', 409))).toBe('conflict');
    expect(await write(err('AccessDenied', 403))).toBe('forbidden');
    await expect(write(err('SlowDown', 503))).rejects.toThrow('SlowDown');
  });
});
