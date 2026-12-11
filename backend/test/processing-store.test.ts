/* eslint-disable @typescript-eslint/no-explicit-any -- these tests assert on SDK command and response shapes */
import type { S3Client } from '@aws-sdk/client-s3';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { UNSTORABLE_NUMBER_MESSAGE, validateSchema } from '@muster/shared';
import { describe, expect, it } from 'vitest';
import type { DecisionCommit } from '../src/processing/ports.js';
import { DynamoRemergeStore } from '../src/processing/remerge-store.js';
import { DynamoProcessingStore } from '../src/processing/store.js';
import { evidenceBucket } from '../src/store/evidence-bucket.js';
import { ValidationFailure } from '../src/processing/validate.js';
import { emptyView } from '../src/processing/views.js';

interface Sent {
  constructor: { name: string };
  input: Record<string, any>;
}

function stub(answer: (cmd: Sent, n: number) => unknown = () => ({})) {
  const sent: Sent[] = [];
  const doc = {
    async send(cmd: Sent) {
      sent.push(cmd);
      const r = answer(cmd, sent.length - 1);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  const store = new DynamoProcessingStore(
    doc as unknown as DynamoDBDocumentClient,
    doc as unknown as S3Client,
    {
      observations: 'obs',
      inventory: 'inv',
      control: 'ctl',
      evidenceBucket: evidenceBucket('bucket', '111111111111'),
    },
  );
  return { store, sent };
}

const occ = { sourceId: 'cmdb', observationId: 'o#1', instance: '01JI0000000000000000000001' };
const base = {
  ...occ,
  receivedAt: '2026-10-17T11:00:00.000000000Z',
  observedAt: '2026-10-17T10:00:00.000000000Z',
  evidenceDigest: 'a'.repeat(64),
  schemaRevision: '1',
  decidedAt: '2026-10-17T12:00:00.000Z',
  decisionFormat: 1 as const,
  resolverVersion: 'resolver-1',
  hotUntil: 1,
  rule: 'new',
  reasons: [],
};
const cancelled = () =>
  Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException' });

describe('DynamoProcessingStore: the decision transaction', () => {
  it('a new asset: to-do delete, decision, head, type listing, ledger, pending, claim, lookup and guard', async () => {
    const { store, sent } = stub();
    const commit: DecisionCommit = {
      occurrence: occ,
      archiveShard: 'D07',
      decision: { ...base, kind: 'assigned', assetId: '01JASSET000000000000000001', created: true },
      assigned: {
        assetId: '01JASSET000000000000000001',
        assetType: 'virtual-system',
        newAsset: true,
        readAssignGen: 0,
        sourceIsNew: true,
        headShard: 'H03',
        projectPendingShard: 'Q09',
        ledgerSk: 'LEDGER#x',
        claims: [{ idPk: 'ID#vm-id#ns#v', action: 'put', raws: ['V'] }],
        lookups: [
          { idPk: 'ID#hostname##h', action: 'put', raws: ['h'], guardRead: 0, guard: 'bump' },
        ],
      },
    };
    expect(await store.commitDecision(commit)).toBe('committed');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.constructor.name).toBe('TransactWriteCommand');
    const items = sent[0]!.input.TransactItems as Record<string, any>[];
    const [todo, decision, head, listing, ledger, pending, claim, lookup, guard] = items;
    expect(todo!.Delete).toMatchObject({
      TableName: 'obs',
      Key: { pk: 'TODO#cmdb#o%231', sk: occ.instance },
      ConditionExpression: 'attribute_exists(pk)',
    });
    expect(decision!.Put).toMatchObject({
      TableName: 'obs',
      Item: { pk: 'DECAUTO#cmdb#o%231', sk: occ.instance, archivePending: 'D07' },
      ConditionExpression: 'attribute_not_exists(pk)',
    });
    expect(decision!.Put.Item).not.toHaveProperty('ttl');
    expect(head!.Put).toMatchObject({
      TableName: 'inv',
      Item: {
        pk: 'ASSET#01JASSET000000000000000001',
        sk: 'HEAD',
        assignGen: 1,
        foldedGen: 0,
        projectPendingShard: 'Q09',
      },
      ConditionExpression: 'attribute_not_exists(pk)',
    });
    expect(head!.Put.Item.sources).toEqual(new Set(['cmdb']));
    expect(listing!.Put.Item).toMatchObject({
      pk: 'TYPE#virtual-system',
      sk: 'ASSET#01JASSET000000000000000001',
    });
    expect(ledger!.Put.Item).toMatchObject({ sk: 'LEDGER#x', gen: 1 });
    expect(pending!.Put.Item).toMatchObject({
      pk: 'PENDING#01JASSET000000000000000001',
      sk: '000000000001',
    });
    expect(claim!.Put).toMatchObject({
      Item: { pk: 'ID#vm-id#ns#v', sk: 'CLAIM', version: 1, raws: ['V'] },
      ConditionExpression: 'attribute_not_exists(pk)',
    });
    expect(lookup!.Put.Item).toMatchObject({ sk: 'ASSET#01JASSET000000000000000001', raws: ['h'] });
    expect(guard!.Update).toMatchObject({
      Key: { pk: 'ID#hostname##h', sk: 'GUARD' },
      UpdateExpression: 'SET generation = :g1',
      ConditionExpression: 'attribute_not_exists(pk)',
      ExpressionAttributeValues: { ':g1': 1 },
    });
  });

  it('a match: head compare-and-swap adding the source, claim checked, guard checked at its generation', async () => {
    const { store, sent } = stub();
    await store.commitDecision({
      occurrence: occ,
      archiveShard: 'D01',
      decision: {
        ...base,
        kind: 'assigned',
        assetId: '01JASSET000000000000000001',
        created: false,
      },
      assigned: {
        assetId: '01JASSET000000000000000001',
        assetType: 'virtual-system',
        newAsset: false,
        readAssignGen: 4,
        sourceIsNew: true,
        headShard: 'H03',
        projectPendingShard: 'Q09',
        ledgerSk: 'LEDGER#x',
        claims: [{ idPk: 'ID#a', action: 'check', readVersion: 3, raws: ['a'] }],
        lookups: [{ idPk: 'ID#h', action: 'none', raws: ['h'], guardRead: 7, guard: 'check' }],
      },
    });
    const items = sent[0]!.input.TransactItems as Record<string, any>[];
    const head = items[2]!.Update;
    expect(head.ConditionExpression).toBe('assignGen = :g');
    expect(head.UpdateExpression).toContain('ADD sources :s');
    expect(head.UpdateExpression).toContain('if_not_exists(projectPendingAt, :now)');
    expect(head.ExpressionAttributeValues).toMatchObject({ ':g': 4, ':g1': 5 });
    expect(items.find((i) => i.Put?.Item?.sk === '000000000005')).toBeDefined();
    const checks = items.filter((i) => i.ConditionCheck);
    expect(checks.map((c) => c.ConditionCheck.ConditionExpression)).toEqual([
      'assetId = :a AND version = :v',
      'generation = :g',
    ]);
    expect(items.some((i) => i.Put?.Item?.pk?.startsWith('TYPE#'))).toBe(false);
  });

  it('parked: review item plus checks of every guard, claim and consulted head', async () => {
    const { store, sent } = stub();
    await store.commitDecision({
      occurrence: occ,
      archiveShard: 'D01',
      decision: {
        ...base,
        kind: 'parked',
        rule: 'parked:ambiguous',
        parked: { reason: 'ambiguous', candidates: [], rules: [], total: 0, candidatesHash: 'x' },
      },
      parked: {
        review: { pk: 'REVIEW#2026-10', sk: 'k', reviewId: 'R1' },
        guardChecks: [{ idPk: 'ID#g', generation: 0 }],
        claimChecks: [{ idPk: 'ID#c1', version: 2 }, { idPk: 'ID#c2' }],
        headChecks: [{ assetId: 'A', assignGen: 9 }],
      },
    });
    const items = sent[0]!.input.TransactItems as Record<string, any>[];
    expect(items[2]!.Put).toMatchObject({
      TableName: 'ctl',
      Item: { pk: 'REVIEW#2026-10', status: 'open', reviewId: 'R1' },
      ConditionExpression: 'attribute_not_exists(pk)',
    });
    expect(items.slice(3).map((i) => i.ConditionCheck.ConditionExpression)).toEqual([
      'attribute_not_exists(pk)',
      'version = :v',
      'attribute_not_exists(pk)',
      'assignGen = :g',
    ]);
  });

  it('reports a cancellation and rethrows anything else', async () => {
    const commit = {
      occurrence: occ,
      archiveShard: 'D01',
      decision: {
        ...base,
        kind: 'assigned' as const,
        assetId: '01JASSET000000000000000001',
        created: true,
      },
    };
    expect(await stub(() => cancelled()).store.commitDecision(commit)).toBe('cancelled');
    await expect(stub(() => new Error('throttled')).store.commitDecision(commit)).rejects.toThrow(
      'throttled',
    );
  });

  it('reads the decision and the to-do in one atomic snapshot', async () => {
    const { store, sent } = stub(() => ({
      Responses: [{ Item: { decision: { kind: 'x' } } }, {}],
    }));
    expect(await store.snapshot(occ)).toEqual({ decision: { kind: 'x' }, todo: false });
    expect(sent[0]!.constructor.name).toBe('TransactGetCommand');
  });
});

describe('DynamoProcessingStore: projection and archive', () => {
  it('writes the whole view, every item on its read version, and bumps viewsVersion under the folded generation', async () => {
    const { store, sent } = stub();
    const view = emptyView('cmdb');
    view.versions.VALUES = 3;
    expect(await store.writeView('A', view, 5)).toBe('ok');
    const items = sent[0]!.input.TransactItems as Record<string, any>[];
    // All three items, even unchanged ones: a concurrent folder that touched any of them wins.
    expect(items).toHaveLength(4);
    expect(items[0]!.Put).toMatchObject({
      Item: { pk: 'ASSET#A', sk: 'SRC#cmdb#VALUES', version: 4 },
      ConditionExpression: 'version = :v',
      ExpressionAttributeValues: { ':v': 3 },
    });
    expect(items[1]!.Put.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(items[2]!.Put.Item.sk).toBe('SRC#cmdb#ARTIFACTS');
    expect(items[3]!.Update).toMatchObject({
      UpdateExpression: 'ADD viewsVersion :one',
      ConditionExpression: 'foldedGen = :f',
      ExpressionAttributeValues: { ':f': 5 },
    });
  });

  it('publishes a merge only for the exact generations and pointers it read', async () => {
    const { store, sent } = stub();
    await store.commitMerge({
      assetId: 'A',
      read: { mergeGen: 2, viewsVersion: 8, assignGen: 5 },
      state: { viewsVersion: 8, foldedGen: 5, targetKey: '1|R|merge-2' },
      blocked: false,
      current: { assetId: 'A' },
      pointers: { schemaRevision: '3', registryVersion: 'R' },
      index: {
        put: [{ pk: 'IDX#server#hostname', sk: '=web-02#ASSET#A', assetId: 'A' }],
        delete: [{ pk: 'IDX#server#hostname', sk: '=web-01#ASSET#A' }],
      },
      changes: [{ pk: 'CHANGE#A', sk: '000000000003#0', mergeGen: 3, fields: [] }],
    });
    const items = sent[0]!.input.TransactItems as Record<string, any>[];
    // The index changes and the change-log entry ride in the same transaction as the record.
    expect(items).toHaveLength(7);
    // History is appended, never rewritten: the entry goes in only where its key is absent.
    expect(items[6]!.Put).toEqual({
      TableName: 'inv',
      Item: { pk: 'CHANGE#A', sk: '000000000003#0', mergeGen: 3, fields: [] },
      ConditionExpression: 'attribute_not_exists(pk)',
    });
    expect(items[4]!.Delete).toEqual({
      TableName: 'inv',
      Key: { pk: 'IDX#server#hostname', sk: '=web-01#ASSET#A' },
    });
    expect(items[5]!.Put).toEqual({
      TableName: 'inv',
      Item: { pk: 'IDX#server#hostname', sk: '=web-02#ASSET#A', assetId: 'A' },
    });
    expect(items[0]!.Update.ConditionExpression).toBe(
      'mergeGen = :m AND viewsVersion = :v AND assignGen = :g AND foldedGen = :g',
    );
    expect(items[0]!.Update.UpdateExpression).toContain(
      'REMOVE mergeBlocked, projectPendingShard, projectPendingAt',
    );
    expect(items[1]!.Put.Item).toMatchObject({ pk: 'ASSET#A', sk: 'CURRENT' });
    expect(items[2]!.ConditionCheck).toMatchObject({
      Key: { pk: 'SCHEMA', sk: 'ACTIVE' },
      ExpressionAttributeValues: { ':r': 3 },
    });
    expect(items[3]!.ConditionCheck).toMatchObject({
      Key: { pk: 'SOURCEREGISTRY', sk: 'CURRENT' },
    });
    const blocked = stub();
    await blocked.store.commitMerge({
      assetId: 'A',
      read: { mergeGen: 2, viewsVersion: 8, assignGen: 5 },
      state: { viewsVersion: 8, foldedGen: 5, targetKey: 't' },
      blocked: true,
      current: { assetId: 'A', blocked: true },
      pointers: { schemaRevision: '3', registryVersion: 'R' },
      index: { put: [], delete: [] },
      changes: [],
    });
    expect((blocked.sent[0]!.input.TransactItems as any[])[0].Update.UpdateExpression).toContain(
      'mergeBlocked = :st',
    );
  });

  it('advances foldedGen in a transaction, only from the generation it folded', async () => {
    const { store, sent } = stub();
    expect(await store.advanceFolded('A', 3, 7)).toBe('ok');
    expect(sent[0]!.constructor.name).toBe('TransactWriteCommand');
    expect(sent[0]!.input.TransactItems[0].Update).toMatchObject({
      UpdateExpression: 'SET foldedGen = :to',
      ConditionExpression: 'foldedGen = :from AND assignGen >= :to',
    });
    expect(await stub(() => cancelled()).store.advanceFolded('A', 3, 7)).toBe('conflict');
  });

  it('archives a decision with the one housekeeping update', async () => {
    const { store, sent } = stub();
    expect(await store.markDecisionArchived(occ, 'D04', 99, 'now')).toBe('marked');
    expect(sent[0]!.input).toMatchObject({
      UpdateExpression: 'SET #ttl = :h, #at = :now REMOVE #pending',
      ConditionExpression:
        'attribute_exists(#pk) AND attribute_not_exists(#at) AND #pending = :shard',
      ReturnValues: 'NONE',
      ExpressionAttributeValues: { ':h': 99, ':shard': 'D04' },
    });
    const failed = stub(() =>
      Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' }),
    );
    expect(await failed.store.markDecisionArchived(occ, 'D04', 99, 'now')).toBe('conditionFailed');
  });

  it('writes decision objects write-once and maps S3 errors', async () => {
    const put = stub();
    expect(await put.store.putDecisionObject('decisions/auto/a/b/c.json', '{}')).toBe('written');
    expect(put.sent[0]!.input).toMatchObject({
      Bucket: 'bucket',
      ExpectedBucketOwner: '111111111111',
      IfNoneMatch: '*',
    });
    const err = (name: string, status: number) =>
      Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
    expect(
      await stub(() => err('PreconditionFailed', 412)).store.putDecisionObject('k', '{}'),
    ).toBe('exists');
    expect(
      await stub(() => err('ConditionalRequestConflict', 409)).store.putDecisionObject('k', '{}'),
    ).toBe('conflict');
    expect(await stub(() => err('AccessDenied', 403)).store.putDecisionObject('k', '{}')).toBe(
      'forbidden',
    );
  });

  it('probes holders with one strong page and reads registrations newest-first at the version', async () => {
    const { store, sent } = stub(() => ({ Items: [] }));
    await store.probeHolders('ID#h', 26);
    expect(sent[0]!.input).toMatchObject({
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :a)',
      ExpressionAttributeValues: { ':a': 'ASSET#' },
      Limit: 26,
      ConsistentRead: true,
    });
    await store.getRegistration('cmdb', 'R5');
    expect(sent[1]!.input).toMatchObject({
      ExpressionAttributeValues: { ':pk': 'SOURCE#cmdb', ':a': 'V#', ':b': 'V#R5' },
      ScanIndexForward: false,
      Limit: 1,
      ConsistentRead: true,
    });
  });

  it('caches immutable schema revisions', async () => {
    const doc = {
      schemaVersion: '1.0',
      assetTypes: [{ name: 't', label: 't' }],
      identifierTypes: [
        { name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } },
      ],
      fields: [],
    };
    const { store, sent } = stub(() => ({ Item: { document: doc } }));
    expect((await store.getSchemaRevision('2'))!.schemaVersion).toBe('1.0');
    await store.getSchemaRevision('2');
    expect(sent).toHaveLength(1);
    expect(await store.getSchemaRevision('nope')).toBeUndefined();
    expect(await store.getSchemaRevision('1e0')).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it('compiler compatibility: compiles a frozen revision without the admission rule', async () => {
    // Compiler separation only, not what DynamoDB holds: numbers injected after decoding (the SDK gives 2^60 as a bigint).
    const doc = {
      schemaVersion: '1.0',
      assetTypes: [{ name: 't', label: 't' }],
      identifierTypes: [
        { name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } },
      ],
      fields: [{ name: 'n', label: 'n', type: 'number', default: 2 ** 60 }],
      correlation: { threshold: 1e-131, rules: [] },
    };
    expect(validateSchema(doc).map((p) => p.message)).toContain(UNSTORABLE_NUMBER_MESSAGE);
    const { store } = stub(() => ({ Item: { document: doc } }));
    const frozen = (await store.getSchemaRevision('2'))!;
    expect(frozen.compiled.fields.get('n')?.default).toBe(2 ** 60);
  });

  it('stops on a frozen revision that does not compile, with a fixed reason; a failed read stays retryable', async () => {
    const CANARY = 'CANARY-schema-doc-7Hw';
    let n = 0;
    const { store } = stub(() =>
      n++ === 0
        ? { Item: { document: { schemaVersion: '1.0', assetTypes: CANARY } } }
        : new Error(`read failed ${CANARY}`),
    );
    const err = await store.getSchemaRevision('3').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationFailure);
    expect((err as Error).message).toBe('schema revision 3 does not compile');
    // Nothing was cached: the next call reads again, and its read failure is not a validation one.
    const again = await store.getSchemaRevision('3').catch((e: unknown) => e);
    expect(again).not.toBeInstanceOf(ValidationFailure);
  });
});

