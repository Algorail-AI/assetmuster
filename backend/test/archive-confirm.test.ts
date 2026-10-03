import { beforeEach, describe, expect, it } from 'vitest';
import { confirmArchive, sameContent, type ConfirmDeps } from '../src/archive/confirm.js';
import { evidenceKeys } from '../src/keys.js';
import type { ItemKey } from '../src/store/types.js';
import { FakeArchiveS3, FakeArchiveTable, observation } from './archive-fakes.js';
import { silentLog } from './fakes.js';

const RECEIVED = '2026-09-01T00:00:00.000Z';
const INSTANCE = '01J0000000000000000000000A';
const HOT_DAYS = 400;
const EXPIRY = Date.parse(RECEIVED) / 1000 + HOT_DAYS * 86_400;

let table: FakeArchiveTable;
let s3: FakeArchiveS3;
let deps: ConfirmDeps;
let key: ItemKey;
const obs = observation(1, RECEIVED);
const objectKey = evidenceKeys.observation(obs.sourceId, obs.receivedAt, obs.observationId);

beforeEach(() => {
  table = new FakeArchiveTable();
  s3 = new FakeArchiveS3();
  deps = {
    observations: table,
    evidence: s3,
    observationHotDays: HOT_DAYS,
    // A late confirmation, months after receipt: expiry must still count from receipt.
    now: () => new Date('2027-03-01T00:00:00.000Z'),
    log: silentLog,
    sleep: async () => undefined,
  };
  key = table.put(obs, { instance: INSTANCE, archivePending: 'P03' });
});

const archived = () => s3.objects.set(objectKey, JSON.stringify(obs));

function expectConfirmed() {
  const it = table.get(key)!;
  expect(it.ttl).toBe(EXPIRY);
  expect(it.archivedAt).toBe('2027-03-01T00:00:00.000Z');
  expect(it.archivePending).toBeUndefined();
}
function expectUntouched() {
  const it = table.get(key)!;
  expect(it.ttl).toBeUndefined();
  expect(it.archivedAt).toBeUndefined();
  expect(it.archivePending).toBe('P03');
}

describe('confirmArchive: normal paths', () => {
  it('confirms when ingestion already wrote a matching archive, with one S3 read and no write', async () => {
    archived();
    expect(await confirmArchive(deps, key)).toBe('confirmed');
    expectConfirmed();
    expect(s3.reads).toBe(1);
    expect(s3.writes).toBe(0);
  });

  it('writes a missing archive from the item, once, then confirms', async () => {
    expect(await confirmArchive(deps, key)).toBe('confirmed');
    expect(JSON.parse(s3.objects.get(objectKey)!)).toEqual(obs);
    expect(s3.writes).toBe(1);
    expectConfirmed();
  });

  it('counts expiry from receipt, so a late confirmation never extends retention', async () => {
    archived();
    await confirmArchive(deps, key);
    expect(table.get(key)!.ttl).toBe(EXPIRY);
  });

  it('accepts an archive whose JSON keys are in a different order', async () => {
    const reordered = Object.fromEntries(Object.entries(obs).reverse());
    s3.objects.set(objectKey, JSON.stringify(reordered));
    expect(await confirmArchive(deps, key)).toBe('confirmed');
  });

  it('does nothing for a missing item, a confirmed item, or a legacy item', async () => {
    expect(await confirmArchive(deps, { pk: 'SRC#example-cmdb', sk: 'OBS#nope' })).toBe('missing');
    const legacy = table.put(observation(2), { ttl: 1 });
    expect(await confirmArchive(deps, legacy)).toBe('legacy');
    archived();
    await confirmArchive(deps, key);
    const reads = s3.reads;
    expect(await confirmArchive(deps, key)).toBe('alreadyConfirmed');
    expect(s3.reads).toBe(reads);
    expect(table.marks).toBe(1);
  });
});

describe('confirmArchive: crash at each step, then a retry', () => {
  it('crash before archival: nothing changes; the retry archives and confirms', async () => {
    s3.writeScript.push(new Error('crash: S3 unavailable'));
    await expect(confirmArchive(deps, key)).rejects.toThrow('crash');
    expectUntouched();
    expect(await confirmArchive(deps, key)).toBe('confirmed');
    expectConfirmed();
  });

  it('crash between archival and the update: the retry finds the archive and confirms', async () => {
    table.beforeMark = () => {
      table.beforeMark = undefined;
      throw new Error('crash: function timed out');
    };
    await expect(confirmArchive(deps, key)).rejects.toThrow('crash');
    expect(s3.objects.has(objectKey)).toBe(true);
    expectUntouched();
    expect(await confirmArchive(deps, key)).toBe('confirmed');
    expect(s3.writes).toBe(1); // read on retry, never rewritten
    expectConfirmed();
  });

  it('crash after the update but before the stream record is acknowledged: redelivery writes nothing', async () => {
    archived();
    expect(await confirmArchive(deps, key)).toBe('confirmed');
    const before = { ...table.get(key)! };
    expect(await confirmArchive(deps, key)).toBe('alreadyConfirmed');
    expect(table.get(key)).toEqual(before);
    expect(table.marks).toBe(1);
  });
});

