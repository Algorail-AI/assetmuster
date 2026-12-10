import { readFileSync } from 'node:fs';
import {
  MAX_ADMISSION_PROBLEMS,
  MORE_PROBLEMS_LEFT_OUT,
  parseConfigText,
  UNSTORABLE_NUMBER_MESSAGE,
} from '@muster/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_ADMIN_BODY_BYTES } from '../src/admin/handler.js';
import {
  createCollector,
  deleteCollector,
  getSchema,
  getSource,
  listCollectors,
  listSources,
  putSchema,
  putSource,
  updateCollector,
  type AdminDeps,
} from '../src/admin/service.js';
import { ConcurrentUpdateError } from '../src/store/types.js';
import { FakeControlStore, FakeIdentity, silentLog } from './fakes.js';

const SCHEMA = parseConfigText(
  readFileSync(new URL('../../config/example-schema.yaml', import.meta.url), 'utf8'),
);
let control: FakeControlStore;
let identity: FakeIdentity;
let deps: AdminDeps;

beforeEach(() => {
  control = new FakeControlStore();
  identity = new FakeIdentity();
  deps = { control, identity, log: silentLog, now: () => new Date('2026-09-09T12:00:00Z') };
});

const sourceBody = {
  displayName: 'Example CMDB',
  defaultObservationMode: 'snapshot',
  allowedAssetTypes: ['virtual-system'],
  allowedFields: ['deviceName', 'subsystem'],
};

