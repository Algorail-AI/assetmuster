/* eslint-disable @typescript-eslint/no-explicit-any -- these tests assert on SDK command and response shapes */
import type { S3Client } from '@aws-sdk/client-s3';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import { emptyView } from '../src/processing/views.js';
import { compareInventories, type Item } from '../src/rebuild/compare.js';
import { main } from '../src/rebuild/compare-cli.js';
import { createRebuildHandler } from '../src/rebuild/handler.js';
import { DynamoRebuildStore, SCAN_ATTRIBUTES } from '../src/rebuild/store.js';
import { silentLog } from './fakes.js';
import { FakeProcessingStore } from './processing-fakes.js';
import { FakeRebuildStore } from './rebuild-fakes.js';

interface Sent {
  constructor: { name: string };
  input: Record<string, any>;
}

function stub(answer: (cmd: Sent, n: number) => unknown = () => ({})) {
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
    { observations: 'obs', control: 'ctl', evidenceBucket: 'bucket', target: 'inv-g2' },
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
    await store.putRun('r', { runId: 'r', phase: 'config', pk: 'EVIL', sk: 'X' });
    const put = sent.at(-1)!.input;
    expect(put).toMatchObject({
      TableName: 'ctl',
      ReturnValues: 'NONE',
      Item: { pk: 'REBUILD#r', sk: 'RUN', kind: 'rebuild-run', phase: 'config' },
    });
    expect(await stub(() => ({ Item: {} })).store.schemaActivatedAt(2)).toBeUndefined();
    expect(await stub(() => ({})).store.listReviews('2026-10')).toEqual({ items: [] });
  });

  it('writes only the target table, in the worker shapes, returning nothing', async () => {
    const { store, sent } = stub();
    await store.putHolder(
      { pk: 'ID#a', sk: 'CLAIM' },
      { assetId: 'A', raws: ['x'], version: 1, rawOverflow: true },
    );
    await store.putHolder({ pk: 'ID#a', sk: 'ASSET#A' }, { assetId: 'A', raws: ['x'] });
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
    for (const c of sent) {
      expect(c.input.TableName).toBe('inv-g2');
      expect(c.input.ReturnValues).toBe('NONE');
    }
    expect(sent.map((c) => c.input.Item ?? c.input.Key)).toEqual([
      { pk: 'ID#a', sk: 'CLAIM', assetId: 'A', version: 1, raws: ['x'], rawOverflow: true },
      { pk: 'ID#a', sk: 'ASSET#A', assetId: 'A', raws: ['x'] },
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
          return { Items: [{ assetId: 'A' }], LastEvaluatedKey: { k: 1 } };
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
      assetIds: ['A'],
      cursor: { k: 1 },
    });
    expect(await store.getHead('A')).toEqual({
      assetId: 'A',
      assetType: 'vs',
      headShard: 'H1',
      sources: ['a', 'b'],
      assignGen: 2,
      viewsVersion: 1,
      rebuiltBy: 'r',
    });
    const empty = stub(() => ({}));
    expect(await empty.store.getHolder({ pk: 'x', sk: 'y' })).toBeUndefined();
    expect(await empty.store.getHead('A')).toBeUndefined();
    expect(await empty.store.queryLedger('A')).toEqual({ entries: [] });
    expect(await empty.store.listTypeAssets('vs')).toEqual({ assetIds: [] });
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
    };
    expect(await store.publish(p)).toBe('ok');
    const items = sent[0]!.input.TransactItems;
    expect(items[0].Update.ConditionExpression).toBe(
      'attribute_exists(pk) AND attribute_not_exists(rebuiltBy)',
    );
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
});

