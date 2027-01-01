/* eslint-disable @typescript-eslint/no-explicit-any -- these tests assert on SDK command and response shapes */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import { compileSchema } from '@muster/shared';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import { emptyView } from '../src/processing/views.js';
import { compareInventories, type Item } from '../src/rebuild/compare.js';
import { main, scanPages, type ComparePorts } from '../src/rebuild/compare-cli.js';
import { BUCKETS, bucketOf, Spool } from '../src/rebuild/spool.js';
import { keyRef } from '../src/keys.js';
import { indexItems } from '../src/field-index.js';
import { targetKeyOf } from '../src/processing/merge.js';
import { CURRENT_ATTRIBUTES } from '../src/read/handler.js';
import { createRebuildHandler } from '../src/rebuild/handler.js';
import { DynamoRebuildStore, SCAN_ATTRIBUTES } from '../src/rebuild/store.js';
import { evidenceBucket } from '../src/store/evidence-bucket.js';
import { silentLog } from './fakes.js';
import { FakeProcessingStore } from './processing-fakes.js';
import type { ProofRun } from '../src/rebuild/proof.js';
import { CLAIM, FakeRebuildStore, tableProblems } from './rebuild-fakes.js';

interface Sent {
  constructor: { name: string };
  input: Record<string, any>;
}

