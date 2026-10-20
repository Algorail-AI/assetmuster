/* eslint-disable @typescript-eslint/no-explicit-any -- these tests assert on SDK command and response shapes */
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { S3Client } from '@aws-sdk/client-s3';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import { dynamoPorts, main } from '../src/rebuild/control-copy-cli.js';
import type { ControlCopyPorts } from '../src/rebuild/control-copy.js';
import { createRebuildHandler, restoreStage } from '../src/rebuild/handler.js';
import { DynamoRebuildStore } from '../src/rebuild/store.js';
import { silentLog } from './fakes.js';
import { FakeProcessingStore } from './processing-fakes.js';
import { FakeRestoreStore } from './rebuild-fakes.js';

interface Sent {
  constructor: { name: string };
  input: Record<string, any>;
}

function client(answer: (cmd: Sent) => unknown = () => ({})) {
  const sent: Sent[] = [];
  return {
    sent,
    send: async (cmd: Sent) => {
      sent.push(cmd);
      const r = answer(cmd);
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

const err = (name: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(name), { name, ...extra });

function store(answer?: (cmd: Sent) => unknown) {
  const c = client(answer);
  const s = new DynamoRebuildStore(
    c as unknown as DynamoDBDocumentClient,
    c as unknown as S3Client,
    { observations: 'obs-g2', control: 'ctl-g2', evidenceBucket: 'bucket', target: 'inv-g2' },
  );
  return { store: s, sent: c.sent };
}

const occ = { sourceId: 's', observationId: 'o', instance: 'i' };

describe('DynamoRebuildStore: restore writes', () => {
  it('puts an observations item only where its key is absent, returning nothing', async () => {
    const { store: s, sent } = store();
    expect(await s.putObservationsItem({ pk: 'TODO#s#o', sk: 'i', receivedAt: 'r' })).toBe(
      'written',
    );
    expect(sent[0]!.constructor.name).toBe('PutCommand');
    expect(sent[0]!.input).toEqual({
      TableName: 'obs-g2',
      Item: { pk: 'TODO#s#o', sk: 'i', receivedAt: 'r' },
      ConditionExpression: 'attribute_not_exists(pk)',
      ReturnValues: 'NONE',
    });
    const taken = store(() => err('ConditionalCheckFailedException'));
    expect(await taken.store.putObservationsItem({ pk: 'a', sk: 'b' })).toBe('exists');
    const broken = store(() => err('ProvisionedThroughputExceededException'));
    await expect(broken.store.putObservationsItem({ pk: 'a', sk: 'b' })).rejects.toThrow(
      'Provisioned',
    );
  });

  it('reads observations and control items strongly', async () => {
    const { store: s, sent } = store(() => ({ Item: { pk: 'a', sk: 'b', x: 1 } }));
    expect(await s.getObservationsItem({ pk: 'a', sk: 'b' })).toEqual({ pk: 'a', sk: 'b', x: 1 });
    expect(await s.getControlItem({ pk: 'REBUILD#r', sk: 'CONTROLCOPY' })).toBeDefined();
    expect(sent.map((c) => [c.input.TableName, c.input.ConsistentRead])).toEqual([
      ['obs-g2', true],
      ['ctl-g2', true],
    ]);
    expect(await store(() => ({})).store.getControlItem({ pk: 'a', sk: 'b' })).toBeUndefined();
  });

  it('puts a review as a transaction of one, conditioned on absence', async () => {
    const { store: s, sent } = store();
    expect(await s.putReview({ pk: 'REVIEW#2026-10', sk: 'x', status: 'open' })).toBe('written');
    expect(sent[0]!.constructor.name).toBe('TransactWriteCommand');
    expect(sent[0]!.input.TransactItems).toEqual([
      {
        Put: {
          TableName: 'ctl-g2',
          Item: { pk: 'REVIEW#2026-10', sk: 'x', status: 'open' },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      },
    ]);
    const cancel = (code: string) =>
      err('TransactionCanceledException', { CancellationReasons: [{ Code: code }] });
    expect(
      await store(() => cancel('ConditionalCheckFailed')).store.putReview({ pk: 'a', sk: 'b' }),
    ).toBe('exists');
    await expect(
      store(() => cancel('TransactionConflict')).store.putReview({ pk: 'a', sk: 'b' }),
    ).rejects.toThrow('TransactionCanceledException');
    await expect(
      store(() => err('AccessDenied')).store.putReview({ pk: 'a', sk: 'b' }),
    ).rejects.toThrow('AccessDenied');
  });
});

describe('restoreStage', () => {
  const tables = { observationsTable: 'm-dev-observations-g2', controlTable: 'm-dev-control-g2' };
  const live = {
    MUSTER_RESTORE_LIVE_OBSERVATIONS_TABLE: 'm-dev-observations',
    MUSTER_RESTORE_LIVE_CONTROL_TABLE: 'm-dev-control',
  };

  it('is undefined for a repair rebuild, and the stage for a restore', () => {
    expect(restoreStage({}, tables)).toBeUndefined();
    expect(restoreStage({ MUSTER_REBUILD_MODE: 'repair' }, tables)).toBeUndefined();
    expect(
      restoreStage(
        { MUSTER_REBUILD_MODE: 'restore', MUSTER_REBUILD_STAGE: 'observations', ...live },
        tables,
      ),
    ).toBe('observations');
    // In the inventory stage the fresh generations are the live ones.
    expect(
      restoreStage({ MUSTER_REBUILD_MODE: 'restore', MUSTER_REBUILD_STAGE: 'inventory' }, tables),
    ).toBe('inventory');
  });

  it('refuses a malformed mode or stage, and the observations stage on a live table', () => {
    expect(() => restoreStage({ MUSTER_REBUILD_MODE: 'x' }, tables)).toThrow(/repair or restore/);
    expect(() => restoreStage({ MUSTER_REBUILD_MODE: 'restore' }, tables)).toThrow(
      /observations or inventory/,
    );
    const obs = { MUSTER_REBUILD_MODE: 'restore', MUSTER_REBUILD_STAGE: 'observations' };
    expect(() => restoreStage(obs, tables)).toThrow(/needs the live table names/);
    expect(() =>
      restoreStage(
        { ...obs, ...live, MUSTER_RESTORE_LIVE_CONTROL_TABLE: tables.controlTable },
        tables,
      ),
    ).toThrow(/was given a live table/);
    expect(() =>
      restoreStage(
        { ...obs, ...live, MUSTER_RESTORE_LIVE_OBSERVATIONS_TABLE: tables.observationsTable },
        tables,
      ),
    ).toThrow(/was given a live table/);
  });

  it('hands the restore settings to the runner', async () => {
    const rs = new FakeRestoreStore(new FakeProcessingStore());
    const h = createRebuildHandler({
      store: rs,
      targetTable: 'inv-g2',
      shards: 1,
      now: () => new Date('2026-10-18T09:00:00.000Z'),
      log: silentLog,
      restore: { stage: 'inventory', observationsTable: 'o', controlTable: 'c', store: rs },
    });
    await expect(
      h({ action: 'start', runId: 'r' }, { getRemainingTimeInMillis: () => 0 }),
    ).rejects.toThrow(/observations stage/);
  });
});

describe('control-copy-cli', () => {
  const ok: ControlCopyPorts = {
    scanSource: async () => ({ items: [] }),
    scanFresh: async () => ({ items: [] }),
    putFresh: async () => 'written',
    getFresh: async () => undefined,
    decisionArchived: async () => false,
    now: () => new Date('2026-10-18T09:00:00.000Z'),
  };
  const args = ['us-east-1', 'm-dev-control-recovery-r1', 'm-dev-control-g2', 'bucket-1', 'r1'];

  it('copies, printing the report', async () => {
    const out: string[] = [];
    expect(
      await main(
        args,
        () => ok,
        (l) => out.push(l),
      ),
    ).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({ runId: 'r1', copied: 0 });
  });

  it('refuses bad arguments and a fresh table that is not a later control generation', async () => {
    const out: string[] = [];
    expect(
      await main(
        args.slice(1),
        () => ok,
        (l) => out.push(l),
      ),
    ).toBe(2);
    expect(
      await main(
        [...args.slice(0, 4), 'bad id'],
        () => ok,
        (l) => out.push(l),
      ),
    ).toBe(2);
    expect(
      await main(
        [args[0]!, args[1]!, 'm-dev-control', 'bucket-1', 'r1'],
        () => ok,
        (l) => out.push(l),
      ),
    ).toBe(2);
    expect(
      await main(
        [args[0]!, 'm-dev-control-g2', 'm-dev-control-g2', 'bucket-1', 'r1'],
        () => ok,
        (l) => out.push(l),
      ),
    ).toBe(2);
    expect(out.at(-1)).toMatch(/later control generation/);
  });

  it('exits 1 on a refusal and 2 on a failure', async () => {
    const out: string[] = [];
    const refusing = { ...ok, scanSource: async () => ({ items: [{ pk: { S: 'x' } }] }) };
    expect(
      await main(
        args,
        () => refusing,
        (l) => out.push(l),
      ),
    ).toBe(1);
    expect(out.at(-1)).toMatch(/refused: an item has no string key/);
    const failing = {
      ...ok,
      scanSource: async () => {
        throw new Error('AccessDenied');
      },
    };
    expect(
      await main(
        args,
        () => failing,
        (l) => out.push(l),
      ),
    ).toBe(2);
    expect(out.at(-1)).toMatch(/failed: AccessDenied/);
  });

  it('scans and reads strongly, puts only where absent, and asks S3 for decision archives', async () => {
    const ddb = client((cmd) => {
      if (cmd.constructor.name === 'ScanCommand')
        return cmd.input.ExclusiveStartKey
          ? { Items: [] }
          : { Items: [{ pk: { S: 'a' } }], LastEvaluatedKey: { pk: { S: 'a' } } };
      if (cmd.constructor.name === 'GetItemCommand') return { Item: { pk: { S: 'a' } } };
      if (cmd.input.Item?.pk?.S === 'taken') throw err('ConditionalCheckFailedException');
      if (cmd.input.Item?.pk?.S === 'broken') throw err('InternalServerError');
      return {};
    });
    const s3 = client((cmd) =>
      cmd.input.Key === 'decisions/auto/missing.json'
        ? err('NoSuchKey')
        : cmd.input.Key === 'decisions/auto/denied.json'
          ? Object.assign(err('AccessDenied'), { $metadata: { httpStatusCode: 403 } })
          : {
              ContentLength: 2,
              Body: { transformToByteArray: async () => new TextEncoder().encode('{}') },
            },
    );
    const p = dynamoPorts(
      ddb as unknown as DynamoDBClient,
      s3 as unknown as S3Client,
      'src',
      'fresh-g2',
      'bucket-1',
    );
    expect(await p.scanSource()).toEqual({
      items: [{ pk: { S: 'a' } }],
      cursor: { pk: { S: 'a' } },
    });
    expect(await p.scanFresh({ pk: { S: 'a' } })).toEqual({ items: [] });
    expect(ddb.sent.slice(0, 2).map((c) => [c.input.TableName, c.input.ConsistentRead])).toEqual([
      ['src', true],
      ['fresh-g2', true],
    ]);
    expect(await p.getFresh({ pk: 'a', sk: 'b' })).toEqual({ pk: { S: 'a' } });
    expect(ddb.sent[2]!.input).toEqual({
      TableName: 'fresh-g2',
      Key: { pk: { S: 'a' }, sk: { S: 'b' } },
      ConsistentRead: true,
    });
    expect(await p.putFresh({ pk: { S: 'new' } })).toBe('written');
    expect(ddb.sent[3]!.input).toEqual({
      TableName: 'fresh-g2',
      Item: { pk: { S: 'new' } },
      ConditionExpression: 'attribute_not_exists(pk)',
    });
    expect(await p.putFresh({ pk: { S: 'taken' } })).toBe('exists');
    await expect(p.putFresh({ pk: { S: 'broken' } })).rejects.toThrow('InternalServerError');
    expect(await p.decisionArchived('decisions/auto/found.json')).toBe(true);
    expect(await p.decisionArchived('decisions/auto/missing.json')).toBe(false);
    await expect(p.decisionArchived('decisions/auto/denied.json')).rejects.toThrow('AccessDenied');
    expect(p.now()).toBeInstanceOf(Date);
  });
});