describe('DynamoProcessingStore: reads and recovery paths', () => {
  it('maps reads of claims, guards, heads and observation items', async () => {
    const { store } = stub((cmd) => {
      const sk = cmd.input.Key?.sk;
      if (sk === 'CLAIM')
        return { Item: { assetId: 'A', raws: ['x'], rawOverflow: true, version: 3 } };
      if (sk === 'GUARD') return { Item: { generation: 4 } };
      if (sk === 'HEAD')
        return {
          Item: {
            assetId: 'A',
            assetType: 't',
            headShard: 'H01',
            sources: new Set(['b', 'a']),
            assignGen: 2,
            foldedGen: 2,
            viewsVersion: 5,
            mergeGen: 1,
            mergedState: { viewsVersion: 5, foldedGen: 2, targetKey: 'k' },
          },
        };
      return { Item: { observation: {}, instance: 'i' } };
    });
    expect(await store.getClaim('ID#c')).toEqual({
      assetId: 'A',
      raws: ['x'],
      rawOverflow: true,
      version: 3,
    });
    expect(await store.getGuard('ID#g')).toBe(4);
    expect(await store.getHead('A')).toMatchObject({
      sources: ['a', 'b'],
      assignGen: 2,
      mergedState: { targetKey: 'k' },
    });
    expect(await store.getObservationItem(occ)).toEqual({ observation: {}, instance: 'i' });
    const empty = stub(() => ({}));
    expect(await empty.store.getClaim('x')).toBeUndefined();
    expect(await empty.store.getGuard('x')).toBe(0);
    expect(await empty.store.getHead('x')).toBeUndefined();
  });

  it('classifies snapshots, review existence, and the corrupt-state to-do delete', async () => {
    expect(
      await stub(() => ({ Responses: [{}, { Item: { pk: 't' } }] })).store.snapshot(occ),
    ).toEqual({ todo: true });
    expect(await stub(() => ({})).store.snapshot(occ)).toEqual({ todo: false });
    expect(await stub(() => ({ Item: { pk: 'r' } })).store.reviewExists({ pk: 'R', sk: 's' })).toBe(
      true,
    );
    // The deterministic review key carries reviewId too; only pk and sk may reach DynamoDB.
    const exact = stub(() => ({}));
    await exact.store.reviewExists({ pk: 'REVIEW#2026-10', sk: 't#R1', reviewId: 'R1' } as never);
    expect(exact.sent[0]!.input.Key).toEqual({ pk: 'REVIEW#2026-10', sk: 't#R1' });
    expect(await stub(() => ({})).store.reviewExists({ pk: 'R', sk: 's' })).toBe(false);
    const del = stub();
    expect(await del.store.deleteTodoGivenDecision(occ)).toBe('deleted');
    expect(del.sent[0]!.input.TransactItems[0].ConditionCheck.ConditionExpression).toBe(
      'attribute_exists(pk)',
    );
    expect(await stub(() => cancelled()).store.deleteTodoGivenDecision(occ)).toBe('cancelled');
    await expect(stub(() => new Error('x')).store.deleteTodoGivenDecision(occ)).rejects.toThrow(
      'x',
    );
    expect(await stub(() => ({ Item: { archivedAt: 't' } })).store.decisionArchived(occ)).toBe(
      true,
    );
    expect(await stub(() => ({ Item: {} })).store.decisionArchived(occ)).toBe(false);
  });

  it('reads decision objects strictly and maps S3 errors', async () => {
    const bytes = (b: number[]) => ({
      Body: { transformToByteArray: async () => Uint8Array.from(b) },
    });
    const read = stub(() => bytes([0x7b, 0x7d]));
    expect(await read.store.readDecisionObject('k')).toEqual({ kind: 'found', body: '{}' });
    // Only the deployment's own bucket: a bucket of that name in another account is never read.
    expect(read.sent[0]!.input).toMatchObject({ Key: 'k', ExpectedBucketOwner: '111111111111' });
    expect(await stub(() => bytes([0xff])).store.readDecisionObject('k')).toEqual({
      kind: 'found',
      body: '',
    });
    const err = (name: string, status: number) =>
      Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
    expect(await stub(() => err('NoSuchKey', 404)).store.readDecisionObject('k')).toEqual({
      kind: 'missing',
    });
    expect(await stub(() => err('AccessDenied', 403)).store.readDecisionObject('k')).toEqual({
      kind: 'forbidden',
    });
    await expect(stub(() => err('Boom', 500)).store.readDecisionObject('k')).rejects.toThrow(
      'Boom',
    );
    await expect(stub(() => err('Boom', 500)).store.putDecisionObject('k', '{}')).rejects.toThrow(
      'Boom',
    );
    await expect(
      stub(() => new Error('x')).store.markDecisionArchived(occ, 'D01', 1, 'n'),
    ).rejects.toThrow('x');
  });

  it('pages pending markers and views, and assembles views from their three items', async () => {
    const pending = stub((_c, n) =>
      n === 0
        ? {
            Items: [{ gen: 1, sourceId: 's', occurrence: { sourceId: 's' } }],
            LastEvaluatedKey: { k: 1 },
          }
        : { Items: [{ gen: 2, sourceId: 's', occurrence: { sourceId: 's' } }] },
    );
    expect((await pending.store.queryPending('A', 1, 2)).map((m) => m.gen)).toEqual([1, 2]);
    expect(pending.sent[1]!.input.ExclusiveStartKey).toEqual({ k: 1 });
    const items = [
      { sourceId: 'a', part: 'VALUES', version: 2, values: { f: { i: 'x', v: 1 } } },
      {
        sourceId: 'a',
        part: 'ORIGINS',
        version: 1,
        origins: { x: { observationId: 'o' } },
        latest: 'x',
      },
      { sourceId: 'a', part: 'ARTIFACTS', version: 1, artifacts: { i: 'x', list: [] } },
      { sourceId: 'b', part: 'VALUES', version: 1, values: {} },
    ];
    const all = stub((_c, n) =>
      n === 0
        ? { Items: items.slice(0, 2), LastEvaluatedKey: { k: 1 } }
        : { Items: items.slice(2) },
    );
    const views = await all.store.getAllViews('A');
    const a = views.find((v) => v.sourceId === 'a')!;
    expect(a).toMatchObject({
      latest: 'x',
      versions: { VALUES: 2, ORIGINS: 1, ARTIFACTS: 1 },
      artifacts: { i: 'x' },
    });
    expect(views.find((v) => v.sourceId === 'b')!.versions.VALUES).toBe(1);
    // One atomic read of the three items.
    const one = stub((cmd) => ({
      Responses: (cmd.input.TransactItems as any[]).map((t) => ({
        Item: items.find((i) => t.Get.Key.sk.endsWith(i.part) && i.sourceId === 'a'),
      })),
    }));
    expect((await one.store.getView('A', 'a')).values).toEqual({ f: { i: 'x', v: 1 } });
    expect(one.sent[0]!.constructor.name).toBe('TransactGetCommand');
  });

  it('reports lost compare-and-swaps as conflicts and rethrows anything else', async () => {
    const view = emptyView('s');
    expect(await stub(() => cancelled()).store.writeView('A', view, 1)).toBe('conflict');
    await expect(stub(() => new Error('x')).store.writeView('A', view, 1)).rejects.toThrow('x');
    const merge = {
      assetId: 'A',
      read: { mergeGen: 0, viewsVersion: 0, assignGen: 1 },
      state: { viewsVersion: 0, foldedGen: 1, targetKey: 't' },
      blocked: false,
      current: {},
      pointers: { schemaRevision: '1', registryVersion: 'R' },
      index: { put: [], delete: [] },
      changes: [],
    };
    expect(await stub(() => cancelled()).store.commitMerge(merge)).toBe('conflict');
    // An existing change-log entry at the generation a merge commits, with the head's conditions
    // holding, is corruption: thrown, not retried as a race.
    const withEntry = {
      ...merge,
      changes: [{ pk: 'CHANGE#A', sk: '000000000001#0' }],
    };
    const reasons = (codes: string[]) =>
      Object.assign(cancelled(), { CancellationReasons: codes.map((Code) => ({ Code })) });
    await expect(
      stub(() =>
        reasons(['None', 'None', 'None', 'None', 'ConditionalCheckFailed']),
      ).store.commitMerge(withEntry),
    ).rejects.toThrow('already has a change-log entry at generation 1');
    expect(
      await stub(() =>
        reasons(['ConditionalCheckFailed', 'None', 'None', 'None', 'ConditionalCheckFailed']),
      ).store.commitMerge(withEntry),
    ).toBe('conflict');
    await expect(stub(() => new Error('x')).store.commitMerge(merge)).rejects.toThrow('x');
    await expect(stub(() => new Error('x')).store.advanceFolded('A', 1, 2)).rejects.toThrow('x');
  });

  it('deletes markers behind a head check, 99 per transaction, and tolerates a lost clean-up', async () => {
    const { store, sent } = stub();
    await store.deleteMarkers(
      'A',
      Array.from({ length: 150 }, (_, i) => i + 1),
    );
    expect(sent).toHaveLength(2);
    expect(sent[0]!.input.TransactItems).toHaveLength(100);
    expect(sent[1]!.input.TransactItems[0].ConditionCheck.ExpressionAttributeValues).toEqual({
      ':g': 150,
    });
    await expect(stub(() => cancelled()).store.deleteMarkers('A', [1])).resolves.toBeUndefined();
    await expect(stub(() => new Error('x')).store.deleteMarkers('A', [1])).rejects.toThrow('x');
  });

  it('reads both pointers, or nothing when either is missing', async () => {
    const both = stub((cmd) => ({ Item: { version: cmd.input.Key.pk === 'SCHEMA' ? 3 : 'R7' } }));
    expect(await both.store.getPointers()).toEqual({ schemaRevision: '3', registryVersion: 'R7' });
    expect(await stub(() => ({})).store.getPointers()).toBeUndefined();
    expect(
      await stub(() => ({ Items: [{ record: { sourceId: 's' } }] })).store.getRegistration(
        's',
        'R',
      ),
    ).toEqual({ sourceId: 's' });
  });

  it('writes claim and lookup spelling updates with their conditions', async () => {
    const { store, sent } = stub();
    await store.commitDecision({
      occurrence: occ,
      archiveShard: 'D01',
      decision: {
        ...base,
        kind: 'assigned',
        assetId: '01JASSET000000000000000001',
        created: false,
      },
      assigned: {
        assetId: '01JASSET000000000000000001',
        assetType: 'virtual-system',
        newAsset: false,
        readAssignGen: 1,
        sourceIsNew: false,
        headShard: 'H03',
        projectPendingShard: 'Q09',
        ledgerSk: 'LEDGER#x',
        claims: [
          { idPk: 'ID#a', action: 'update', readVersion: 2, raws: ['a', 'b'], rawOverflow: true },
        ],
        lookups: [
          {
            idPk: 'ID#h',
            action: 'update',
            raws: ['h', 'H'],
            rawOverflow: true,
            guardRead: 3,
            guard: 'bump',
          },
        ],
      },
    });
    const items = sent[0]!.input.TransactItems as Record<string, any>[];
    expect(items[2]!.Update.UpdateExpression).not.toContain('ADD sources');
    const claim = items.find((i) => i.Update?.Key?.sk === 'CLAIM')!.Update;
    expect(claim).toMatchObject({
      ConditionExpression: 'assetId = :a AND version = :v',
      ExpressionAttributeValues: { ':v': 2, ':v1': 3, ':t': true },
    });
    expect(claim.UpdateExpression).toContain('rawOverflow = :t');
    const lookup = items.find(
      (i) => i.Update?.Key?.sk === 'ASSET#01JASSET000000000000000001',
    )!.Update;
    expect(lookup).toMatchObject({ ConditionExpression: 'attribute_exists(pk)' });
    const guard = items.find((i) => i.Update?.Key?.sk === 'GUARD')!.Update;
    expect(guard).toMatchObject({
      ConditionExpression: 'generation = :g',
      ExpressionAttributeValues: { ':g': 3, ':g1': 4 },
    });
  });

  it('refuses to write an item over the DynamoDB size limit', async () => {
    const { store } = stub();
    await expect(
      store.commitDecision({
        occurrence: occ,
        archiveShard: 'D01',
        decision: {
          ...base,
          kind: 'assigned',
          assetId: '01JASSET000000000000000001',
          created: true,
          rule: 'x'.repeat(420_000),
        },
      }),
    ).rejects.toThrow(/bytes/);
  });
});