function stub(answer: (cmd: Sent, n: number) => unknown = () => ({}), live?: string) {
  const sent: Sent[] = [];
  const client = {
    async send(cmd: Sent) {
      sent.push(cmd);
      const r = answer(cmd, sent.length - 1);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  const store = new DynamoRebuildStore(
    client as unknown as DynamoDBDocumentClient,
    client as unknown as S3Client,
    {
      observations: 'obs',
      control: 'ctl',
      evidenceBucket: evidenceBucket('bucket', '111111111111'),
      target: 'inv-g2',
      ...(live ? { live } : {}),
    },
  );
  return { store, sent };
}

const err = (name: string, status?: number) =>
  Object.assign(new Error(name), {
    name,
    ...(status ? { $metadata: { httpStatusCode: status } } : {}),
  });
const body = (s: string | Uint8Array) => ({
  Body: {
    transformToByteArray: async () => (typeof s === 'string' ? new TextEncoder().encode(s) : s),
  },
});

const ref = (pk: string, sk: string) => `(${keyRef({ pk, sk })})`;

describe('DynamoRebuildStore', () => {
  it('scans the observations table strongly, projected to exactly the granted attributes', async () => {
    const { store, sent } = stub(() => ({
      Items: [{ pk: 'a', sk: 'b' }],
      LastEvaluatedKey: { pk: 'a', sk: 'b' },
    }));
    const page = await store.scanObservations({ pk: 'x', sk: 'y' });
    expect(page).toEqual({ items: [{ pk: 'a', sk: 'b' }], cursor: { pk: 'a', sk: 'b' } });
    const input = sent[0]!.input;
    expect(input).toMatchObject({
      TableName: 'obs',
      ConsistentRead: true,
      Select: 'SPECIFIC_ATTRIBUTES',
      ExclusiveStartKey: { pk: 'x', sk: 'y' },
    });
    expect(Object.values(input.ExpressionAttributeNames)).toEqual([...SCAN_ATTRIBUTES]);
    const last = stub(() => ({ Items: [] }));
    expect(await last.store.scanObservations()).toEqual({ items: [] });
  });

  it('lists decision archives after a key, and reads objects strictly', async () => {
    const { store, sent } = stub((cmd) =>
      cmd.constructor.name === 'ListObjectsV2Command'
        ? { Contents: [{ Key: 'decisions/auto/a' }, {}], IsTruncated: true }
        : { ContentLength: 7, ...body('{"a":1}') },
    );
    expect(await store.listDecisionKeys('decisions/auto/0', 100)).toEqual({
      keys: ['decisions/auto/a'],
      more: true,
    });
    expect(sent[0]!.input).toEqual({
      Bucket: 'bucket',
      ExpectedBucketOwner: '111111111111',
      Prefix: 'decisions/auto/',
      MaxKeys: 100,
      StartAfter: 'decisions/auto/0',
    });
    expect(await store.readObject('k')).toEqual({ kind: 'found', body: '{"a":1}' });
    expect(await stub(() => ({})).store.listDecisionKeys(undefined, 5)).toEqual({
      keys: [],
      more: false,
    });
    expect(
      await stub(() => ({ ContentLength: 1, ...body(new Uint8Array([0xff])) })).store.readObject(
        'k',
      ),
    ).toEqual({ kind: 'invalid' });
    expect(await stub(() => ({ ContentLength: 0 })).store.readObject('k')).toEqual({
      kind: 'found',
      body: '',
    });
    // Refused before the body is buffered, and again if the body is longer than it claimed.
    let destroyed = false;
    const big = {
      ContentLength: 2 * 1024 * 1024,
      Body: {
        destroy: () => (destroyed = true),
        transformToByteArray: async () => {
          throw new Error('read');
        },
      },
    };
    expect(await stub(() => big).store.readObject('k')).toEqual({ kind: 'oversized' });
    expect(destroyed).toBe(true);
    expect(await stub(() => body('x')).store.readObject('k')).toEqual({ kind: 'oversized' });
    const long = { ContentLength: 1, ...body(new Uint8Array(1024 * 1024 + 1)) };
    expect(await stub(() => long).store.readObject('k')).toEqual({ kind: 'oversized' });
    expect(await stub(() => err('NoSuchKey')).store.readObject('k')).toEqual({ kind: 'missing' });
    expect(await stub(() => err('NotFound', 404)).store.readObject('k')).toEqual({
      kind: 'missing',
    });
    // A refusal is never taken as absence.
    await expect(stub(() => err('AccessDenied', 403)).store.readObject('k')).rejects.toThrow(
      'AccessDenied',
    );
  });

  it('enumerates units, one day of one source each, in key order after any unit', async () => {
    // An S3 listing over these keys: prefix, delimiter, StartAfter and two-entry pages.
    const keys = [
      'decisions/auto/a/o/1.json',
      'observations/2026-10-16/hv/o/1.json',
      'observations/2026-10-17/cmdb/o/1.json',
      'observations/2026-10-17/cmdb/p/2.json',
      'observations/2026-10-17/cmdb-x/o/1.json',
      'observations/2026-10-17/hv/o/1.json',
      'observations/2026-10-17/scan/o/1.json',
      'observations/2026-10-18/cmdb/o/1.json',
    ].sort();
    const { store, sent } = stub((cmd) => {
      const i = cmd.input as {
        Prefix: string;
        Delimiter?: string;
        StartAfter?: string;
        ContinuationToken?: string;
        MaxKeys?: number;
      };
      const after = i.ContinuationToken ?? i.StartAfter ?? '';
      const under = keys.filter((x) => x.startsWith(i.Prefix) && x > after);
      if (!i.Delimiter) {
        const max = i.MaxKeys ?? 1000;
        return {
          Contents: under.slice(0, max).map((Key) => ({ Key })),
          IsTruncated: under.length > max,
        };
      }
      const prefixes = [
        ...new Set(under.map((x) => x.slice(0, x.indexOf('/', i.Prefix.length) + 1))),
      ];
      const page = prefixes.slice(0, 2);
      const more = prefixes.length > 2;
      return {
        CommonPrefixes: page.map((Prefix) => ({ Prefix })),
        IsTruncated: more,
        ...(more ? { NextContinuationToken: `${page.at(-1)!.slice(0, -1)}0` } : {}),
      };
    });
    expect(await store.nextUnits(undefined, 100)).toEqual([
      'observations/2026-10-16/hv/',
      'observations/2026-10-17/cmdb-x/',
      'observations/2026-10-17/cmdb/',
      'observations/2026-10-17/hv/',
      'observations/2026-10-17/scan/',
      'observations/2026-10-18/cmdb/',
    ]);
    // After a unit: the rest of its day, then the following days; never the unit again.
    expect(await store.nextUnits('observations/2026-10-17/cmdb/', 2)).toEqual([
      'observations/2026-10-17/hv/',
      'observations/2026-10-17/scan/',
    ]);
    expect(await store.nextUnits('observations/2026-10-17/scan/', 100)).toEqual([
      'observations/2026-10-18/cmdb/',
    ]);
    expect(await store.nextUnits('observations/2026-10-18/cmdb/', 100)).toEqual([]);
    // Every page of the prefix listing names the deployment's account as the bucket's owner.
    expect(sent.length).toBeGreaterThan(0);
    for (const c of sent) expect(c.input).toMatchObject({ ExpectedBucketOwner: '111111111111' });
    sent.length = 0;
    expect(await store.listUnitKeys('observations/2026-10-17/cmdb/', undefined, 1)).toEqual({
      keys: ['observations/2026-10-17/cmdb/o/1.json'],
      more: true,
    });
    expect(
      await store.listUnitKeys(
        'observations/2026-10-17/cmdb/',
        'observations/2026-10-17/cmdb/o/1.json',
        5,
      ),
    ).toEqual({ keys: ['observations/2026-10-17/cmdb/p/2.json'], more: false });
    expect(sent[1]!.input).toEqual({
      Bucket: 'bucket',
      ExpectedBucketOwner: '111111111111',
      Prefix: 'observations/2026-10-17/cmdb/',
      MaxKeys: 5,
      StartAfter: 'observations/2026-10-17/cmdb/o/1.json',
    });
  });

  it("scans one segment of a parallel scan, and keeps each shard's checkpoint", async () => {
    const { store, sent } = stub((cmd) =>
      cmd.constructor.name === 'GetCommand'
        ? { Item: { pk: 'REBUILD#r', sk: 'SHARD#002', shard: 2, phase: 'views' } }
        : {},
    );
    await store.scanObservations(undefined, { segment: 2, of: 4 });
    expect(sent[0]!.input).toMatchObject({ Segment: 2, TotalSegments: 4 });
    await store.scanObservations(undefined, { segment: 0, of: 1 });
    expect(sent[1]!.input.Segment).toBeUndefined();
    expect(await store.getShard('r', 2)).toEqual({ shard: 2, phase: 'views' });
    expect(sent[2]!.input.Key).toEqual({ pk: 'REBUILD#r', sk: 'SHARD#002' });
    expect(await stub(() => ({})).store.getShard('r', 1)).toBeUndefined();
  });

  it('reads control items: activation time, reviews, the run checkpoint', async () => {
    const { store, sent } = stub((cmd) => {
      if (cmd.constructor.name === 'QueryCommand')
        return {
          Items: [{ pk: 'REVIEW#2026-10', sk: 's' }],
          LastEvaluatedKey: { pk: 'p', sk: 's' },
        };
      if (cmd.input.Key?.pk === 'SCHEMA') return { Item: { activatedAt: '2026-09-01T00:00:00Z' } };
      if (cmd.input.Key?.pk === 'REBUILD#r')
        return { Item: { pk: 'REBUILD#r', sk: 'RUN', runId: 'r' } };
      return {};
    });
    expect(await store.schemaActivatedAt(1)).toBe('2026-09-01T00:00:00Z');
    expect(await store.listReviews('2026-10', { pk: 'a', sk: 'b' })).toEqual({
      items: [{ pk: 'REVIEW#2026-10', sk: 's' }],
      cursor: { pk: 'p', sk: 's' },
    });
    expect(await store.getRun('r')).toEqual({ runId: 'r' });
    expect(await store.getRun('none')).toBeUndefined();
    expect(await store.reviewExists({ pk: 'REVIEW#x', sk: 'y' })).toBe(false);
    expect(await store.decisionItemExists({ pk: 'DECAUTO#x', sk: 'y' })).toBe(false);
    await store.putRun('r', { runId: 'r', phase: 'config', pk: 'EVIL', sk: 'X' }, 'config');
    const put = sent.at(-1)!.input;
    expect(put).toMatchObject({
      TableName: 'ctl',
      ReturnValues: 'NONE',
      Item: { pk: 'REBUILD#r', sk: 'RUN', kind: 'rebuild-run', phase: 'config' },
    });
    expect(await stub(() => ({ Item: {} })).store.schemaActivatedAt(2)).toBeUndefined();
    expect(await stub(() => ({})).store.listReviews('2026-10')).toEqual({ items: [] });
  });

  it('asks for a registration found at exactly its version once, and any other answer every time', async () => {
    // cmdb has copies at versions 000003 and 000005; the latest at or before the version answers.
    const { store, sent } = stub((cmd) => {
      const at = String(cmd.input.ExpressionAttributeValues?.[':b']).slice('V#'.length);
      if (cmd.input.ExpressionAttributeValues?.[':pk'] !== 'SOURCE#cmdb') return { Items: [] };
      const v = at >= '000005' ? '000005' : '000003';
      return { Items: [{ record: { sourceId: 'cmdb', registryVersion: v } }] };
    });
    for (let i = 0; i < 3; i++)
      expect(await store.getRegistration('cmdb', '000005')).toEqual({
        sourceId: 'cmdb',
        registryVersion: '000005',
      });
    // An older copy answering for a later version is not kept: that version could still be written.
    expect((await store.getRegistration('cmdb', '000007'))?.registryVersion).toBe('000005');
    await store.getRegistration('cmdb', '000007');
    expect(await store.getRegistration('gone', '000005')).toBeUndefined();
    expect(await store.getRegistration('gone', '000005')).toBeUndefined();
    expect(sent.map((c) => c.input.ExpressionAttributeValues?.[':b'])).toEqual([
      'V#000005',
      'V#000007',
      'V#000007',
      'V#000005',
      'V#000005',
    ]);
  });

  it('creates a run, and claims a table, only where nothing is there yet', async () => {
    const owner = { runId: 'r', ...CLAIM, claimedAt: 'NOW' };
    const ownerPut = {
      Put: {
        TableName: 'inv-g2',
        Item: { pk: 'REBUILD#OWNER', sk: 'RUN', kind: 'rebuild-owner', ...owner },
        ConditionExpression: 'attribute_not_exists(pk)',
      },
    };
    const { store, sent } = stub();
    expect(await store.createRun('r', { phase: 'config' }, owner)).toBe('ok');
    const both = sent[0]!.input.TransactItems as { Put: Record<string, any> }[];
    expect(both).toHaveLength(2);
    expect(both[0]!.Put).toMatchObject({
      TableName: 'ctl',
      Item: { pk: 'REBUILD#r', sk: 'RUN', phase: 'config' },
      ConditionExpression: 'attribute_not_exists(pk)',
    });
    expect(both[1]).toEqual(ownerPut);
    expect(await store.createRun('r', { phase: 'config' })).toBe('ok');
    expect(sent[1]!.input.TransactItems).toHaveLength(1);

    const read = { phase: 'identity', updatedAt: 'THEN' };
    expect(await store.claimRun('r', { claimed: true }, owner, read)).toBe('ok');
    const claim = sent[2]!.input.TransactItems as { Put: Record<string, any> }[];
    expect(claim[1]).toEqual(ownerPut);
    expect(claim[0]!.Put.ConditionExpression).toBe(
      'claimed = :no AND #token = :t AND targetTableId = :id AND phase = :p AND updatedAt = :u AND attribute_not_exists(stopped)',
    );
    expect(claim[0]!.Put.ExpressionAttributeNames).toEqual({ '#token': 'token' });
    expect(claim[0]!.Put.ExpressionAttributeValues).toEqual({
      ':no': false,
      ':t': CLAIM.token,
      ':id': CLAIM.targetTableId,
      ':p': 'identity',
      ':u': 'THEN',
    });
    await store.getOwner();
    expect(sent[3]!.input).toMatchObject({
      TableName: 'inv-g2',
      Key: { pk: 'REBUILD#OWNER', sk: 'RUN' },
      ConsistentRead: true,
    });

    const cancelledBy = (...codes: string[]) =>
      stub(() =>
        Object.assign(err('TransactionCanceledException'), {
          CancellationReasons: codes.map((Code) => ({ Code })),
        }),
      ).store;
    const claimWith = (s: DynamoRebuildStore) => s.claimRun('r', {}, owner, read);
    expect(await claimWith(cancelledBy('None', 'ConditionalCheckFailed'))).toBe('conflict');
    expect(await cancelledBy('ConditionalCheckFailed', 'None').createRun('r', {}, owner)).toBe(
      'conflict',
    );
    expect(await claimWith(cancelledBy('TransactionConflict', 'None'))).toBe('contended');
    // Any other reason, or none given, is a failure, never an answer about the claim.
    await expect(claimWith(cancelledBy('ThrottlingError', 'None'))).rejects.toThrow();
    await expect(claimWith(cancelledBy())).rejects.toThrow();
    await expect(claimWith(stub(() => err('AccessDeniedException')).store)).rejects.toThrow();
  });

  it("asks DynamoDB for the id of the target's table", async () => {
    const { store, sent } = stub((_c, n) => (n === 0 ? { Table: { TableId: 'id-1' } } : {}));
    expect(await store.targetTableId()).toBe('id-1');
    expect(sent[0]!.constructor.name).toBe('DescribeTableCommand');
    expect(sent[0]!.input).toEqual({ TableName: 'inv-g2' });
    expect(await store.targetTableId()).toBeUndefined();
  });

  it('reads a ledger at most 32 entries at a time, and saves a view whole', async () => {
    const { store, sent } = stub();
    await store.queryLedger('A');
    expect(sent[0]!.input.Limit).toBe(32);
    await store.putView('A', emptyView('cmdb'));
    expect(sent).toHaveLength(2);
    expect(sent[1]!.constructor.name).toBe('TransactWriteCommand');
    const puts = sent[1]!.input.TransactItems as { Put: Record<string, any> }[];
    expect(puts.map((p) => p.Put.Item.sk)).toEqual([
      'SRC#cmdb#VALUES',
      'SRC#cmdb#ORIGINS',
      'SRC#cmdb#ARTIFACTS',
    ]);
    expect(puts.every((p) => p.Put.TableName === 'inv-g2')).toBe(true);
  });

  it('writes only the target table, in the worker shapes, returning nothing', async () => {
    const { store, sent } = stub();
    await store.putHolder(
      { pk: 'ID#a', sk: 'CLAIM' },
      { assetId: 'A', raws: ['x'], version: 1, rawOverflow: true },
      undefined,
    );
    await store.putHolder(
      { pk: 'ID#a', sk: 'ASSET#A' },
      { assetId: 'A', raws: ['x', 'y'] },
      { assetId: 'A', raws: ['x'] },
    );
    await store.putTypeListing('virtual-system', 'A');
    await store.putLedger('A', { sk: 'LEDGER#1', gen: 2, occurrence: {} as never });
    await store.putLedger('A', { sk: 'LEDGER#2', occurrence: {} as never });
    await store.setLedgerGen('A', 'LEDGER#2', 3);
    await store.putView('A', emptyView('cmdb'));
    await store.putHead({
      assetId: 'A',
      assetType: 'vs',
      headShard: 'H01',
      sources: ['cmdb'],
      assignGen: 2,
    });
    // A view's three items go in one transaction, which returns nothing anyway.
    const written = sent.flatMap((c): Record<string, any>[] =>
      c.input.TransactItems
        ? c.input.TransactItems.map((i: any) => i.Put)
        : [{ ...c.input, returns: c.input.ReturnValues }],
    );
    for (const w of written) expect(w.TableName).toBe('inv-g2');
    expect(written.filter((w) => 'returns' in w && w.returns !== 'NONE')).toEqual([]);
    expect(written.map((w) => w.Item ?? w.Key)).toEqual([
      { pk: 'ID#a', sk: 'CLAIM', assetId: 'A', version: 1, raws: ['x'], rawOverflow: true },
      { pk: 'ID#a', sk: 'ASSET#A', assetId: 'A', raws: ['x', 'y'] },
      { pk: 'TYPE#virtual-system', sk: 'ASSET#A', assetId: 'A' },
      { pk: 'ASSET#A', sk: 'LEDGER#1', gen: 2, occurrence: {} },
      { pk: 'ASSET#A', sk: 'LEDGER#2', occurrence: {} },
      { pk: 'ASSET#A', sk: 'LEDGER#2' },
      {
        pk: 'ASSET#A',
        sk: 'SRC#cmdb#VALUES',
        sourceId: 'cmdb',
        part: 'VALUES',
        version: 1,
        values: {},
      },
      {
        pk: 'ASSET#A',
        sk: 'SRC#cmdb#ORIGINS',
        sourceId: 'cmdb',
        part: 'ORIGINS',
        version: 1,
        origins: {},
      },
      { pk: 'ASSET#A', sk: 'SRC#cmdb#ARTIFACTS', sourceId: 'cmdb', part: 'ARTIFACTS', version: 1 },
      { pk: 'ASSET#A', sk: 'HEAD' },
    ]);
    expect(sent.at(-1)!.input.ExpressionAttributeValues[':s']).toEqual(new Set(['cmdb']));
    // Holders by compare-and-swap on what was read: absent, or exactly the same holder.
    expect(sent[0]!.input.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(sent[1]!.input.ConditionExpression).toBe(
      'assetId = :a AND raws = :r AND attribute_not_exists(rawOverflow)',
    );
    expect(sent[1]!.input.ExpressionAttributeValues).toEqual({ ':a': 'A', ':r': ['x'] });
  });

  it('reports a lost compare-and-swap on a holder, and a lost race for the run phase', async () => {
    const lost = stub(() => {
      throw Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' });
    });
    expect(
      await lost.store.putHolder(
        { pk: 'ID#a', sk: 'CLAIM' },
        { assetId: 'A', raws: ['x', 'y'], version: 1 },
        { assetId: 'A', raws: ['x'], rawOverflow: true },
      ),
    ).toBe('conflict');
    expect(lost.sent[0]!.input.ConditionExpression).toContain('rawOverflow = :t');
    expect(await lost.store.putRun('r', { phase: 'views' }, 'identity')).toBe('conflict');
    expect(lost.sent[1]!.input.ConditionExpression).toBe('phase = :p');
    const ok = stub(() => ({}));
    expect(await ok.store.putRun('r', { phase: 'config' }, 'config')).toBe('ok');
    expect(await ok.store.putShard('r', 7, { shard: 7 }, { token: 'T', now: 'N' })).toBe('ok');
    expect(ok.sent[1]!.input.Item).toMatchObject({ pk: 'REBUILD#r', sk: 'SHARD#007', shard: 7 });
    // Saving: only while this invocation holds the lease.
    expect(ok.sent[1]!.input.ConditionExpression).toBe('lease.#t = :t');
    expect(ok.sent[1]!.input.ExpressionAttributeValues).toEqual({ ':t': 'T' });
    // Claiming: only the checkpoint read, with its lease free, expired or this one.
    await ok.store.putShard('r', 7, { shard: 7 }, { token: 'T', now: 'N', claimSeq: 4 });
    expect(ok.sent[2]!.input.ConditionExpression).toBe(
      '#s = :seq AND (attribute_not_exists(lease) OR lease.#u < :now OR lease.#t = :t)',
    );
    expect(ok.sent[2]!.input.ExpressionAttributeValues).toEqual({
      ':seq': 4,
      ':t': 'T',
      ':now': 'N',
    });
    await ok.store.putShard('r', 7, { shard: 7 }, { token: 'T', now: 'N', claimSeq: null });
    expect(ok.sent[3]!.input.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(await lost.store.putShard('r', 7, { shard: 7 }, { token: 'T', now: 'N' })).toBe('lost');
  });

  it('creates a head once per type and reports a type conflict', async () => {
    const ok = stub();
    expect(await ok.store.ensureHead('A', 'vs')).toBe('ok');
    expect(ok.sent[0]!.input.ConditionExpression).toBe(
      'attribute_not_exists(pk) OR assetType = :t',
    );
    expect(
      await stub(() => err('ConditionalCheckFailedException')).store.ensureHead('A', 'vs'),
    ).toBe('type-conflict');
    await expect(stub(() => err('Throttled')).store.ensureHead('A', 'vs')).rejects.toThrow(
      'Throttled',
    );
  });

  it('reads holders, ledger pages, type pages and heads from the target', async () => {
    const { store } = stub((cmd) => {
      if (cmd.constructor.name === 'QueryCommand') {
        const pk = cmd.input.ExpressionAttributeValues[':pk'];
        if (String(pk).startsWith('TYPE#'))
          return {
            Items: [
              { pk: 'TYPE#vs', sk: 'ASSET#A', assetId: 'A' },
              // Passed on as stored, for the run to check.
              { pk: 'TYPE#vs', sk: 'ASSET#B', assetId: 7 },
              { pk: 'TYPE#vs', sk: 'ASSET#C' },
            ],
            LastEvaluatedKey: { k: 1 },
          };
        return {
          Items: [
            { sk: 'LEDGER#1', gen: 1, occurrence: { sourceId: 's' } },
            { sk: 'LEDGER#2', occurrence: {} },
          ],
          LastEvaluatedKey: { k: 2 },
        };
      }
      if (cmd.input.Key.sk === 'HEAD')
        return {
          Item: {
            assetType: 'vs',
            headShard: 'H1',
            sources: new Set(['b', 'a']),
            assignGen: 2,
            viewsVersion: 1,
            mergeGen: 4,
            rebuiltBy: 'r',
          },
        };
      return { Item: { assetId: 'A', raws: ['x'], version: 1 } };
    });
    expect(await store.getHolder({ pk: 'ID#a', sk: 'CLAIM' })).toEqual({
      assetId: 'A',
      raws: ['x'],
      version: 1,
    });
    expect(await store.queryLedger('A', { k: 0 })).toEqual({
      entries: [
        { sk: 'LEDGER#1', gen: 1, occurrence: { sourceId: 's' } },
        { sk: 'LEDGER#2', occurrence: {} },
      ],
      cursor: { k: 2 },
    });
    expect(await store.listTypeAssets('vs', { k: 0 })).toEqual({
      entries: [
        { pk: 'TYPE#vs', sk: 'ASSET#A', assetId: 'A' },
        { pk: 'TYPE#vs', sk: 'ASSET#B', assetId: 7 },
        { pk: 'TYPE#vs', sk: 'ASSET#C' },
      ],
      cursor: { k: 1 },
    });
    expect(await store.getHead('A')).toEqual({
      assetId: 'A',
      assetType: 'vs',
      headShard: 'H1',
      sources: ['a', 'b'],
      assignGen: 2,
      viewsVersion: 1,
      mergeGen: 4,
      rebuiltBy: 'r',
    });
    const empty = stub(() => ({}));
    expect(await empty.store.getHolder({ pk: 'x', sk: 'y' })).toBeUndefined();
    expect(await empty.store.getHead('A')).toBeUndefined();
    expect(await empty.store.queryLedger('A')).toEqual({ entries: [] });
    expect(await empty.store.listTypeAssets('vs')).toEqual({ entries: [] });
    expect(await stub(() => ({ Item: { sources: 'odd' } })).store.getHead('A')).toMatchObject({
      sources: [],
      assignGen: 0,
    });
  });

  it('publishes in one transaction conditional on rebuiltBy and the pointers', async () => {
    const { store, sent } = stub();
    const p = {
      assetId: 'A',
      runId: 'r',
      state: { viewsVersion: 1, foldedGen: 2, targetKey: 't' },
      blocked: false,
      current: { assetId: 'A' },
      pointers: { schemaRevision: '1', registryVersion: 'v' },
      index: [{ pk: 'IDX#server#hostname', sk: '=web-01#ASSET#A', assetId: 'A' }],
      mergeGen: 5,
      changes: [{ pk: 'CHANGE#A', sk: '000000000005#0', kind: 'rebuild', fields: [] }],
    };
    expect(await store.publish(p)).toBe('ok');
    const items = sent[0]!.input.TransactItems;
    // The index entries and the run's history entry go to the fresh target in one transaction.
    expect(items).toHaveLength(6);
    expect(items[4].Put).toEqual({
      TableName: 'inv-g2',
      Item: { pk: 'IDX#server#hostname', sk: '=web-01#ASSET#A', assetId: 'A' },
    });
    expect(items[5].Put).toEqual({
      TableName: 'inv-g2',
      Item: { pk: 'CHANGE#A', sk: '000000000005#0', kind: 'rebuild', fields: [] },
      ConditionExpression: 'attribute_not_exists(pk)',
    });
    // Published one above the copied history, and only from there.
    expect(items[0].Update.ConditionExpression).toBe(
      'attribute_exists(pk) AND attribute_not_exists(rebuiltBy) AND mergeGen = :m',
    );
    expect(items[0].Update.ExpressionAttributeValues).toMatchObject({ ':m': 4, ':m1': 5 });
    expect(items[0].Update.UpdateExpression).toContain('REMOVE mergeBlocked');
    expect(items[1].Put).toMatchObject({
      TableName: 'inv-g2',
      Item: { pk: 'ASSET#A', sk: 'CURRENT', assetId: 'A' },
    });
    expect(items[2].ConditionCheck).toMatchObject({
      TableName: 'ctl',
      ExpressionAttributeValues: { ':r': 1 },
    });
    expect(items[3].ConditionCheck).toMatchObject({
      TableName: 'ctl',
      ExpressionAttributeValues: { ':reg': 'v' },
    });
    const blocked = stub();
    await blocked.store.publish({ ...p, blocked: true });
    expect(blocked.sent[0]!.input.TransactItems[0].Update.UpdateExpression).toContain(
      'mergeBlocked = :st',
    );
    expect(await stub(() => err('TransactionCanceledException')).store.publish(p)).toBe('conflict');
    await expect(stub(() => err('Throttled')).store.publish(p)).rejects.toThrow('Throttled');
  });

  it('tells contention from a refusal when a publish is cancelled', async () => {
    const cancel = (codes: string[]) =>
      stub(() =>
        Object.assign(new Error('x'), {
          name: 'TransactionCanceledException',
          CancellationReasons: codes.map((Code) => ({ Code })),
        }),
      ).store.publish({
        assetId: 'A',
        runId: 'r',
        state: { viewsVersion: 1, foldedGen: 1, targetKey: 'k' },
        blocked: false,
        current: {},
        pointers: { schemaRevision: '1', registryVersion: 'v' },
        index: [],
        mergeGen: 1,
        changes: [],
      });
    expect(await cancel(['None', 'None', 'TransactionConflict', 'None'])).toBe('contended');
    expect(await cancel(['ConditionalCheckFailed', 'None', 'TransactionConflict', 'None'])).toBe(
      'conflict',
    );
    expect(await cancel(['None', 'None', 'ConditionalCheckFailed', 'None'])).toBe('conflict');
    expect(await cancel([])).toBe('conflict');
  });
});

describe('compareInventories', () => {
  const head = (target: string, extra: Record<string, unknown> = {}): Item => ({
    pk: 'ASSET#A',
    sk: 'HEAD',
    assetId: 'A',
    sources: new Set(['b', 'a']),
    assignGen: 3,
    // The head's merge generation is the run entry's (the `run` item below).
    mergeGen: 1,
    mergedState: { targetKey: target },
    ...extra,
  });
  /** The rebuild's own history entry for asset A, which every rebuilt asset has exactly one of. */
  const run: Item = {
    pk: 'CHANGE#A',
    sk: '000000000001#0',
    kind: 'rebuild',
    mergeGen: 1,
    part: 0,
    parts: 1,
    runId: 'r',
  };
  const current = (registryVersion: string, value = 'x'): Item => ({
    pk: 'ASSET#A',
    sk: 'CURRENT',
    registryVersion,
    attributes: { f: { value, provenance: { sourceId: 's', registryVersion } }, g: { value: 1 } },
  });

  it('ignores housekeeping: generations, versions, guards, pending markers, merge state', () => {
    const a: Item[] = [
      head('t', { foldedGen: 3, viewsVersion: 9, projectPendingAt: 'x' }),
      { pk: 'ASSET#A', sk: 'LEDGER#1', gen: 5, occurrence: {} },
      { pk: 'ASSET#A', sk: 'SRC#s#VALUES', version: 7, values: {} },
      { pk: 'ID#x', sk: 'CLAIM', assetId: 'A', version: 4, raws: ['x'] },
      { pk: 'ID#y', sk: 'GUARD', generation: 9 },
      { pk: 'PENDING#A', sk: '000000000001' },
    ];
    const b: Item[] = [
      head('t', { assignGen: 1, sources: new Set(['a', 'b']), rebuiltBy: 'r' }),
      { pk: 'ASSET#A', sk: 'LEDGER#1', gen: 1, occurrence: {} },
      { pk: 'ASSET#A', sk: 'SRC#s#VALUES', version: 1, values: {} },
      { pk: 'ID#x', sk: 'CLAIM', assetId: 'A', version: 1, raws: ['x'] },
      run,
    ];
    expect(compareInventories(a, b)).toEqual({
      equal: true,
      differences: [],
      differenceCount: 0,
      olderRules: 0,
      history: { copied: 0, runItems: 1, notCarried: 0 },
      items: { old: 4, new: 5 },
    });
  });

  it('names items missing on either side and items that differ, keeping at most 50', () => {
    const a: Item[] = [
      { pk: 'TYPE#vs', sk: 'ASSET#A', assetId: 'A' },
      { pk: 'ID#x', sk: 'ASSET#A', raws: ['x'] },
    ];
    const b: Item[] = [
      { pk: 'TYPE#vs', sk: 'ASSET#B', assetId: 'B' },
      { pk: 'ID#x', sk: 'ASSET#A', raws: ['y'] },
    ];
    const r = compareInventories(a, b);
    expect(r.equal).toBe(false);
    expect(r.differences).toEqual([
      `only in the original: type listing ${ref('TYPE#vs', 'ASSET#A')}`,
      `differs: identifier ${ref('ID#x', 'ASSET#A')}`,
      `only in the rebuild: type listing ${ref('TYPE#vs', 'ASSET#B')}`,
    ]);
    const many = Array.from({ length: 60 }, (_, i) => ({ pk: `TYPE#vs`, sk: `ASSET#${i}` }));
    const r2 = compareInventories(many, []);
    expect(r2.differences).toHaveLength(50);
    expect(r2.differenceCount).toBe(60);
  });

  it('compares a record merged under older rules without its version stamps, but still its values', () => {
    const same = compareInventories(
      [head('1|old|m'), current('old')],
      [head('1|new|m'), current('new'), run],
    );
    expect(same).toMatchObject({ equal: true, olderRules: 1 });
    const value = compareInventories(
      [head('1|old|m'), current('old', 'x')],
      [head('1|new|m'), current('new', 'y'), run],
    );
    expect(value.differences).toEqual([`differs: current record ${ref('ASSET#A', 'CURRENT')}`]);
    // Under the same rules, a stamp difference is a real difference.
    expect(
      compareInventories([head('t'), current('old')], [head('t'), current('new'), run]).equal,
    ).toBe(false);
    expect(
      compareInventories(
        [head('t'), { pk: 'ASSET#A', sk: 'CURRENT' }],
        [head('u'), { pk: 'ASSET#A', sk: 'CURRENT' }, run],
      ).equal,
    ).toBe(true);
  });

  it('requires every original history entry copied unchanged, and one run entry per asset', () => {
    const entry = (gen: number, extra: Record<string, unknown> = {}): Item => ({
      pk: 'CHANGE#A',
      sk: `${String(gen).padStart(12, '0')}#0`,
      kind: 'merge',
      mergeGen: gen,
      part: 0,
      parts: 1,
      fields: [{ field: 'f' }],
      ...extra,
    });
    const rebuilt = (gen: number, extra: Record<string, unknown> = {}) =>
      entry(gen, { kind: 'rebuild', runId: 'r2', fields: [], ...extra });
    // The rebuilt head sits at its run entry's generation, one above the copied history.
    const at = (gen: number) => head('t', { mergeGen: gen });
    const copied = [entry(1), entry(2), entry(3, { kind: 'rebuild', runId: 'r1' })];
    const original = [head('t'), ...copied];
    const ok = compareInventories(original, [at(4), ...copied, rebuilt(4)]);
    expect(ok.differences).toEqual([]);
    expect(ok).toMatchObject({ equal: true, history: { copied: 3, runItems: 1, notCarried: 0 } });
    // A two-part run entry is one entry.
    const two = [rebuilt(4, { parts: 2 }), rebuilt(4, { sk: '000000000004#1', part: 1, parts: 2 })];
    expect(compareInventories(original, [at(4), ...copied, ...two]).equal).toBe(true);
    const r = (items: Item[]) => compareInventories(original, items).differences;
    expect(r([at(4), entry(1), copied[2]!, rebuilt(4)])).toEqual([
      `only in the original: history entry ${ref('CHANGE#A', '000000000002#0')}`,
    ]);
    expect(r([at(4), entry(1), entry(2, { fields: [] }), copied[2]!, rebuilt(4)])).toEqual([
      `differs: history entry ${ref('CHANGE#A', '000000000002#0')}`,
    ]);
    expect(r([at(4), ...copied])).toEqual([
      `an asset with a malformed id (${keyRef('A')}) has 0 rebuild entries in its history, not 1`,
    ]);
    expect(r([at(5), ...copied, rebuilt(4), rebuilt(5)])).toEqual([
      `an asset with a malformed id (${keyRef('A')}) has 2 rebuild entries in its history, not 1`,
    ]);
    // Only the run's own kind may be added: never a merge entry the original lacks.
    expect(r([at(4), ...copied, rebuilt(4), entry(5)])).toEqual([
      `only in the rebuild: history entry ${ref('CHANGE#A', '000000000005#0')}`,
    ]);
    expect(r([at(4), ...copied, rebuilt(4), { ...rebuilt(1), pk: 'CHANGE#B' }])).toEqual([
      `a rebuild entry for an asset with a malformed id (${keyRef('B')}), which has no head`,
    ]);
    // A run entry missing a part, or of two runs, does not pass.
    expect(r([at(4), ...copied, two[0]!])).toEqual([
      `an asset with a malformed id (${keyRef('A')}): its rebuild entry is missing a part or mixes runs`,
    ]);
    expect(r([at(4), ...copied, two[0]!, { ...two[1]!, runId: 'other' }])).toEqual([
      `an asset with a malformed id (${keyRef('A')}): its rebuild entry is missing a part or mixes runs`,
    ]);
    // A head left behind its run entry would make the next merge collide with it.
    expect(r([at(0), ...copied, rebuilt(4)])).toEqual([
      `an asset with a malformed id (${keyRef('A')}): its head is at generation 0, not its rebuild entry's 4`,
    ]);
    // A run entry below the copied history is not after it.
    expect(
      compareInventories([head('t'), entry(1), entry(5)], [at(3), entry(1), entry(5), rebuilt(3)])
        .differences,
    ).toEqual([
      `an asset with a malformed id (${keyRef('A')}): its rebuild entry is not above its copied history`,
    ]);
  });

  it("after a restore, counts the original's history instead of comparing it", () => {
    const original = [
      head('t'),
      { pk: 'CHANGE#A', sk: '000000000001#0', kind: 'merge', mergeGen: 1, part: 0, parts: 1 },
    ];
    const restored = {
      pk: 'CHANGE#A',
      sk: '000000000001#0',
      kind: 'restore',
      mergeGen: 1,
      part: 0,
      parts: 1,
      runId: 'r',
    };
    expect(compareInventories(original, [head('t'), restored], { restore: true })).toMatchObject({
      equal: true,
      history: { copied: 0, runItems: 1, notCarried: 1 },
    });
    // Without the option, the same tables differ: a rebuild must carry history.
    expect(compareInventories(original, [head('t'), restored]).equal).toBe(false);
    // A restore's entry is `restore`, never `rebuild`.
    expect(
      compareInventories(original, [head('t'), { ...restored, kind: 'rebuild' }], {
        restore: true,
      }).equal,
    ).toBe(false);
  });
});

describe('compareInventories and the field index', () => {
  const head = (targetKey: string): Item => ({
    pk: 'ASSET#A',
    sk: 'HEAD',
    assetId: 'A',
    mergeGen: 1,
    mergedState: { targetKey },
  });
  const entry = (sk: string): Item => ({ pk: 'IDX#vs#deviceName', sk, assetId: 'A' });

  it('compares index entries, except those of an asset merged under an older engine', () => {
    // Same rules: a missing or different entry is a real difference.
    const run: Item = {
      pk: 'CHANGE#A',
      sk: '000000000001#0',
      kind: 'rebuild',
      mergeGen: 1,
      part: 0,
      parts: 1,
      runId: 'r',
    };
    const exact = compareInventories(
      [head('1|r|merge-2'), entry('=web-01#ASSET#A')],
      [head('1|r|merge-2'), entry('=web-02#ASSET#A'), run],
    );
    expect(exact.differences).toEqual([
      `only in the original: search entry ${ref('IDX#vs#deviceName', '=web-01#ASSET#A')}`,
      `only in the rebuild: search entry ${ref('IDX#vs#deviceName', '=web-02#ASSET#A')}`,
    ]);
    // A merge-1 original has no entries; the rebuild's are not held against it, and the
    // record's mergeEngineVersion stamp is compared away like the other rule stamps.
    const older = compareInventories(
      [head('1|r|merge-1'), { pk: 'ASSET#A', sk: 'CURRENT', mergeEngineVersion: 'merge-1' }],
      [
        head('1|r|merge-2'),
        { pk: 'ASSET#A', sk: 'CURRENT', mergeEngineVersion: 'merge-2' },
        entry('=web-01#ASSET#A'),
        run,
      ],
    );
    expect(older).toMatchObject({ equal: true, olderRules: 1 });
  });
});

describe('compare-cli and the proof of a rebuilt table', () => {
  const schema = compileSchema({
    schemaVersion: '1.0',
    name: 'compare',
    assetTypes: [{ name: 'vs', label: 'VS' }],
    identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
    fields: [
      { name: 'deviceName', label: 'Name', type: 'string', searchable: true, sortable: true },
    ],
  });
  const [A, B, GONE, OTHER] = ['1', '2', '3', '4'].map((n) => n.padStart(26, '0')) as [
    string,
    string,
    string,
    string,
  ];
  const RUN = {
    runId: 'r',
    version: 2,
    ...CLAIM,
    claimed: true,
    targetTable: 'inv-g2',
    phase: 'done',
    schemaRevision: '3',
    registryVersion: '7',
    targetKey: targetKeyOf('3', '7'),
    counts: { assets: 2, published: 1, alreadyPublished: 1, ledgerEntries: 2 } as Record<
      string,
      number
    >,
  };
  const rules = targetKeyOf('3', '7');
  const stamps = {
    schemaRevision: '3',
    schemaVersion: '1.0',
    registryVersion: '7',
    mergeEngineVersion: 'merge-2',
  };
  const origin = {
    sourceId: 'cmdb',
    observationId: 'o',
    instance: 'i',
    receivedAt: 't',
    observedAt: 't',
    rule: 'priority:deviceName',
    frozenSchemaRevision: '1',
    frozenSchemaVersion: '1.0',
  };
  const record = (id: string, name?: string): Item => ({
    pk: `ASSET#${id}`,
    sk: 'CURRENT',
    assetId: id,
    assetType: 'vs',
    attributes: name ? { deviceName: { value: name, provenance: { ...origin, ...stamps } } } : {},
    ...stamps,
  });
  const RECEIPT = {
    ...CLAIM,
    runId: 'r',
    region: 'us-east-1',
    mode: 'repair',
    control: 'ctl',
    target: 'inv-g2',
    more: 1,
  };
  /** A table as the scan gives it: in pages, here of three items. */
  async function* pages(items: Item[] | Promise<Item[]>) {
    const all = await items;
    for (let i = 0; i < all.length; i += 3) yield all.slice(i, i + 3);
  }
  /** A small rebuilt table: two assets, one of them without the indexed value. */
  const rebuilt = (): Item[] => [
    { pk: 'REBUILD#OWNER', sk: 'RUN', runId: 'r', ...CLAIM },
    ...[record(A, 'web-01'), record(B)].flatMap((c): Item[] => [
      {
        pk: c.pk,
        sk: 'HEAD',
        assetId: c.assetId,
        assetType: 'vs',
        mergeGen: 1,
        rebuiltBy: 'r',
        mergedState: { targetKey: rules },
      },
      c,
      {
        pk: `CHANGE#${String(c.assetId)}`,
        sk: '000000000001#0',
        assetId: c.assetId,
        kind: 'rebuild',
        mergeGen: 1,
        part: 0,
        parts: 1,
        runId: 'r',
      },
      ...indexItems(c, schema).map((e) => ({ ...e })),
      { pk: c.pk, sk: `LEDGER#${String(c.assetId)}`, occurrence: {} },
      { pk: c.pk, sk: 'SRC#cmdb#VALUES', values: {} },
      { pk: 'TYPE#vs', sk: c.pk, assetId: c.assetId },
      { pk: `ID#k#${String(c.assetId)}`, sk: 'CLAIM', assetId: c.assetId },
      { pk: 'ID#host#web-01', sk: c.pk, assetId: c.assetId },
    ]),
  ];
  /** The original: merged under older rules, so its search entries say nothing about the rebuild's. */
  const original = (): Item[] =>
    rebuilt()
      .filter((i) => !i.pk.startsWith('IDX#') && !i.pk.startsWith('CHANGE#'))
      .map((i) =>
        i.sk === 'HEAD' ? { ...i, rebuiltBy: 'before', mergedState: { targetKey: 'old' } } : i,
      )
      .map((i) => (i.sk === 'RUN' ? { ...i, runId: 'before', token: 'e'.repeat(32) } : i));
  const run = async (
    over: Partial<ComparePorts> = {},
    items: Item[] = rebuilt(),
    args = ['us-east-1', 'inv', 'inv-g2', '--control', 'ctl', '--run-id', 'r', '--claim', 'f'],
  ) => {
    const lines: string[] = [];
    const code = await main(
      args,
      {
        scan: (t) => pages(t === 'inv' ? original() : items),
        tableId: async () => CLAIM.targetTableId,
        run: async () => RUN,
        schema: async () => schema,
        readFile: async () => JSON.stringify(RECEIPT),
        ...over,
      },
      (l) => lines.push(l),
    );
    const text = lines.join('\n');
    return { code, text, json: text.startsWith('{') ? JSON.parse(text) : undefined };
  };

  it('passes a rebuilt table whose content, run and search entries all agree', async () => {
    const r = await run();
    expect(r.json).toMatchObject({ equal: true, problemCount: 0, olderRules: 2, indexEntries: 2 });
    expect(r.code).toBe(0);
  });

  it('fails on a search entry that is missing, extra, orphaned or names another asset, whatever the original holds', async () => {
    const isEntry = (i: Item) => i.pk.startsWith('IDX#');
    const cases: [string, Item[]][] = [
      ['is missing', rebuilt().filter((i) => !(isEntry(i) && i.assetId === A))],
      ['is missing', rebuilt().filter((i) => !(isEntry(i) && i.sk.startsWith('~')))],
      [
        'no record gives',
        [...rebuilt(), { pk: 'IDX#vs#deviceName', sk: `=old#ASSET#${A}`, assetId: A }],
      ],
      [
        'no record gives',
        [...rebuilt(), { pk: 'IDX#vs#deviceName', sk: `=x#ASSET#${GONE}`, assetId: GONE }],
      ],
      ['another asset', rebuilt().map((i) => (isEntry(i) ? { ...i, assetId: OTHER } : i))],
    ];
    for (const [why, items] of cases) {
      const r = await run({}, items);
      expect(r.code, why).toBe(1);
      expect(r.json.equal).toBe(false);
      expect(r.json.problems.join('\n')).toContain(why);
      // The comparison with the original alone passes every entry that names an asset it knows.
      if (items.every((i) => i.assetId !== GONE && i.assetId !== OTHER))
        expect(r.json.differences).toEqual([]);
    }
  });

  it('fails on an asset this run did not publish, under its rules, whole', async () => {
    const change = (sk: string, over: Record<string, unknown>) =>
      rebuilt().map((i) => (i.pk === `ASSET#${A}` && i.sk === sk ? { ...i, ...over } : i));
    const without = (sk: string) =>
      rebuilt().filter((i) => !(i.pk === `ASSET#${A}` && i.sk === sk));
    for (const [why, items] of [
      ['was not published by run r', change('HEAD', { rebuiltBy: 'other' })],
      ['not merged under the run', change('HEAD', { mergedState: { targetKey: 'old' } })],
      ['has no current record', without('CURRENT')],
      ['no head', without('HEAD')],
      ['names another asset', change('CURRENT', { assetId: OTHER })],
      ['as its owner', rebuilt().filter((i) => i.sk !== 'RUN')],
      ['as its owner', rebuilt().map((i) => (i.sk === 'RUN' ? { ...i, runId: 'x' } : i))],
      [
        'as its owner',
        rebuilt().map((i) => (i.sk === 'RUN' ? { ...i, token: 'f'.repeat(32) } : i)),
      ],
    ] as [string, Item[]][]) {
      const r = await run({}, items);
      expect(r.code, why).toBe(1);
      expect(r.json.problems.join('\n')).toContain(why);
    }
    // Another run's entry usually is in another part than its asset; here both are in one.
    const foreign = rebuilt().map((i) => (i.pk === `CHANGE#${A}` ? { ...i, runId: 'other' } : i));
    expect(tableProblems(rebuilt(), RUN as unknown as ProofRun, schema).problems).toEqual([]);
    expect(tableProblems(foreign, RUN as unknown as ProofRun, schema).problems).toEqual([
      `asset ${A} has no whole history entry of run r at its own generation`,
    ]);
    for (const over of [{ runId: 'other' }, { kind: 'merge' }, { mergeGen: 2 }, { parts: 2 }]) {
      const history = rebuilt().map((i) => (i.pk === `CHANGE#${A}` ? { ...i, ...over } : i));
      const r = await run({}, history);
      expect(r.code).toBe(1);
      expect(r.json.problems).toEqual([
        `asset ${A} has no whole history entry of run r at its own generation`,
      ]);
    }
    const many = tableProblems(
      Array.from({ length: 60 }, (_, n) => ({ pk: 'IDX#vs#x', sk: `=${n}#ASSET#A` })),
      RUN,
      schema,
    );
    expect(many).toMatchObject({ count: 63 });
    expect(many.problems).toHaveLength(50);
  });

  it("fails before it scans anything when the record is not the finished run's", async () => {
    let scans = 0;
    const scan = () => {
      scans++;
      return pages([]);
    };
    const bad: [string, unknown][] = [
      ['is not in the control table', undefined],
      ['another version', { ...RUN, version: undefined }],
      ['names another run', { ...RUN, runId: 'x' }],
      ['another caller', { ...RUN, token: 'f'.repeat(32) }],
      ['another table', { ...RUN, targetTableId: 'another-table' }],
      ['never claimed', { ...RUN, claimed: false }],
      ['stopped', { ...RUN, stopped: { phase: 'views', reason: 'x' } }],
      ['it is not finished', { ...RUN, phase: 'views' }],
      ['not a repair', { ...RUN, mode: 'restore' }],
      ['does not fill inv-g2', { ...RUN, targetTable: 'inv-g3' }],
      ['names no schema', { ...RUN, registryVersion: undefined }],
      ['did not run under the rules', { ...RUN, targetKey: undefined }],
      ['did not run under the rules', { ...RUN, targetKey: '3|7|merge-9' }],
    ];
    for (const [why, record] of bad) {
      const r = await run({ scan, run: async () => record });
      expect(r.code, why).toBe(1);
      expect(r.json.problems.join('\n')).toContain(why);
    }
    // Nor when the receipt is for something else, though its token and table id are the run's.
    for (const [name, value] of [
      ['runId', 'x'],
      ['region', 'eu-west-1'],
      ['mode', 'restore'],
      ['control', 'a-copy-of-ctl'],
      ['target', 'inv-g3'],
    ] as const) {
      const readFile = async () => JSON.stringify({ ...RECEIPT, [name]: value });
      const r = await run({ scan, readFile });
      expect(r.code, name).toBe(1);
      expect(r.json.problems).toEqual([
        expect.stringMatching(`^the receipt is for another run or table: its ${name} is not `),
      ]);
    }
    const again = await run({ scan, tableId: async () => 'another-table' });
    expect(again.json.problems).toEqual(['run r: inv-g2 was deleted and made again since']);
    const gone = await run({ scan, tableId: async () => undefined });
    expect(gone.code).toBe(1);
    const noSchema = await run({ scan, schema: async () => undefined });
    expect(noSchema.json.problems).toEqual(["the run's schema revision 3 is missing"]);
    expect(scans).toBe(0);
  });

  it('fails on anything lost or left over, also without an original to compare with', async () => {
    const alone = ['us-east-1', '--rebuilt-only', 'inv-g2', '--control', 'ctl', '--run-id', 'r'];
    const only = async (items: Item[], counts = RUN.counts) =>
      run({ run: async () => ({ ...RUN, counts }) }, items, [...alone, '--claim', 'f']);
    expect((await only(rebuilt())).json).toMatchObject({ equal: true, problemCount: 0 });
    const without = (gone: (i: Item) => boolean) => rebuilt().filter((i) => !gone(i));
    const ofB = (i: Item) => [i.pk, i.sk, String(i.assetId)].some((v) => v.includes(B));
    const cases: [string, Item[]][] = [
      ['has 0 assets; the run made 2 and published 2', rebuilt().slice(0, 1)],
      ['has 1 assets; the run made 2 and published 2', without(ofB)],
      ['has 1 ledger entries; the run made 2', without((i) => i.sk === `LEDGER#${B}`)],
      [`asset ${B} is not listed under its type`, without((i) => i.pk === 'TYPE#vs' && ofB(i))],
      ...(
        [
          { pk: 'TYPE#vs', sk: `ASSET#${GONE}`, assetId: GONE },
          { pk: 'TYPE#other', sk: `ASSET#${A}`, assetId: A },
        ] as Item[]
      ).map((i): [string, Item[]] => ['1 type listing entries name no asset', [...rebuilt(), i]]),
      ...(
        [
          { pk: `ASSET#${GONE}`, sk: 'SRC#cmdb#VALUES' },
          { pk: 'ID#k#stray', sk: 'CLAIM', assetId: GONE },
          { pk: 'ID#host#stray', sk: `ASSET#${GONE}` },
          { pk: `CHANGE#${GONE}`, sk: '000000000001#0', kind: 'rebuild', mergeGen: 1 },
          { pk: `ASSET#${GONE}`, sk: 'LEDGER#x' },
        ] as Item[]
      ).map((i): [string, Item[]] => ['its asset is not there', [...rebuilt(), i]]),
      ...(
        [
          { pk: 'PENDING#1', sk: 'x' },
          { pk: 'ID#k#1', sk: 'GUARD' },
          { pk: `ASSET#${A}`, sk: 'NOTE' },
          { pk: 'REBUILD#OWNER', sk: 'OTHER' },
        ] as Item[]
      ).map((i): [string, Item[]] => ['makes no such item', [...rebuilt(), i]]),
    ];
    for (const [why, items] of cases) {
      const r = await only(items);
      expect(r.code, why).toBe(1);
      expect(r.json.problems.join('\n')).toContain(why);
    }
    const lost = await only(rebuilt(), { ...RUN.counts, alreadyPublished: 0 });
    expect(lost.json.problems).toEqual(['the table has 2 assets; the run made 2 and published 1']);
    const more = await only(rebuilt(), { ...RUN.counts, assets: 3 });
    expect(more.json.problems).toEqual(['the table has 2 assets; the run made 3 and published 2']);
  });

  it('fails on a record published under other rules, or that is not a whole record', async () => {
    const alone = ['us-east-1', '--rebuilt-only', 'inv-g2', '--control', 'ctl', '--run-id', 'r'];
    const withRecord = (over: Record<string, unknown>, head: Record<string, unknown> = {}) =>
      rebuilt().map((i) =>
        i.pk !== `ASSET#${A}`
          ? i
          : i.sk === 'CURRENT'
            ? { ...i, ...over }
            : i.sk === 'HEAD'
              ? { ...i, ...head }
              : i,
      );
    const value = (provenance: unknown) => ({ deviceName: { value: 'web-01', provenance } });
    const rulesWrong = "was not merged under the run's rules";
    for (const [why, items] of [
      [rulesWrong, withRecord({ schemaRevision: '2' })],
      [rulesWrong, withRecord({ schemaVersion: '0.9' })],
      [rulesWrong, withRecord({ registryVersion: undefined })],
      [rulesWrong, withRecord({ mergeEngineVersion: 'merge-1' })],
      ["value not merged under the run's rules", withRecord({ attributes: value({}) })],
      [
        "value not merged under the run's rules",
        withRecord({ attributes: value({ ...origin, ...stamps, mergeEngineVersion: 'merge-1' }) }),
      ],
      ...Object.keys(stamps).map((n) => [
        "value not merged under the run's rules",
        withRecord({ attributes: value({ ...origin, ...stamps, [n]: undefined }) }),
      ]),
      ...Object.keys(origin).map((n) => [
        'without its whole origin',
        withRecord({ attributes: value({ ...origin, ...stamps, [n]: undefined }) }),
      ]),
      ...[
        { ...origin, ...stamps, more: 1 },
        { default: true, rule: 'default:other', schemaRevision: '3' },
        { default: false, rule: 'default:deviceName', schemaRevision: '3' },
        { default: true, rule: 'default:deviceName', schemaRevision: '3', more: 1 },
      ].map((p) => ['without its whole origin', withRecord({ attributes: value(p) })]),
      ["is not of its head's type", withRecord({ assetType: 'nothing-known' })],
      ['is malformed', withRecord({ attributes: undefined })],
      ['is malformed', withRecord({ attributes: value(undefined) })],
      ['is malformed', withRecord({ blocked: false })],
      ['do not agree whether', withRecord({ blocked: true })],
      ['do not agree whether', withRecord({}, { mergeBlocked: { targetKey: rules } })],
      ['is malformed', withRecord({ blocked: true }, { mergeBlocked: { targetKey: rules } })],
      ...[{}, { record: 0 }, { record: 'x' }, { record: 1.5 }, { record: 1, more: 1 }].map(
        (sizes) => [
          'is malformed',
          withRecord(
            { blocked: true, attributes: undefined, sizes },
            { mergeBlocked: { targetKey: rules } },
          ),
        ],
      ),
    ] as [string, Item[]][])
      for (const args of [undefined, [...alone, '--claim', 'f']]) {
        const r = await run({}, items, args);
        expect(r.code, why).toBe(1);
        expect(r.json.problems.join('\n')).toContain(`asset ${A}: its record`);
        expect(r.json.problems.join('\n')).toContain(why);
      }
    // An unknown type gives no search entries: with those gone too, only the type tells.
    const hidden = withRecord({ assetType: 'nothing-known' }).filter(
      (i) => !(i.pk.startsWith('IDX#') && i.assetId === A),
    );
    expect((await run({}, hidden, [...alone, '--claim', 'f'])).json.problems).toEqual([
      `asset ${A}: its record is not of its head's type`,
    ]);
    // A blocked merge's envelope has no values, and a "no value" search entry.
    const envelope = { blocked: true, sizes: { record: 1 }, attributes: undefined };
    const blocked = withRecord(
      { ...envelope, schemaVersion: undefined },
      { mergeBlocked: { targetKey: rules } },
    ).map((i) => (i.pk.startsWith('IDX#') && i.assetId === A ? { ...i, sk: `~#ASSET#${A}` } : i));
    expect((await run({}, blocked, [...alone, '--claim', 'f'])).json.problems).toEqual([]);
  });

  it("fails on a listing that leads elsewhere, and on a restore's history that is not its own", async () => {
    const args = ['us-east-1', '--rebuilt-only', 'inv-g2', '--control', 'ctl', '--run-id', 'r'];
    for (const over of [{ assetId: B }, { assetId: undefined }, { more: 1 }]) {
      const items = rebuilt().map((i) =>
        i.pk === 'TYPE#vs' && i.assetId === A ? { ...i, ...over } : i,
      );
      const r = await run({}, items, [...args, '--claim', 'f']);
      expect(r.json.problems).toEqual([
        expect.stringContaining(
          `its listing is not the one a rebuild makes: type listing of asset ${A}`,
        ),
      ]);
    }
    // The same text in all, but divided otherwise between the key's two parts.
    const moved = rebuilt().map((i) =>
      i.pk === 'TYPE#vs' && i.assetId === A ? { ...i, pk: 'TYPE#vsASSET#', sk: A } : i,
    );
    expect((await run({}, moved, [...args, '--claim', 'f'])).json.problems).toContain(
      `asset ${A} is not listed under its type`,
    );
    const restored = {
      run: async () => ({ ...RUN, mode: 'restore', controlTable: 'ctl' }),
      readFile: async () => JSON.stringify({ ...RECEIPT, mode: 'restore' }),
    };
    const own = rebuilt().map((i) => (i.kind === 'rebuild' ? { ...i, kind: 'restore' } : i));
    const restore = [...args, '--claim', 'f', '--restore'];
    expect((await run(restored, own, restore)).json).toMatchObject({ equal: true });
    const entry = own.find((i) => i.pk === `CHANGE#${A}`)!;
    for (const over of [
      { sk: '000000000002#0', mergeGen: 2, runId: 'x' },
      { sk: '000000000002#0', mergeGen: 2 },
      { sk: '000000000002#0', mergeGen: 2, kind: 'merge', runId: undefined },
    ]) {
      const r = await run(restored, [...own, { ...entry, ...over }], restore);
      expect(r.json.problems).toEqual([
        expect.stringContaining(`a restore makes no such history: history entry of asset ${A}`),
      ]);
    }
    // The right entry under a key that is not its own, or naming another asset.
    for (const over of [{ sk: '000000000001#1' }, { assetId: B }]) {
      const r = await run(
        restored,
        own.map((i) => (i === entry ? { ...i, ...over } : i)),
        restore,
      );
      expect(r.json.problems).toEqual([
        `asset ${A} has no whole history entry of run r at its own generation`,
      ]);
    }
    const misnamed = own.map((i) =>
      i.pk === `ASSET#${A}` && i.sk === 'HEAD' ? { ...i, assetId: B } : i,
    );
    expect((await run(restored, misnamed, restore)).json.problems).toEqual([
      `asset ${A}: its head names another asset`,
    ]);
  });

  it('fails on a difference from the original, however sound the rebuilt table is by itself', async () => {
    const claim = (i: Item) => i.sk === 'CLAIM' && i.assetId === A;
    const r = await run(
      {},
      rebuilt().filter((i) => !claim(i)),
    );
    expect(r.json).toMatchObject({ equal: false, problemCount: 0, differenceCount: 1 });
    expect(r.code).toBe(1);
  });

  it("fails on the run's own history entry when it cannot be compared, or is not above the copied", async () => {
    const own = (i: Item) => i.pk === `CHANGE#${A}`;
    const bad = rebuilt().map((i) => (own(i) ? { ...i, changes: { x: Number.NaN } } : i));
    const r = await run({}, bad);
    expect(r.code).toBe(1);
    expect(r.json.differences).toEqual([
      expect.stringContaining(`has no canonical form, in the rebuild: history entry of asset ${A}`),
    ]);
    // Copied history is compared apart from its asset; its highest generation still counts.
    const older = { ...rebuilt().find(own)!, sk: '000000000005#0', mergeGen: 5, runId: 'before' };
    const both = await run({
      scan: (t) => pages([...(t === 'inv' ? original() : rebuilt()), older]),
    });
    expect(both.json.differences).toEqual([
      `asset ${A}: its rebuild entry is not above its copied history`,
    ]);
  });

  it('never prints an inventory value: items are named by reference', async () => {
    const secret = 'db-7.example.com\u009b31m';
    const stray: Item[] = [
      { pk: 'IDX#vs#deviceName', sk: `=${secret}#ASSET#${A}`, assetId: A },
      { pk: `ID#k#${secret}`, sk: 'CLAIM', assetId: secret },
      { pk: `TYPE#${secret}`, sk: `ASSET#${secret}` },
      { pk: `ASSET#${secret}`, sk: 'HEAD', mergeGen: secret },
      { pk: `ASSET#${secret}`, sk: `SRC#${secret}` },
      { pk: `CHANGE#${secret}`, sk: secret, kind: 'rebuild' },
      { pk: secret, sk: secret },
    ];
    const r = await run({}, [...rebuilt(), ...stray]);
    expect(r.code).toBe(1);
    expect(r.json.problemCount).toBeGreaterThan(6);
    expect(r.json.differenceCount).toBeGreaterThan(6);
    expect(r.text).not.toContain('example.com');
    expect(r.text).toContain(
      `no record gives this: search entry of asset ${A} (${keyRef({ pk: stray[0]!.pk, sk: stray[0]!.sk })})`,
    );
  });

  it('fails when the table is made again while it is read', async () => {
    let n = 0;
    const r = await run({ tableId: async () => (n++ === 0 ? CLAIM.targetTableId : 'new') });
    expect(r.code).toBe(1);
    expect(r.json.problems[0]).toContain('during the comparison');
  });

  it("checks a restore against its own control table, and leaves the original's history out", async () => {
    const args = [
      ...['us-east-1', 'inv', 'inv-g2', '--control', 'ctl', '--run-id', 'r', '--claim', 'f'],
      '--restore',
    ];
    const restored = { ...RUN, mode: 'restore', controlTable: 'ctl' };
    const readFile = async () => JSON.stringify({ ...RECEIPT, mode: 'restore' });
    const items = rebuilt().map((i) => (i.kind === 'rebuild' ? { ...i, kind: 'restore' } : i));
    expect((await run({ readFile, run: async () => restored }, items, args)).code).toBe(0);
    const other = await run(
      { readFile, run: async () => ({ ...restored, controlTable: 'x' }) },
      items,
      args,
    );
    expect(other.json.problems).toEqual(['run r: its control table is not ctl']);
    expect((await run({ readFile }, items, args)).json.problems).toEqual([
      'run r: it is not a restore',
      'run r: its control table is not ctl',
    ]);
  });

  it('proves a rebuilt table alone when there is no original to compare it with', async () => {
    const args = [
      ...['us-east-1', '--rebuilt-only', 'inv-g2'],
      ...['--control', 'ctl', '--run-id', 'r', '--claim', 'f'],
    ];
    const scan = (t: string) => {
      if (t !== 'inv-g2') throw new Error('gone');
      return pages(rebuilt());
    };
    const good = await run({ scan }, [], args);
    expect(good.json).toMatchObject({ equal: true, problemCount: 0, indexEntries: 2 });
    expect(good.code).toBe(0);
    const less = () => pages(rebuilt().filter((i) => !i.pk.startsWith('IDX#')));
    expect((await run({ scan: less }, [], args)).code).toBe(1);
    // With an original named as well, or without the option, it is a mistake.
    expect((await run({}, [], ['us-east-1', 'inv', ...args.slice(1)])).code).toBe(2);
  });

  it('exits 2 on bad usage, an unusable receipt, or a failed read', async () => {
    const good = [
      'us-east-1',
      'inv',
      'inv-g2',
      '--control',
      'ctl',
      '--run-id',
      'r',
      '--claim',
      'f',
    ];
    for (const args of [
      [],
      good.slice(0, 3),
      good.slice(0, 7),
      [...good, 'more'],
      [...good, '--unknown'],
      good.map((a) => (a === 'inv' ? 'a b' : a)),
      good.map((a) => (a === 'inv' ? 'inv-g2' : a)),
      good.map((a) => (a === 'r' ? '../r' : a)),
    ]) {
      const r = await run({}, [], args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.text).toMatch(/^usage/);
    }
    for (const text of ['', '{}', 'null', JSON.stringify({ token: CLAIM.token })])
      expect((await run({ readFile: async () => text })).code).toBe(2);
  });

  it('says what it could not do and the kind of error, never the text of the error', async () => {
    const secret = 'db-7.example.com';
    const fails = (over: object) => () => {
      throw Object.assign(new Error(`cannot convert ${secret}`), over);
    };
    const reading = 'cannot read the tables into temporary files';
    const cases: [Partial<ComparePorts>, string][] = [
      [{ scan: fails({ name: 'AccessDeniedException' }) }, `${reading}: AccessDeniedException`],
      [{ scan: fails({ name: secret, code: secret }) }, `${reading}: Error`],
      [{ scan: fails({ code: 'ENOSPC' }) }, `${reading}: Error ENOSPC`],
      [{ run: fails({}) }, "cannot read the run's record: Error"],
      [{ schema: fails({}) }, "cannot read the run's schema: Error"],
    ];
    for (const [over, says] of cases) {
      const r = await run(over);
      expect(r.code).toBe(2);
      expect(r.text).toBe(`compare: ${says}`);
    }
    // A value with no canonical form, a map's key among it, is a difference named by reference.
    const odd = rebuilt().map((i) => (i.sk === 'CLAIM' ? { ...i, raws: { [secret]: 1n } } : i));
    const r = await run({}, odd);
    expect(r.code).toBe(1);
    expect(r.json.differenceCount).toBe(2);
    expect(r.text).not.toContain('example.com');
  });

  it('reads a table of several pages whole, and gives no answer when a later page fails', async () => {
    const all = rebuilt();
    const asked: unknown[] = [];
    const doc = (failAt?: number) =>
      ({
        async send(cmd: Sent) {
          const n = asked.push(cmd.input) - 1;
          if (n === failAt) throw err('ThrottlingException');
          return {
            Items: all.slice(n * 4, n * 4 + 4),
            ...(n * 4 + 4 < all.length ? { LastEvaluatedKey: { n } } : {}),
          };
        },
      }) as unknown as DynamoDBDocumentClient;
    const args = ['us-east-1', '--rebuilt-only', 'inv-g2', '--control', 'ctl', '--run-id', 'r'];
    const good = await run({ scan: (t) => scanPages(doc(), t) }, [], [...args, '--claim', 'f']);
    expect(good.json).toMatchObject({ equal: true, items: { new: all.length } });
    expect(asked).toHaveLength(Math.ceil(all.length / 4));
    expect(asked[0]).toEqual({ TableName: 'inv-g2', ConsistentRead: true });
    expect(asked[1]).toEqual({
      TableName: 'inv-g2',
      ConsistentRead: true,
      ExclusiveStartKey: { n: 0 },
    });
    asked.length = 0;
    const work = mkdtempSync(join(tmpdir(), 'muster-compare-test-'));
    try {
      const cut = await run(
        { scan: (t) => scanPages(doc(1), t) },
        [],
        [...args, '--claim', 'f', '--work', work],
      );
      expect(cut.code).toBe(2);
      expect(cut.text).toBe(
        'compare: cannot read the tables into temporary files: ThrottlingException',
      );
      expect(readdirSync(work)).toEqual([]);
    } finally {
      rmSync(work, { recursive: true });
    }
  });
});

describe('the temporary files of a comparison (spool.ts)', () => {
  const inFolder = (check: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'muster-spool-test-'));
    try {
      check(dir);
    } finally {
      rmSync(dir, { recursive: true });
    }
  };

  it('gives back every item, sets and binary values too, with a bucket at a time in memory', () =>
    inFolder((dir) => {
      const spool = new Spool(dir, 'r');
      const items: Item[] = Array.from({ length: 3000 }, (_, n) => ({
        pk: `ASSET#${n % 40}`,
        sk: `LEDGER#${n}`,
        set: new Set(['b', 'a']),
        bytes: new Uint8Array([n % 256]),
        text: 'secret-value'.repeat(500),
      }));
      for (const i of items) spool.add('new', i);
      spool.add('old', items[0]!);
      const parts = [...spool.parts()];
      const back = parts.map((p) => p.new);
      expect(Math.max(...back.map((b) => b.length))).toBeLessThan(200);
      const byKey = (a: Item, b: Item) => (a.sk < b.sk ? -1 : 1);
      expect(back.flat().sort(byKey)).toEqual([...items].sort(byKey));
      expect(parts[bucketOf(items[0]!, 'r')]!.old).toEqual([items[0]]);
      // Private, and unreadable without the key, which is only in this process.
      const folder = join(dir, readdirSync(dir)[0]!);
      expect(statSync(folder).mode & 0o077).toBe(0);
      const files = readdirSync(folder);
      expect(files.length).toBeGreaterThan(1);
      for (const f of files) {
        expect(statSync(join(folder, f)).mode & 0o077).toBe(0);
        expect(readFileSync(join(folder, f)).includes('secret-value')).toBe(false);
      }
      spool.close();
      expect(readdirSync(dir)).toEqual([]);
    }));

  it('refuses a file cut short, changed, or put in the place of another', () =>
    inFolder((dir) => {
      const spool = new Spool(dir, 'r');
      const item = { pk: 'x', sk: 'LEDGER#1', text: 'v'.repeat(300_000) };
      const bucket = bucketOf(item, 'r');
      spool.add('new', item);
      spool.add('new', item);
      spool.add('old', item);
      spool.add('old', item);
      const file = (t: string) => join(dir, readdirSync(dir)[0]!, `${t}-${bucket}`);
      const whole = readFileSync(file('new'));
      expect([...spool.parts()][bucket]!.new).toHaveLength(2);
      const long = Buffer.from(whole);
      // Less than the file holds, but more than any one chunk of it.
      long.writeUInt32BE(400_000, 0);
      const changed = Buffer.from(whole);
      changed[1000]! ^= 1;
      const half = whole.length / 2;
      const swapped = Buffer.concat([whole.subarray(half), whole.subarray(0, half)]);
      for (const bad of [
        whole.subarray(0, half),
        whole.subarray(0, -1),
        changed,
        long,
        swapped,
        readFileSync(file('old')),
      ]) {
        writeFileSync(file('new'), bad);
        expect(() => [...spool.parts()]).toThrow(bad === long ? 'file was changed' : undefined);
      }
      spool.close();
    }));

  it('divides a bucket that is too large to hold, until every part is small', () =>
    inFolder((dir) => {
      // One asset with a long history and ledger, in both tables, and another asset beside it.
      const id = '1'.padStart(26, '0');
      const of = (asset: string): Item[] => [
        { pk: `ASSET#${asset}`, sk: 'HEAD' },
        { pk: `ASSET#${asset}`, sk: 'CURRENT' },
        { pk: `CHANGE#${asset}`, sk: '000000009999#0', runId: 'r' },
      ];
      const long = Array.from({ length: 600 }, (_, n): Item => ({
        pk: n % 2 ? `CHANGE#${id}` : `ASSET#${id}`,
        sk: n % 2 ? `${String(n).padStart(12, '0')}#0` : `LEDGER#${n}`,
        text: 'v'.repeat(10_000),
      }));
      const spool = new Spool(dir, 'r', 40_000);
      for (const side of ['old', 'new'] as const)
        for (const i of [...of(id), ...of('2'.padStart(26, '0')), ...long]) spool.add(side, i);
      const sizes: number[] = [];
      const seen: string[] = [];
      const keys = (items: Item[]) => items.map((i) => JSON.stringify([i.pk, i.sk])).sort();
      for (const p of spool.parts()) {
        sizes.push(JSON.stringify([p.old, p.new]).length);
        // The same keys from both tables are in the same part, and an asset's own items too.
        expect(keys(p.old)).toEqual(keys(p.new));
        for (const h of p.new.filter((i) => i.sk === 'HEAD'))
          expect(p.new.filter((i) => i.pk.endsWith(h.pk.slice(6)) && !i.text)).toHaveLength(3);
        seen.push(...keys(p.new));
      }
      expect(Math.max(...sizes)).toBeLessThan(45_000);
      expect(seen).toHaveLength(606);
      expect(new Set(seen).size).toBe(606);
      spool.close();
    }));

  it("keeps an asset's items together, and spreads one asset's ledger, history and identifiers", () => {
    const id = '1'.padStart(26, '0');
    const together: Item[] = [
      { pk: `ASSET#${id}`, sk: 'HEAD' },
      { pk: `ASSET#${id}`, sk: 'SRC#a#VALUES' },
      { pk: `CHANGE#${id}`, sk: '000000000001#0', runId: 'r' },
      { pk: 'TYPE#vs', sk: `ASSET#${id}`, assetId: 'other' },
      { pk: 'IDX#vs#x', sk: `=a#ASSET#${id}`, assetId: 'other' },
    ];
    expect(new Set(together.map((i) => bucketOf(i, 'r'))).size).toBe(1);
    const ledger = Array.from({ length: 500 }, (_, n) => ({
      pk: `ASSET#${id}`,
      sk: `LEDGER#${n}`,
    }));
    const history = ledger.map((_, n) => ({ pk: `CHANGE#${id}`, sk: `${n}#0`, runId: 'older' }));
    const lookups = ledger.map((_, n) => ({ pk: `ID#k${n}`, sk: `ASSET#${id}`, assetId: id }));
    const claims = ledger.map((_, n) => ({ pk: `ID#k${n}`, sk: 'CLAIM', assetId: id }));
    for (const many of [ledger, history, lookups, claims])
      expect(new Set(many.map((i) => bucketOf(i, 'r'))).size).toBeGreaterThan(BUCKETS / 2);
  });
});

describe('rebuild handler', () => {
  it('validates the request and runs one step with the invocation time left', async () => {
    const store = new FakeRebuildStore(new FakeProcessingStore());
    const h = createRebuildHandler({
      store,
      targetTable: 't',
      shards: 2,
      now: () => new Date('2026-10-18T00:00:00Z'),
      log: silentLog,
    });
    const ctx = { getRemainingTimeInMillis: () => 10 * 60_000 };
    await expect(h({ action: 'drop', runId: 'r' }, ctx)).rejects.toThrow(/expected/);
    await expect(h(null, ctx)).rejects.toThrow(/expected/);
    await expect(
      h({ action: 'continue', runId: 'r', shard: 0.5, claim: CLAIM }, ctx),
    ).rejects.toThrow(/expected/);
    await expect(
      h({ action: 'continue', runId: 'r', shard: 2, claim: CLAIM }, ctx),
    ).rejects.toThrow(/shard must be an integer from 0 to 1/);
    // No start or continue without a whole claim; a malformed one is refused for a status too.
    for (const claim of [undefined, {}, { ...CLAIM, token: 'short' }, { token: CLAIM.token }]) {
      await expect(h({ action: 'start', runId: 'r', claim }, ctx)).rejects.toThrow(/expected/);
      await expect(h({ action: 'continue', runId: 'r', claim }, ctx)).rejects.toThrow(/expected/);
    }
    await expect(h({ action: 'status', runId: 'r', claim: {} }, ctx)).rejects.toThrow(/expected/);
    for (const bad of [{ token: 'a'.repeat(31) }, { token: 'A'.repeat(64) }, { targetTableId: '' }])
      await expect(
        h({ action: 'start', runId: 'r', claim: { ...CLAIM, ...bad } }, ctx),
      ).rejects.toThrow(/expected/);
    await expect(h({ action: 'status', runId: 'r' }, ctx)).rejects.toThrow(/does not exist/);
    const s = await h({ action: 'start', runId: 'r', claim: CLAIM }, ctx);
    // An empty deployment has no schema pointer: the run stops at once and says why.
    expect(s.stopped).toMatchObject({
      phase: 'config',
      reason: expect.stringContaining('pointer is missing'),
    });
  });
});

describe('DynamoRebuildStore: belief history', () => {
  it("reads the live table's history and current record strongly, and copies into the target", async () => {
    const { store, sent } = stub(
      (cmd, n) =>
        n === 0
          ? {
              Items: [{ pk: 'CHANGE#A', sk: '000000000001#0', mergeGen: 1 }],
              LastEvaluatedKey: { x: 1 },
            }
          : n === 1
            ? { Item: { pk: 'ASSET#A', sk: 'CURRENT', assetId: 'A' } }
            : {},
      'inv-g1',
    );
    expect(await store.queryLiveChanges('A', { pk: 'CHANGE#A', sk: '0' })).toEqual({
      items: [{ pk: 'CHANGE#A', sk: '000000000001#0', mergeGen: 1 }],
      cursor: { x: 1 },
    });
    expect(sent[0]!.input).toEqual({
      TableName: 'inv-g1',
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': 'CHANGE#A' },
      ConsistentRead: true,
      ExclusiveStartKey: { pk: 'CHANGE#A', sk: '0' },
    });
    expect(await store.getLiveCurrent('A')).toEqual({ pk: 'ASSET#A', sk: 'CURRENT', assetId: 'A' });
    expect(sent[1]!.input).toMatchObject({
      TableName: 'inv-g1',
      Key: { pk: 'ASSET#A', sk: 'CURRENT' },
      ConsistentRead: true,
    });
    // Only a current record's own attributes: the role may read nothing else in the live table.
    expect(Object.values(sent[1]!.input.ExpressionAttributeNames as object).sort()).toEqual(
      [...CURRENT_ATTRIBUTES].sort(),
    );
    expect(await store.putChange({ pk: 'CHANGE#A', sk: '000000000001#0', mergeGen: 1 })).toBe(
      'written',
    );
    // History is copied only where its key is absent, never over an existing entry.
    expect(sent[2]!.input).toEqual({
      TableName: 'inv-g2',
      Item: { pk: 'CHANGE#A', sk: '000000000001#0', mergeGen: 1 },
      ConditionExpression: 'attribute_not_exists(pk)',
      ReturnValues: 'NONE',
    });
    await store.setMergeGen('A', 7);
    expect(sent[3]!.input).toMatchObject({
      TableName: 'inv-g2',
      Key: { pk: 'ASSET#A', sk: 'HEAD' },
      UpdateExpression: 'SET mergeGen = :g',
      ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(rebuiltBy)',
      ExpressionAttributeValues: { ':g': 7 },
    });
  });

  it('answers exists when a copied history key is taken, and reads it back strongly', async () => {
    const taken = stub(() => err('ConditionalCheckFailedException'));
    expect(await taken.store.putChange({ pk: 'CHANGE#A', sk: '000000000001#0' })).toBe('exists');
    await expect(
      stub(() => err('Throttled')).store.putChange({ pk: 'CHANGE#A', sk: 'x' }),
    ).rejects.toThrow('Throttled');
    const read = stub(() => ({ Item: { pk: 'CHANGE#A', sk: '000000000001#0', mergeGen: 1 } }));
    expect(await read.store.getChange({ pk: 'CHANGE#A', sk: '000000000001#0' })).toEqual({
      pk: 'CHANGE#A',
      sk: '000000000001#0',
      mergeGen: 1,
    });
    expect(read.sent[0]!.input).toEqual({
      TableName: 'inv-g2',
      Key: { pk: 'CHANGE#A', sk: '000000000001#0' },
      ConsistentRead: true,
    });
  });

  it('refuses to read history when it was given no live table, as in a restore', async () => {
    const { store, sent } = stub();
    await expect(store.queryLiveChanges('A')).rejects.toThrow('no live inventory table');
    await expect(store.getLiveCurrent('A')).rejects.toThrow('no live inventory table');
    expect(sent).toHaveLength(0);
  });
});