describe('admin', () => {
  it('activates a valid schema and refuses an invalid one with problems', async () => {
    expect((await getSchema(deps, 'internal')).statusCode).toBe(404);
    const ok = await putSchema(deps, SCHEMA, 'arn:example:admin');
    expect(ok.statusCode).toBe(201);
    expect(ok.body).toMatchObject({ version: 1 });
    const bad = await putSchema(deps, { schemaVersion: 'nope' });
    expect(bad.statusCode).toBe(400);
    expect((bad.body as { problems: unknown[] }).problems.length).toBeGreaterThan(0);
    expect((await getSchema(deps, 'internal')).body).toMatchObject({ version: 1 });
    expect((await putSchema(deps, SCHEMA)).body).toMatchObject({ version: 2 });
  });

  it('creates and updates a source, bumping the registry version, and validates against the schema', async () => {
    await putSchema(deps, SCHEMA);
    const created = await putSource(deps, 'example-cmdb', sourceBody, 'arn:example:admin');
    expect(created.statusCode).toBe(201);
    const v1 = control.registryVersion;
    expect(v1).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/); // a ULID: unique and time-ordered
    expect(control.history.has(`source example-cmdb ${v1}`)).toBe(true);
    expect((await getSource(deps, 'example-cmdb')).body).toMatchObject({
      source: { registryVersion: v1 },
    });
    const updated = await putSource(deps, 'example-cmdb', { ...sourceBody, enabled: false });
    expect(updated.statusCode).toBe(200);
    expect(control.registryVersion > v1).toBe(true); // the registry pointer only moves forward
    expect(control.history.size).toBe(2);
    expect((await getSource(deps, 'example-cmdb')).body).toMatchObject({
      source: { enabled: false, createdAt: '2026-09-09T12:00:00.000Z' },
    });
    expect((await listSources(deps)).body).toMatchObject({
      sources: [{ sourceId: 'example-cmdb' }],
    });

    const bad = await putSource(deps, 'example-cmdb', {
      ...sourceBody,
      allowedAssetTypes: ['spaceship'],
      allowedFields: ['nope'],
    });
    expect(bad.statusCode).toBe(400);
    expect((bad.body as { problems: { path: string }[] }).problems.map((p) => p.path)).toEqual([
      'allowedAssetTypes[0]',
      'allowedFields[0]',
    ]);
    expect((await putSource(deps, 'Bad Id', sourceBody)).statusCode).toBe(400);
    expect((await putSource(deps, 'x', { ...sourceBody, extra: 1 })).statusCode).toBe(400);
  });

  it('creates a collector with one-time credentials and refuses re-issue', async () => {
    await putSchema(deps, SCHEMA);
    await putSource(deps, 'example-cmdb', sourceBody);
    const r = await createCollector(
      deps,
      { collectorId: 'example-collector-01', displayName: 'c', sourceIds: ['example-cmdb'] },
      'arn:example:admin',
    );
    expect(r.statusCode).toBe(201);
    expect(r.body).toMatchObject({
      credentials: {
        clientId: 'client-example-collector-01',
        clientSecret: 'secret-example-collector-01',
      },
    });
    expect(await control.getCollectorByClientId('client-example-collector-01')).toMatchObject({
      collectorId: 'example-collector-01',
    });
    expect(
      (
        await createCollector(deps, {
          collectorId: 'example-collector-01',
          displayName: 'c',
          sourceIds: ['example-cmdb'],
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (await createCollector(deps, { collectorId: 'c2', displayName: 'c', sourceIds: ['ghost'] }))
        .statusCode,
    ).toBe(400);
    expect(identity.created).toEqual(['example-collector-01']);
    const listed = await listCollectors(deps);
    expect(JSON.stringify(listed.body)).not.toContain('secret-');
  });

  it('refuses a concurrent duplicate registration and revokes the extra credential', async () => {
    await putSchema(deps, SCHEMA);
    await putSource(deps, 'example-cmdb', sourceBody);
    // Simulate the race: the existence check passes, but the atomic create finds the id taken.
    const realCreate = control.createCollector.bind(control);
    control.createCollector = async (r) => {
      await realCreate({ ...r, clientId: 'client-winner' });
      return realCreate(r);
    };
    const r = await createCollector(deps, {
      collectorId: 'c7',
      displayName: 'c',
      sourceIds: ['example-cmdb'],
    });
    expect(r.statusCode).toBe(409);
    expect(identity.deleted).toEqual(['client-c7']);
    expect(await control.getCollectorByClientId('client-c7')).toBeUndefined();
    expect((await control.getCollectorByClientId('client-winner'))?.collectorId).toBe('c7');
  });

  it('rolls back the identity client when the record cannot be stored', async () => {
    await putSchema(deps, SCHEMA);
    await putSource(deps, 'example-cmdb', sourceBody);
    control.createCollector = async () => {
      throw new Error('boom');
    };
    await expect(
      createCollector(deps, { collectorId: 'c9', displayName: 'c', sourceIds: ['example-cmdb'] }),
    ).rejects.toThrow('boom');
    expect(identity.deleted).toEqual(['client-c9']);
  });
});

describe('admin (collector lifecycle)', () => {
  it('disables, re-scopes, and deletes a collector, bumping the registry each time', async () => {
    await putSchema(deps, SCHEMA);
    await putSource(deps, 'example-cmdb', sourceBody);
    await putSource(deps, 'example-scanner', sourceBody);
    await createCollector(deps, {
      collectorId: 'c1',
      displayName: 'c',
      sourceIds: ['example-cmdb'],
    });
    const off = await updateCollector(deps, 'c1', { enabled: false }, 'arn:example:admin');
    expect(off.statusCode).toBe(200);
    expect((await control.getCollector('c1'))?.enabled).toBe(false);
    const rescoped = await updateCollector(deps, 'c1', { sourceIds: ['example-scanner'] });
    expect(
      (rescoped.body as { collector: { sourceIds: string[]; enabled: boolean } }).collector,
    ).toMatchObject({ sourceIds: ['example-scanner'], enabled: false });
    expect((await updateCollector(deps, 'c1', { sourceIds: ['ghost'] })).statusCode).toBe(400);
    expect((await updateCollector(deps, 'c1', { clientId: 'x' })).statusCode).toBe(400);
    expect((await updateCollector(deps, 'nope', { enabled: true })).statusCode).toBe(404);
    const gone = await deleteCollector(deps, 'c1', 'arn:example:admin');
    expect(gone.statusCode).toBe(204);
    expect([...control.history.keys()].filter((k) => k.startsWith('collector c1 '))).toHaveLength(
      5,
    ); // create, disable, rescope, disable (the delete claims the record), delete
    expect(identity.deleted).toEqual(['client-c1']);
    expect(await control.getCollector('c1')).toBeUndefined();
    expect((await deleteCollector(deps, 'c1')).statusCode).toBe(404);
  });

  it('refuses a stale update or delete, so a concurrent change (like a revocation) cannot be undone', async () => {
    await putSchema(deps, SCHEMA);
    await putSource(deps, 'example-cmdb', sourceBody);
    await createCollector(deps, {
      collectorId: 'c1',
      displayName: 'c',
      sourceIds: ['example-cmdb'],
    });
    // A rename reads the record, then a revocation lands before the rename writes.
    const stale = (await control.getCollector('c1'))!;
    expect((await updateCollector(deps, 'c1', { enabled: false })).statusCode).toBe(200);
    control.getCollector = async () => structuredClone(stale); // the rename still holds its old read
    const rename = await updateCollector(deps, 'c1', { displayName: 'renamed' });
    expect(rename.statusCode).toBe(409);
    delete (control as Partial<typeof control>).getCollector;
    expect((await control.getCollector('c1'))?.enabled).toBe(false); // the revocation stands
    expect((await control.getCollector('c1'))?.displayName).toBe('c');
    // A delete that read the collector before it was deleted and re-created must not remove the new one.
    const before = (await control.getCollector('c1'))!;
    await deleteCollector(deps, 'c1');
    await createCollector(deps, {
      collectorId: 'c1',
      displayName: 'again',
      sourceIds: ['example-cmdb'],
    });
    control.getCollector = async () => structuredClone(before);
    const revocationsBefore = identity.deleted.length;
    expect((await deleteCollector(deps, 'c1')).statusCode).toBe(409);
    delete (control as Partial<typeof control>).getCollector;
    expect((await control.getCollector('c1'))?.displayName).toBe('again');
    expect((await control.getCollector('c1'))?.enabled).toBe(true);
    expect(identity.deleted).toHaveLength(revocationsBefore); // no credential touched before the 409
  });

  it('claims a deletion before revoking credentials, and a retried delete finishes an interrupted one', async () => {
    await putSchema(deps, SCHEMA);
    await putSource(deps, 'example-cmdb', sourceBody);
    await createCollector(deps, {
      collectorId: 'c1',
      displayName: 'c',
      sourceIds: ['example-cmdb'],
    });
    // The identity provider fails after the record was claimed (disabled).
    identity.deleteClient = async () => {
      throw new Error('cognito down');
    };
    await expect(deleteCollector(deps, 'c1')).rejects.toThrow('cognito down');
    const limbo = await control.getCollector('c1');
    expect(limbo?.enabled).toBe(false); // no access while the deletion is unfinished
    expect(limbo?.deleting).toBe(true);
    // Nothing can re-enable a claimed record: not a stale read, not a fresh one.
    expect((await updateCollector(deps, 'c1', { enabled: true })).statusCode).toBe(409);
    const fresh = (await control.getCollector('c1'))!;
    await expect(control.putCollector({ ...fresh, enabled: true })).rejects.toBeInstanceOf(
      ConcurrentUpdateError,
    );
    expect((await control.getCollector('c1'))?.enabled).toBe(false);
    delete (identity as Partial<typeof identity>).deleteClient;
    expect((await deleteCollector(deps, 'c1')).statusCode).toBe(204);
    expect(identity.deleted).toEqual(['client-c1']);
    expect(await control.getCollector('c1')).toBeUndefined();
  });

  it('rejects an over-deep default as invalid, without exhausting the stack', async () => {
    const deep = structuredClone(SCHEMA) as { fields: unknown[] };
    let value: unknown = [];
    for (let i = 0; i < 4000; i++) value = [value];
    deep.fields.push({ name: 'deep', label: 'd', type: 'object', default: value });
    const r = await putSchema(deps, deep);
    expect(r.statusCode).toBe(400);
    expect(control.schemas).toHaveLength(0);
  });

  it('measures a schema the way DynamoDB does, not by its JSON size', async () => {
    // Nested empty lists cost 4 bytes each in DynamoDB but 3 in JSON, so a valid schema can be
    // under 300 KB as JSON and over it as an item.
    const big = structuredClone(SCHEMA) as { fields: unknown[] };
    let leaf: unknown = [];
    for (let i = 0; i < 5; i++) leaf = [leaf];
    for (let i = 0; i < 200; i++)
      big.fields.push({
        name: `f${i}`,
        label: 'f',
        type: 'object',
        default: { k: Array.from({ length: 66 }, () => structuredClone(leaf)) },
      });
    expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThan(300 * 1024);
    const r = await putSchema(deps, big);
    expect(r.statusCode).toBe(413);
    expect(control.schemas).toHaveLength(0);
  });

  it('keeps history immutable: later writes never alter an earlier version', async () => {
    await putSchema(deps, SCHEMA);
    await putSource(deps, 'example-cmdb', sourceBody);
    const v1 = control.registryVersion;
    const first = structuredClone(control.history.get(`source example-cmdb ${v1}`));
    await putSource(deps, 'example-cmdb', { ...sourceBody, displayName: 'Renamed' });
    expect(control.history.get(`source example-cmdb ${v1}`)).toEqual(first);
    expect(first).toMatchObject({ displayName: 'Example CMDB', registryVersion: v1 });
  });

  it('keeps the wrong-type message for an infinite number where no number would do', async () => {
    await putSchema(deps, SCHEMA);
    const problemsFor = async (members: string) => {
      const r = await putSource(
        deps,
        'example-cmdb',
        JSON.parse(`{"displayName":"d","defaultObservationMode":"snapshot",${members}}`),
      );
      expect(r.statusCode, members).toBe(400);
      return (r.body as { problems: { path: string; message: string }[] }).problems;
    };
    // Text and true-or-false: no number would do, so no advice to send one that can be stored.
    for (const [members, path] of [
      ['"description":1e400', 'description'],
      ['"enabled":-1e400', 'enabled'],
    ]) {
      const problems = await problemsFor(members!);
      expect(problems.map((p) => p.path)).toEqual([path]);
      expect(problems[0]!.message, members).not.toBe(UNSTORABLE_NUMBER_MESSAGE);
      expect(problems[0]!.message, members).toMatch(/expected (string|boolean)/);
    }
    // A whole number is a number: there, the storage message.
    expect(await problemsFor('"defaultPriority":1e400')).toEqual([
      { path: 'defaultPriority', message: UNSTORABLE_NUMBER_MESSAGE },
    ]);
    expect(control.history.size).toBe(0);
  });

  it("refuses a source's expected update frequency that cannot be stored exactly", async () => {
    await putSchema(deps, SCHEMA);
    // As the API parses the body: literal JSON numbers.
    const withHours = (literal: string) =>
      putSource(
        deps,
        'example-cmdb',
        JSON.parse(
          `{"displayName":"d","defaultObservationMode":"snapshot","expectedUpdateFrequencyHours":${literal}}`,
        ),
      );
    const problemsOf = (r: { body: unknown }) =>
      (r.body as { problems?: { path: string; message: string }[] }).problems;
    // 1e400 parses as Infinity: refused with the same message as the rest.
    for (const literal of [
      '1e-131',
      '-1e-131',
      '9007199254740992',
      '-9007199254740992',
      '1e400',
      '-1e400',
    ]) {
      const r = await withHours(literal);
      expect(r.statusCode, literal).toBe(400);
      expect(problemsOf(r), literal).toEqual([
        { path: 'expectedUpdateFrequencyHours', message: UNSTORABLE_NUMBER_MESSAGE },
      ]);
    }
    // Storable, then the setting's own bounds: positive, at most a leap year of hours.
    for (const literal of [
      '-1e-130',
      '0',
      '1e-400',
      '9007199254740990',
      '-9007199254740990',
      '9007199254740991',
      '-9007199254740991',
    ]) {
      const r = await withHours(literal);
      expect(r.statusCode, literal).toBe(400);
      expect(problemsOf(r)?.[0]?.message, literal).not.toBe(UNSTORABLE_NUMBER_MESSAGE);
    }
    expect(control.history.size).toBe(0);
    for (const literal of ['1e-130', '8784', '0.5']) {
      const r = await withHours(literal);
      expect(r.statusCode, literal).toBeLessThan(300);
    }
  });

  it('refuses a schema holding a number that cannot be stored exactly, wherever it is', async () => {
    type Doc = { fields: unknown[]; correlation: { threshold: number } };
    const places: [string, (d: Doc) => void][] = [
      [
        "a new field's default",
        (d) => d.fields.push({ name: 'n', label: 'n', type: 'number', default: 2 ** 53 }),
      ],
      ['the correlation threshold', (d) => (d.correlation.threshold = 1e-131)],
    ];
    for (const [label, place] of places) {
      const doc = structuredClone(SCHEMA) as Doc;
      place(doc);
      const r = await putSchema(deps, doc);
      expect(r.statusCode, label).toBe(400);
      const problems = (r.body as { problems: { path: string; message: string }[] }).problems;
      expect(
        problems.map((p) => p.message),
        label,
      ).toContain(UNSTORABLE_NUMBER_MESSAGE);
    }
    expect(control.schemas).toHaveLength(0);
  });

  it('answers a schema full of numbers it cannot store with a bounded list of problems', async () => {
    // Close to the most the route reads (2 MiB), and within it: one problem a number would not
    // fit a response.
    const body = `{"schemaVersion":"1.0","assetTypes":[],"identifierTypes":[],"fields":[],"extra":[${Array(
      250_000,
    )
      .fill('-1e-131')
      .join(',')}]}`;
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_ADMIN_BODY_BYTES);
    expect(Buffer.byteLength(body)).toBeGreaterThan(0.9 * MAX_ADMIN_BODY_BYTES);
    const doc = JSON.parse(body) as unknown;
    const r = await putSchema(deps, doc);
    expect(r.statusCode).toBe(400);
    const problems = (r.body as { problems: { path: string; message: string }[] }).problems;
    expect(problems).toHaveLength(MAX_ADMISSION_PROBLEMS + 1);
    expect(problems.at(-1)).toEqual(MORE_PROBLEMS_LEFT_OUT);
    expect(problems).toContainEqual({ path: 'extra[0]', message: UNSTORABLE_NUMBER_MESSAGE });
    expect(Buffer.byteLength(JSON.stringify(r.body))).toBeLessThan(64 * 1024);
    expect(control.schemas).toHaveLength(0);
  });

  it('refuses a schema document too large for one control-table item', async () => {
    const big = structuredClone(SCHEMA) as { fields: unknown[] };
    for (let i = 0; i < 4; i++)
      big.fields.push({
        name: `f${i}`,
        label: 'f',
        type: 'enum',
        allowedValues: Array.from({ length: 500 }, (_, j) => `v${j}-` + 'x'.repeat(200)),
      });
    const r = await putSchema(deps, big);
    expect(r.statusCode).toBe(413);
    expect((r.body as { problems: { message: string }[] }).problems[0]!.message).toMatch(/bytes/);
    expect(control.schemas).toHaveLength(0);
  });
});