describe("an asset's source views, page by page", () => {
  it('asks before each page after the first, and stops when told to', async () => {
    // Two pages: the first says there is more.
    const { store, sent } = stub((_, n) =>
      n === 0
        ? {
            Items: [{ pk: 'ASSET#a', sk: 'SRC#cmdb#VALUES', sourceId: 'cmdb', version: 1 }],
            LastEvaluatedKey: { pk: 'ASSET#a', sk: 'SRC#cmdb#VALUES' },
          }
        : { Items: [] },
    );
    let asked = 0;
    await expect(
      store.getAllViews('a', () => {
        asked++;
        throw new Error('deadline');
      }),
    ).rejects.toThrow('deadline');
    expect(asked).toBe(1);
    expect(sent).toHaveLength(1);
  });
});

describe('S3 reads under a whole-read limit (the to-do sweep)', () => {
  function s3Stub(objectReadTimeoutMs?: number) {
    const options: unknown[] = [];
    const s3 = {
      async send(_cmd: Sent, opts?: unknown) {
        options.push(opts);
        return {
          ContentLength: 2,
          Body: { transformToByteArray: async () => new Uint8Array([0x7b, 0x7d]) },
        };
      },
    };
    const store = new DynamoProcessingStore(
      {} as DynamoDBDocumentClient,
      s3 as unknown as S3Client,
      {
        observations: 'obs',
        inventory: 'inv',
        control: 'ctl',
        evidenceBucket: evidenceBucket('bucket', '111111111111'),
      },
      objectReadTimeoutMs === undefined ? {} : { objectReadTimeoutMs },
    );
    return { store, options };
  }

  it('sends every occurrence and decision archive read with an abort signal', async () => {
    const { store, options } = s3Stub(15_000);
    await store.readObject('observations/k');
    await store.readDecisionObject('decisions/auto/k');
    expect(options).toHaveLength(2);
    for (const o of options)
      expect((o as { abortSignal?: AbortSignal }).abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('reads as before when no limit is set (the stream consumer and the rebuild)', async () => {
    const { store, options } = s3Stub();
    await store.readObject('observations/k');
    await store.readDecisionObject('decisions/auto/k');
    expect(options).toEqual([{}, {}]);
  });
});

describe('the re-merge store (ADR-0017 section 7)', () => {
  function remergeStub(answer: (cmd: Sent) => unknown = () => ({})) {
    const sent: Sent[] = [];
    const doc = {
      async send(cmd: Sent) {
        sent.push(cmd);
        return answer(cmd);
      },
    };
    const store = new DynamoRemergeStore(doc as unknown as DynamoDBDocumentClient, {
      inventory: 'inv',
      control: 'ctl',
    });
    return { store, sent };
  }

  it('pages one shard of the byHead index, keeping only heads and their targets', async () => {
    const cursor = { pk: 'ASSET#a', sk: 'HEAD', headShard: 'H03', assetId: 'a' };
    const { store, sent } = remergeStub(() => ({
      Items: [
        { pk: 'ASSET#a', sk: 'HEAD', assetId: 'a', mergedState: { targetKey: 'T', foldedGen: 1 } },
        { pk: 'ASSET#b', sk: 'HEAD', assetId: 'b', mergeBlocked: { targetKey: 'T' } },
        { pk: 'ASSET#c', sk: 'HEAD', assetId: 'c' },
        { pk: 'ASSET#d', sk: 'CURRENT', assetId: 'd' },
      ],
      LastEvaluatedKey: { pk: 'ASSET#c', sk: 'HEAD', headShard: 'H03', assetId: 'c' },
    }));
    const page = await store.listHeads('H03', 100, cursor);
    expect(sent[0]!.constructor.name).toBe('QueryCommand');
    expect(sent[0]!.input).toEqual({
      TableName: 'inv',
      IndexName: 'byHead',
      KeyConditionExpression: 'headShard = :s',
      ExpressionAttributeValues: { ':s': 'H03' },
      Limit: 100,
      ExclusiveStartKey: cursor,
    });
    expect(page).toEqual({
      entries: [
        { assetId: 'a', mergedTarget: 'T' },
        { assetId: 'b', blockedTarget: 'T' },
        { assetId: 'c' },
      ],
      next: { pk: 'ASSET#c', sk: 'HEAD', headShard: 'H03', assetId: 'c' },
    });
    expect(store.resumeAfter('H03', { assetId: 'b' })).toEqual({
      pk: 'ASSET#b',
      sk: 'HEAD',
      headShard: 'H03',
      assetId: 'b',
    });
  });

  it('keeps its checkpoint at exactly its own key, and tells a malformed one from none', async () => {
    const checkpoint = {
      target: 'T',
      done: ['H00'],
      cursors: {},
      changed: 0,
      failed: 0,
      newer: 0,
      passStartedAt: '2026-10-27T12:00:00.000Z',
      lastCleanAt: '2026-10-27T12:00:00.000Z',
    };
    let stored: unknown = { pk: 'SWEEP#process-remerge', sk: 'CHECKPOINT', checkpoint };
    const { store, sent } = remergeStub((cmd) =>
      cmd.constructor.name === 'GetCommand' ? { Item: stored } : {},
    );
    expect(await store.getCheckpoint()).toEqual(checkpoint);
    expect(sent[0]!.input).toEqual({
      TableName: 'ctl',
      Key: { pk: 'SWEEP#process-remerge', sk: 'CHECKPOINT' },
      ConsistentRead: true,
    });
    await store.putCheckpoint(checkpoint);
    expect(sent[1]!.input).toEqual({
      TableName: 'ctl',
      Item: { pk: 'SWEEP#process-remerge', sk: 'CHECKPOINT', checkpoint },
      ReturnValues: 'NONE',
    });
    stored = { checkpoint: { ...checkpoint, done: 'H00' } };
    expect(await store.getCheckpoint()).toBe('malformed');
    stored = { pk: 'SWEEP#process-remerge', sk: 'CHECKPOINT' };
    expect(await store.getCheckpoint()).toBe('malformed');
    stored = undefined;
    expect(await store.getCheckpoint()).toBeUndefined();
  });
});
