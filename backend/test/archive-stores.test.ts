import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_PENDING_INDEX,
  DynamoArchiveStore,
  DynamoLegacyConversionStore,
  DynamoObservationStore,
  DynamoSweepCheckpoints,
  SWEEP_PARTITION,
} from '../src/store/dynamo.js';
import { S3ArchiveEvidence } from '../src/store/evidence.js';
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

describe('DynamoObservationStore (ADR-0011 ingest shape)', () => {
  it('writes instance and archivePending, and no ttl', async () => {
    const { doc, sent } = stubDoc();
    await new DynamoObservationStore(doc, 'obs').putObservation(observation(1), {
      instance: '01J0000000000000000000000A',
      archivePending: 'P07',
    });
    const item = (sent[0] as PutCommand).input.Item!;
    expect(item).not.toHaveProperty('ttl');
    expect(item).toMatchObject({ instance: '01J0000000000000000000000A', archivePending: 'P07' });
    expect((sent[0] as PutCommand).input.ConditionExpression).toBe('attribute_not_exists(pk)');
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
});

describe('DynamoLegacyConversionStore', () => {
  it('scans only unconverted observations, projecting the few attributes it needs', async () => {
    const { doc, sent } = stubDoc(() => ({
      Items: [
        { ...KEY, observationId: 'obs-0001', ttl: 9 },
        { ...KEY, observationId: 'o2' },
      ],
      LastEvaluatedKey: { pk: 'n' },
    }));
    const r = await new DynamoLegacyConversionStore(doc, 'obs').scanLegacy(10, { pk: 's' });
    expect(r).toEqual({
      entries: [
        { key: KEY, observationId: 'obs-0001', ttl: 9 },
        { key: KEY, observationId: 'o2' },
      ],
      next: { pk: 'n' },
    });
    const s = (sent[0] as ScanCommand).input;
    expect(s.ConsistentRead).toBe(true);
    expect(s.Select).toBe('SPECIFIC_ATTRIBUTES');
    expect(s.FilterExpression).toContain('attribute_not_exists(#instance)');
    expect(s.ExclusiveStartKey).toEqual({ pk: 's' });
    expect(
      await new DynamoLegacyConversionStore(stubDoc(() => ({})).doc, 'obs').scanLegacy(10),
    ).toEqual({ entries: [] });
  });

  it('converts with the conditional housekeeping update and classifies a failed condition', async () => {
    const { doc, sent } = stubDoc();
    const store = new DynamoLegacyConversionStore(doc, 'obs');
    expect(await store.convert(KEY, { instance: 'I', archivePending: 'P00' })).toBe('converted');
    const u = sent[0] as UpdateCommand;
    expect(u.input.UpdateExpression).toBe(
      'SET #instance = :instance, #pending = :shard REMOVE #ttl',
    );
    expect(u.input.ConditionExpression).toBe(
      'attribute_exists(#pk) AND attribute_not_exists(#instance)',
    );
    expect(u.input.ReturnValues).toBe('NONE');
    expect(namesIn(u).every((n) => HOUSEKEEPING.includes(n))).toBe(true);

    const failing = new DynamoLegacyConversionStore(stubDoc(() => conditionFailed()).doc, 'obs');
    expect(await failing.convert(KEY, { instance: 'I', archivePending: 'P00' })).toBe(
      'conditionFailed',
    );
    const broken = new DynamoLegacyConversionStore(stubDoc(() => new Error('x')).doc, 'obs');
    await expect(broken.convert(KEY, { instance: 'I', archivePending: 'P00' })).rejects.toThrow();

    // Ours: the first no-op (instance = ours) succeeds.
    const ours = stubDoc();
    expect(await new DynamoLegacyConversionStore(ours.doc, 'obs').probe(KEY, 'MINE')).toBe('ours');
    const first = ours.sent[0] as UpdateCommand;
    // A no-op that changes nothing and never creates an item, used only for its condition.
    expect(first.input.UpdateExpression).toBe('SET #instance = if_not_exists(#instance, :none)');
    expect(first.input.ConditionExpression).toBe('attribute_exists(#pk) AND #instance = :ours');
    expect(first.input.ExpressionAttributeValues).toMatchObject({ ':ours': 'MINE' });
    expect(namesIn(first).every((n) => HOUSEKEEPING.includes(n))).toBe(true);

    // Someone else's: the first condition fails, the second (any instance) succeeds.
    const theirs = stubDoc((_c, n) => (n === 0 ? conditionFailed() : {}));
    expect(await new DynamoLegacyConversionStore(theirs.doc, 'obs').probe(KEY, 'MINE')).toBe(
      'converted',
    );
    expect((theirs.sent[1] as UpdateCommand).input.ConditionExpression).toBe(
      'attribute_exists(#pk) AND attribute_exists(#instance)',
    );
    // Gone: both conditions fail.
    expect(
      await new DynamoLegacyConversionStore(stubDoc(() => conditionFailed()).doc, 'obs').probe(
        KEY,
        'MINE',
      ),
    ).toBe('missing');
    await expect(
      new DynamoLegacyConversionStore(stubDoc(() => new Error('x')).doc, 'obs').probe(KEY, 'M'),
    ).rejects.toThrow('x');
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
    const found = stubS3(() => ({ Body: { transformToString: async () => '{"a":1}' } }));
    expect(await new S3ArchiveEvidence(found.s3, 'b').readObservation('k')).toEqual({
      kind: 'found',
      body: '{"a":1}',
    });
    expect((found.sent[0] as GetObjectCommand).input).toEqual({ Bucket: 'b', Key: 'k' });
    const read = (e: unknown) =>
      new S3ArchiveEvidence(stubS3(() => e).s3, 'b').readObservation('k');
    expect(await read({})).toEqual({ kind: 'found', body: '' });
    expect(await read(err('NoSuchKey', 404))).toEqual({ kind: 'missing' });
    expect(await read(err('AccessDenied', 403))).toEqual({ kind: 'forbidden' });
    await expect(read(err('InternalError', 500))).rejects.toThrow('InternalError');
  });

  it('writes only with If-None-Match, and reports 412, 409, and 403 instead of hiding them', async () => {
    const ok = stubS3(() => ({}));
    expect(await new S3ArchiveEvidence(ok.s3, 'b').writeObservationOnce('k', '{}')).toBe('written');
    expect((ok.sent[0] as PutObjectCommand).input).toMatchObject({
      Bucket: 'b',
      Key: 'k',
      IfNoneMatch: '*',
    });
    const write = (e: Error) =>
      new S3ArchiveEvidence(stubS3(() => e).s3, 'b').writeObservationOnce('k', '{}');
    expect(await write(err('PreconditionFailed', 412))).toBe('exists');
    expect(await write(err('ConditionalRequestConflict', 409))).toBe('conflict');
    expect(await write(err('AccessDenied', 403))).toBe('forbidden');
    await expect(write(err('SlowDown', 503))).rejects.toThrow('SlowDown');
  });
});