describe('compareInventories', () => {
  const head = (target: string, extra: Record<string, unknown> = {}): Item => ({
    pk: 'ASSET#A',
    sk: 'HEAD',
    assetId: 'A',
    sources: new Set(['b', 'a']),
    assignGen: 3,
    mergedState: { targetKey: target },
    ...extra,
  });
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
    ];
    expect(compareInventories(a, b)).toEqual({
      equal: true,
      differences: [],
      differenceCount: 0,
      olderRules: 0,
      items: { old: 4, new: 4 },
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
      'only in the original: TYPE#vs / ASSET#A',
      'differs: ID#x / ASSET#A',
      'only in the rebuild: TYPE#vs / ASSET#B',
    ]);
    const many = Array.from({ length: 60 }, (_, i) => ({ pk: `TYPE#vs`, sk: `ASSET#${i}` }));
    const r2 = compareInventories(many, []);
    expect(r2.differences).toHaveLength(50);
    expect(r2.differenceCount).toBe(60);
  });

  it('compares a record merged under older rules without its version stamps, but still its values', () => {
    const same = compareInventories(
      [head('1|old|m'), current('old')],
      [head('1|new|m'), current('new')],
    );
    expect(same).toMatchObject({ equal: true, olderRules: 1 });
    const value = compareInventories(
      [head('1|old|m'), current('old', 'x')],
      [head('1|new|m'), current('new', 'y')],
    );
    expect(value.differences).toEqual(['differs: ASSET#A / CURRENT']);
    // Under the same rules, a stamp difference is a real difference.
    expect(compareInventories([head('t'), current('old')], [head('t'), current('new')]).equal).toBe(
      false,
    );
    expect(
      compareInventories(
        [head('t'), { pk: 'ASSET#A', sk: 'CURRENT' }],
        [head('u'), { pk: 'ASSET#A', sk: 'CURRENT' }],
      ).equal,
    ).toBe(true);
  });
});

describe('compare-cli', () => {
  it('prints the comparison and exits 0 when equal, 1 when not, 2 on bad usage or reads', async () => {
    const lines: string[] = [];
    const tables: Record<string, Item[]> = {
      a: [{ pk: 'TYPE#x', sk: 'ASSET#A' }],
      b: [{ pk: 'TYPE#x', sk: 'ASSET#A' }],
      c: [],
    };
    const scan = async (t: string) => {
      if (!(t in tables)) throw new Error('no such table');
      return tables[t]!;
    };
    expect(
      await main(
        ['us-east-1', 'aaa', 'bbb'],
        async (t) => tables[t[0]!]!,
        (l) => lines.push(l),
      ),
    ).toBe(0);
    expect(JSON.parse(lines[0]!).equal).toBe(true);
    expect(
      await main(
        ['us-east-1', 'aaa', 'ccc'],
        async (t) => tables[t[0]!]!,
        (l) => lines.push(l),
      ),
    ).toBe(1);
    expect(await main(['us-east-1', 'a b', 'ccc'], scan, (l) => lines.push(l))).toBe(2);
    expect(await main(['us-east-1'], scan, (l) => lines.push(l))).toBe(2);
    expect(await main(['us-east-1', 'zzz', 'yyy'], scan, (l) => lines.push(l))).toBe(2);
    expect(lines.at(-1)).toMatch(/cannot read the tables: no such table/);
  });
});

describe('rebuild handler', () => {
  it('validates the request and runs one step with the invocation time left', async () => {
    const store = new FakeRebuildStore(new FakeProcessingStore());
    const h = createRebuildHandler({
      store,
      targetTable: 't',
      now: () => new Date('2026-10-18T00:00:00Z'),
      log: silentLog,
    });
    const ctx = { getRemainingTimeInMillis: () => 10 * 60_000 };
    await expect(h({ action: 'drop', runId: 'r' }, ctx)).rejects.toThrow(/expected/);
    await expect(h(null, ctx)).rejects.toThrow(/expected/);
    const s = await h({ action: 'start', runId: 'r' }, ctx);
    // An empty deployment has no schema pointer: the run stops at once and says why.
    expect(s.stopped).toEqual({
      phase: 'config',
      reason: expect.stringContaining('pointer is missing'),
    });
  });
});