describe('confirmArchive: concurrency', () => {
  it('two workers confirming the same item: one confirms, the other sees it already confirmed', async () => {
    const results = await Promise.all([confirmArchive(deps, key), confirmArchive(deps, key)]);
    expect(results.sort()).toEqual(['alreadyConfirmed', 'confirmed']);
    expect(table.marks).toBe(1);
    expect(s3.objects.size).toBe(1);
    expectConfirmed();
  });

  it('a stale worker never touches a replacement item stored at the same key', async () => {
    archived();
    table.beforeMark = (k) => {
      // The original expired and a new occurrence arrived at the same key in the meantime.
      table.items.delete(`${k.pk}|${k.sk}`);
      table.put(obs, { instance: '01J0000000000000000000000B', archivePending: 'P03' });
    };
    expect(await confirmArchive(deps, key)).toBe('replaced');
    const it = table.get(key)!;
    expect(it.instance).toBe('01J0000000000000000000000B');
    expect(it.ttl).toBeUndefined();
    expect(it.archivePending).toBe('P03');
  });

  it('an item that disappears before the update is reported missing', async () => {
    archived();
    table.beforeMark = (k) => void table.items.delete(`${k.pk}|${k.sk}`);
    expect(await confirmArchive(deps, key)).toBe('missing');
  });

  it('an S3 write race (412) with matching content confirms', async () => {
    s3.writeScript.push((k, body) => {
      s3.objects.set(k, body); // the other writer got there first, with the same bytes
      return 'exists';
    });
    expect(await confirmArchive(deps, key)).toBe('confirmed');
    expectConfirmed();
  });

  it('an S3 write race (412) with different content is a mismatch: never overwritten, never expires', async () => {
    const other = JSON.stringify({ ...obs, attributes: { hostname: 'other.example.com' } });
    s3.writeScript.push((k) => {
      s3.objects.set(k, other);
      return 'exists';
    });
    expect(await confirmArchive(deps, key)).toBe('mismatch');
    expect(s3.objects.get(objectKey)).toBe(other);
    expectUntouched();
  });

  it('throws when the condition fails for no reason it can classify', async () => {
    archived();
    // Same instance, still unconfirmed on re-read, yet the update was refused.
    deps.observations = {
      getForArchive: (k) => table.getForArchive(k),
      markArchived: async () => 'conditionFailed',
      listPending: (...a) => table.listPending(...a),
      resumeAfter: (...a) => table.resumeAfter(...a),
      oldestPending: (s) => table.oldestPending(s),
      countPending: (s) => table.countPending(s),
    };
    await expect(confirmArchive(deps, key)).rejects.toThrow('unexpectedly');
  });
});

describe('confirmArchive: archive content and S3 failures', () => {
  it('an existing archive that differs is a mismatch, and is not overwritten', async () => {
    const other = JSON.stringify({ ...obs, observedAt: '2026-01-01T00:00:00.000Z' });
    s3.objects.set(objectKey, other);
    expect(await confirmArchive(deps, key)).toBe('mismatch');
    expect(s3.writes).toBe(0);
    expect(s3.objects.get(objectKey)).toBe(other);
    expectUntouched();
  });

  it('an archive that names an inherited key (__proto__) is a mismatch, and no expiry is set', async () => {
    // Same number of attribute keys as the stored copy, but `__proto__` in place of `hostname`.
    const forged = JSON.stringify(obs).replace(
      /"attributes":\{[^}]*\}/,
      '"attributes":{"__proto__":{},"cpu_count":2}',
    );
    expect(forged).toContain('"__proto__"');
    s3.objects.set(objectKey, forged);
    expect(await confirmArchive(deps, key)).toBe('mismatch');
    expect(table.marks).toBe(0);
    expectUntouched();
  });

  it('an archive that is not JSON is a mismatch', async () => {
    s3.objects.set(objectKey, 'not json');
    expect(await confirmArchive(deps, key)).toBe('mismatch');
    expectUntouched();
  });

  it('a refused read falls back to the write-once PUT, which repairs a missing archive', async () => {
    s3.readScript.push({ kind: 'forbidden' });
    expect(await confirmArchive(deps, key)).toBe('confirmed');
    expect(s3.objects.has(objectKey)).toBe(true);
  });

  it('a refused read followed by a 412 reads again and compares', async () => {
    archived();
    s3.readScript.push({ kind: 'forbidden' });
    expect(await confirmArchive(deps, key)).toBe('confirmed');
    expect(s3.reads).toBe(2);
  });

  it('a refused read and a refused write leave the item unconfirmed', async () => {
    s3.readScript.push({ kind: 'forbidden' });
    s3.writeScript.push('forbidden');
    expect(await confirmArchive(deps, key)).toBe('failed');
    expectUntouched();
  });

  it('a 412 whose read-back is refused leaves the item unconfirmed', async () => {
    s3.writeScript.push('exists');
    s3.readScript.push({ kind: 'missing' }, { kind: 'forbidden' });
    expect(await confirmArchive(deps, key)).toBe('failed');
    expectUntouched();
  });

  it('retries a 409 with backoff, then succeeds', async () => {
    const waits: number[] = [];
    deps.sleep = async (ms) => void waits.push(ms);
    s3.writeScript.push('conflict', 'conflict');
    expect(await confirmArchive(deps, key)).toBe('confirmed');
    expect(waits).toEqual([100, 200]);
  });

  it('gives up after repeated 409s and leaves the item unconfirmed', async () => {
    s3.writeScript.push('conflict', 'conflict', 'conflict', 'conflict');
    expect(await confirmArchive(deps, key)).toBe('failed');
    expectUntouched();
  });
});

describe('sameContent', () => {
  it('compares JSON values deeply, ignoring key order and undefined members', () => {
    expect(sameContent({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(sameContent({ a: 1, u: undefined }, { a: 1 })).toBe(true);
    expect(sameContent({ a: 1 }, { a: '1' })).toBe(false);
    expect(sameContent([1, 2], [2, 1])).toBe(false);
    expect(sameContent([1], { 0: 1 })).toBe(false);
    expect(sameContent({ a: 1 }, { b: 1 })).toBe(false);
    expect(sameContent(null, {})).toBe(false);
  });
});
