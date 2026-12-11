/* eslint-disable @typescript-eslint/no-explicit-any -- these tests assert on response shapes */
/**
 * ADR-0012 per caller, on every read path: each of the five roles, the IAM path, and people with
 * several roles, against a schema with an internal, a confidential and a restricted field. A field
 * above the caller's clearance comes back masked, with no value and no provenance; a filter, sort
 * or export column on it is refused with 403 before anything is read.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  compileSchema,
  DEFAULT_CLEARANCE,
  type ClearanceMap,
  type NormalizedObservation,
  type Sensitivity,
} from '@muster/shared';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHandler as createAdminHandler } from '../src/admin/handler.js';
import { DESCRIPTIVE_FIELD_KEYS } from '../src/admin/service.js';
import { clearanceOf, loadClearance } from '../src/clearance.js';
import { indexItems } from '../src/field-index.js';
import type { Logger } from '../src/logging.js';
import { changeItems } from '../src/processing/change-log.js';
import type { ChangeItem, ChangeStore } from '../src/read/changes.js';
import { createHandler } from '../src/read/handler.js';
import type { ReviewStore, StoredReport, StoredReview } from '../src/read/review.js';
import type { SearchStore } from '../src/read/search.js';
import { maskedFields } from '../src/read/service.js';
import { FakeControlStore, FakeIdentity, readSchemaOf } from './fakes.js';

const DOCUMENT = {
  schemaVersion: '1.0',
  assetTypes: [{ name: 'server', label: 'Server' }],
  identifierTypes: [
    { name: 'vm-id', label: 'VM', strength: 'strong', namespace: { kind: 'global' } },
    {
      name: 'tag',
      label: 'Tag',
      strength: 'strong',
      namespace: { kind: 'field', field: 'owner' },
    },
    {
      name: 'badge',
      label: 'Badge',
      strength: 'strong',
      namespace: { kind: 'field', field: 'secret' },
    },
  ],
  fields: [
    {
      name: 'hostname',
      label: 'Hostname',
      type: 'string',
      searchable: true,
      sortable: true,
      includeInDefaultExport: true,
      default: 'unnamed',
    },
    {
      name: 'owner',
      label: 'Owner',
      description: 'Who to call',
      type: 'email',
      sensitivity: 'confidential',
      searchable: true,
      sortable: true,
      includeInDefaultExport: true,
      default: 'nobody@example.com',
      validation: { maxLength: 200 },
      manuallyMaintainable: true,
      merge: { strategy: 'freshest' },
    },
    {
      name: 'secret',
      label: 'Secret',
      type: 'enum',
      allowedValues: ['alpha', 'beta'],
      sensitivity: 'restricted',
      searchable: true,
      sortable: true,
      includeInDefaultExport: true,
      required: true,
      normalization: 'lowercase',
    },
  ],
};
const schema = compileSchema(DOCUMENT);

const ASSET = '01JASSET000000000000000001';
const OWNER = 'person@example.com';
const SECRET = 'beta';
const prov = { sourceId: 'cmdb', observationId: 'o-1', rule: 'precedence:x' };

function current(values: Record<string, unknown>) {
  return {
    pk: `ASSET#${ASSET}`,
    sk: 'CURRENT',
    assetId: ASSET,
    assetType: 'server',
    curationState: 'discovered',
    sources: [{ sourceId: 'cmdb' }],
    artifacts: [],
    attributes: Object.fromEntries(
      Object.entries(values).map(([k, v]) => [k, { value: v, provenance: prov }]),
    ),
  };
}
const RECORD = current({ hostname: 'h1', owner: OWNER, secret: SECRET });

const REVIEW_AT = '2026-11-04T10:00:00.000Z';
const REVIEW_ID = `R${'0'.repeat(31)}1`;
const ITEM_ID = `${REVIEW_AT}~${REVIEW_ID}`;
const REVIEW: StoredReview = {
  pk: `REVIEW#${REVIEW_AT.slice(0, 7)}`,
  sk: `${REVIEW_AT}#${REVIEW_ID}`,
  reviewId: REVIEW_ID,
  status: 'open',
  createdAt: REVIEW_AT,
  updatedAt: REVIEW_AT,
  occurrence: { sourceId: 'cmdb', observationId: 'obs-1', instance: 'i-1', receivedAt: REVIEW_AT },
  parked: { reason: 'ambiguous', candidates: [ASSET], rules: [], total: 1, candidatesHash: 'h' },
};
const REPORT: StoredReport = {
  instance: 'i-1',
  receivedAt: REVIEW_AT,
  observation: {
    sourceId: 'cmdb',
    observationId: 'obs-1',
    observedAt: REVIEW_AT,
    receivedAt: REVIEW_AT,
    assetType: 'server',
    observationMode: 'snapshot',
    scope: ['hostname', 'owner', 'secret'],
    identifiers: [
      { type: 'vm-id', namespace: '', value: 'VM-1', normalized: 'vm-1', strength: 'strong' },
      {
        type: 'tag',
        namespace: `attr:owner#${OWNER}`,
        value: 'T1',
        normalized: 'T1',
        strength: 'strong',
      },
      {
        type: 'badge',
        namespace: `attr:secret#${SECRET}`,
        value: 'B1',
        normalized: 'B1',
        strength: 'strong',
      },
    ],
    attributes: { hostname: 'h1', owner: OWNER, secret: SECRET },
    artifacts: [],
    schemaVersion: '1.0',
    schemaRevision: '1',
    sourceRegistryVersion: 'reg-1',
  } as NormalizedObservation,
};
const HISTORY: ChangeItem[] = changeItems(
  { assetId: ASSET, mergeGen: 1, kind: 'merge', at: '2026-11-04T00:00:01Z' },
  undefined,
  RECORD,
);

/** One in-memory store for every read path, counting the reads that would touch data. */
function fakeStore() {
  const reads = { index: 0, records: 0, changes: 0, reviews: 0 };
  const index = indexItems(RECORD, schema);
  const store: SearchStore & ReviewStore & ChangeStore = {
    async listType(assetType) {
      reads.index++;
      return { assetIds: assetType === 'server' ? [ASSET] : [], more: false };
    },
    async queryIndex(partition, prefix, after, descending, limit) {
      reads.index++;
      const entries = index
        .filter((e) => e.pk === partition && e.sk.startsWith(prefix))
        .filter((e) => after === undefined || (descending ? e.sk < after : e.sk > after))
        .slice(0, limit)
        .map(({ sk, assetId }) => ({ sk, assetId }));
      return { entries, done: true };
    },
    async getCurrent(ids) {
      reads.records++;
      return new Map(ids.filter((i) => i === ASSET).map((i) => [i, structuredClone(RECORD)]));
    },
    async getActiveSchema() {
      return readSchemaOf(schema);
    },
    async queryChanges() {
      reads.changes++;
      return { items: structuredClone(HISTORY) };
    },
    async listOpenReviews() {
      reads.reviews++;
      return { items: [REVIEW] };
    },
    async getReview() {
      reads.reviews++;
      return REVIEW;
    },
    async getReport() {
      reads.reviews++;
      return structuredClone(REPORT);
    },
  };
  return { store, reads };
}

function recordingLog() {
  const lines: { message: string; fields: Record<string, unknown> }[] = [];
  const make = (base: Record<string, unknown>): Logger => ({
    child: (f) => make({ ...base, ...f }),
    debug: () => undefined,
    info: (message, fields = {}) => void lines.push({ message, fields: { ...base, ...fields } }),
    warn: (message, fields = {}) => void lines.push({ message, fields: { ...base, ...fields } }),
    error: () => undefined,
  });
  return { log: make({}), lines };
}

const ISSUER = 'https://issuer.example.com/pool';
const ACCESS = { issuer: ISSUER, clientIds: ['web'] };

interface Caller {
  name: string;
  groups?: string[];
  expect: Sensitivity;
}

/** Every caller, and the ceiling the default map gives them. */
const CALLERS: Caller[] = [
  { name: 'reader', groups: ['muster-reader'], expect: 'internal' },
  { name: 'operator', groups: ['muster-operator'], expect: 'internal' },
  { name: 'steward', groups: ['muster-steward'], expect: 'confidential' },
  { name: 'auditor', groups: ['muster-auditor'], expect: 'restricted' },
  { name: 'administrator', groups: ['muster-administrator'], expect: 'restricted' },
  { name: 'IAM', expect: 'restricted' },
  {
    name: 'operator + steward',
    groups: ['muster-operator', 'muster-steward'],
    expect: 'confidential',
  },
  { name: 'reader + auditor', groups: ['muster-reader', 'muster-auditor'], expect: 'restricted' },
];

const sees = (ceiling: Sensitivity) => ({
  owner: ceiling !== 'internal',
  secret: ceiling === 'restricted',
});

/** A request as the gateway hands it over: a person's verified token, or the IAM route. */
function event(
  caller: Caller,
  routeKey: string,
  extra: Partial<APIGatewayProxyEventV2> = {},
): APIGatewayProxyEventV2 {
  const iam = !caller.groups;
  return {
    routeKey: iam ? routeKey.replace(' /v1/', ' /iam/v1/') : routeKey,
    rawPath: '/v1/x',
    headers: {},
    requestContext: {
      requestId: 'gw-1',
      authorizer: iam
        ? { iam: { userArn: 'arn:aws:iam::111122223333:role/example' } }
        : {
            jwt: {
              claims: {
                iss: ISSUER,
                token_use: 'access',
                client_id: 'web',
                sub: 'u1',
                'cognito:groups': caller.groups,
              },
            },
          },
    },
    ...extra,
  } as unknown as APIGatewayProxyEventV2;
}

function readHandler(map: ClearanceMap = DEFAULT_CLEARANCE) {
  const { store, reads } = fakeStore();
  const { log, lines } = recordingLog();
  const handler = createHandler({ store, access: ACCESS, clearance: map, log });
  const call = async (
    caller: Caller,
    routeKey: string,
    extra?: Partial<APIGatewayProxyEventV2>,
  ) => {
    const r = (await handler(event(caller, routeKey, extra))) as APIGatewayProxyStructuredResultV2;
    return { status: r.statusCode!, text: r.body ?? '', res: r };
  };
  return { call, reads, lines };
}

/** Field `name` of a response body as the caller sees it: shown with a value, or masked. */
function expectShown(field: any, shown: boolean, value: unknown, label: string) {
  if (shown) expect(field, label).toMatchObject({ value });
  else expect(field, label).toEqual({ masked: true, reason: 'clearance' });
}

describe('clearanceOf', () => {
  const user = (...roles: string[]) =>
    ({ kind: 'user', actor: 'user:u1', roles: new Set(roles) }) as any;

  it('gives each role its ceiling, IAM the administrator’s, and several roles the highest', () => {
    expect(clearanceOf(user('reader'), DEFAULT_CLEARANCE)).toBe('internal');
    expect(clearanceOf(user('operator'), DEFAULT_CLEARANCE)).toBe('internal');
    expect(clearanceOf(user('steward'), DEFAULT_CLEARANCE)).toBe('confidential');
    expect(clearanceOf(user('auditor'), DEFAULT_CLEARANCE)).toBe('restricted');
    expect(clearanceOf(user('administrator'), DEFAULT_CLEARANCE)).toBe('restricted');
    expect(clearanceOf(user('reader', 'steward'), DEFAULT_CLEARANCE)).toBe('confidential');
    expect(clearanceOf(user(), DEFAULT_CLEARANCE)).toBe('internal');
    expect(clearanceOf({ kind: 'iam', actor: 'arn' }, DEFAULT_CLEARANCE)).toBe('restricted');
  });

  it('follows the deployment’s map, the IAM path included', () => {
    const map: ClearanceMap = {
      ...DEFAULT_CLEARANCE,
      administrator: 'internal',
      reader: 'confidential',
    };
    expect(clearanceOf({ kind: 'iam', actor: 'arn' }, map)).toBe('internal');
    expect(clearanceOf(user('administrator'), map)).toBe('internal');
    expect(clearanceOf(user('reader'), map)).toBe('confidential');
  });
});

describe('maskedFields', () => {
  it('masks above the ceiling, and a field or type the schema does not define at every ceiling', () => {
    for (const ceiling of ['internal', 'confidential', 'restricted'] as const) {
      const masking = maskedFields(readSchemaOf(schema), ceiling);
      const reason = (field: string, type: unknown) => masking.value(type, field, () => '1');
      expect(reason('hostname', 'server')).toBeUndefined();
      expect(reason('owner', 'server')).toBe(ceiling === 'internal' ? 'clearance' : undefined);
      expect(reason('secret', 'server')).toBe(ceiling !== 'restricted' ? 'clearance' : undefined);
      expect(reason('notInSchema', 'server')).toBe('not-applicable');
      expect(reason('hostname', 'router')).toBe('not-applicable');
      expect(reason('hostname', undefined)).toBe('not-applicable');
      expect(reason('hostname', ['server'])).toBe('not-applicable');
      // A type the schema does not define says nothing about the caller's clearance.
      expect(reason('secret', 'router')).toBe('not-applicable');
    }
  });
});

describe.each(CALLERS)('as $name', (caller) => {
  const see = sees(caller.expect);

  it('masks the asset page’s values and provenance above the ceiling', async () => {
    const { call } = readHandler();
    const r = await call(caller, 'GET /v1/assets/{assetId}', {
      pathParameters: { assetId: ASSET },
    });
    expect(r.status).toBe(200);
    const a = JSON.parse(r.text).asset.attributes;
    expect(a.hostname).toEqual({ value: 'h1', provenance: prov });
    if (see.owner) expect(a.owner).toEqual({ value: OWNER, provenance: prov });
    else expect(a.owner).toEqual({ masked: true, reason: 'clearance' });
    if (see.secret) expect(a.secret).toEqual({ value: SECRET, provenance: prov });
    else expect(a.secret).toEqual({ masked: true, reason: 'clearance' });
    expect(r.text.includes(OWNER)).toBe(see.owner);
    expect(r.text.includes(`"${SECRET}"`)).toBe(see.secret);
  });

  it('masks the list’s summaries above the ceiling', async () => {
    const { call } = readHandler();
    const r = await call(caller, 'GET /v1/assets', { queryStringParameters: { type: 'server' } });
    expect(r.status).toBe(200);
    const a = JSON.parse(r.text).assets[0].attributes;
    expectShown(a.owner, see.owner, OWNER, 'owner');
    expectShown(a.secret, see.secret, SECRET, 'secret');
  });

  it('masks a search result’s summaries above the ceiling', async () => {
    const { call } = readHandler();
    const r = await call(caller, 'GET /v1/assets', {
      queryStringParameters: { type: 'server' },
      rawQueryString: 'type=server&where=hostname%3Aequals%3Ah1',
    });
    expect(r.status).toBe(200);
    const a = JSON.parse(r.text).assets[0].attributes;
    expectShown(a.hostname, true, 'h1', 'hostname');
    expectShown(a.owner, see.owner, OWNER, 'owner');
    expectShown(a.secret, see.secret, SECRET, 'secret');
  });

  it('searches and sorts on a cleared field, and refuses one above the ceiling before any read', async () => {
    for (const [field, shown, where] of [
      ['owner', see.owner, `owner:equals:${OWNER}`],
      ['secret', see.secret, `secret:equals:${SECRET}`],
    ] as const) {
      const { call, reads } = readHandler();
      const q = (raw: string, extra: Record<string, string> = {}) =>
        call(caller, 'GET /v1/assets', {
          queryStringParameters: { type: 'server', ...extra },
          rawQueryString: raw,
        });
      const filtered = await q(`type=server&where=${encodeURIComponent(where)}`);
      const sorted = await q('type=server', { sort: field });
      // A cursor that is not one: the refusal comes before the cursor is read.
      const cursor = await q(`type=server&where=${encodeURIComponent(where)}`, { cursor: 'junk' });
      if (shown) {
        expect(filtered.status, field).toBe(200);
        expect(JSON.parse(filtered.text).assets.map((x: any) => x.assetId)).toEqual([ASSET]);
        expect(sorted.status, field).toBe(200);
        expect(JSON.parse(sorted.text).assets.map((x: any) => x.assetId)).toEqual([ASSET]);
        expect(cursor.status, field).toBe(400);
      } else {
        for (const r of [filtered, sorted, cursor]) {
          expect(r.status, field).toBe(403);
          expect(JSON.parse(r.text).error).toBe(`you may not search on '${field}'`);
        }
        expect(reads).toEqual({ index: 0, records: 0, changes: 0, reviews: 0 });
      }
    }
  });

  it('exports cleared fields by default, refuses a named one above the ceiling, and audits the clearance', async () => {
    const { call, lines } = readHandler();
    const ok = await call(caller, 'GET /v1/assets.csv', {
      queryStringParameters: { type: 'server', header: 'name' },
    });
    expect(ok.status).toBe(200);
    const csv = Buffer.from(ok.text, 'base64').toString('utf8');
    const heading = csv.replace('﻿', '').split('\r\n')[0]!;
    const columns = [
      'hostname',
      ...(see.owner ? ['owner'] : []),
      ...(see.secret ? ['secret'] : []),
    ];
    expect(heading).toBe(['assetId', 'assetType', ...columns].map((c) => `"${c}"`).join(','));
    expect(csv.includes(OWNER)).toBe(see.owner);
    expect(csv.includes(`"${SECRET}"`)).toBe(see.secret);

    for (const [field, shown] of [
      ['owner', see.owner],
      ['secret', see.secret],
    ] as const) {
      const named = await call(caller, 'GET /v1/assets.csv', {
        queryStringParameters: { type: 'server', columns: `hostname,${field}` },
      });
      expect(named.status, field).toBe(shown ? 200 : 403);
    }

    const audit = lines.filter((l) => l.message === 'audit').map((l) => l.fields);
    const iam = !caller.groups;
    const roles = iam ? [] : caller.groups!.map((g) => g.replace('muster-', '')).sort();
    for (const a of audit)
      expect(a).toMatchObject({
        clearance: caller.expect,
        authority: iam ? 'iam' : 'user',
        roles,
      });
    // Each export logs a started line, then a finished line with its outcome.
    expect(audit[0]).toMatchObject({ action: 'inventory.export.started' });
    expect(audit[1]).toMatchObject({ action: 'inventory.export.finished', status: 200, columns });
    expect(JSON.stringify(audit)).not.toContain(OWNER);
    expect(JSON.stringify(audit)).not.toContain(`"${SECRET}"`);
  });

  it('masks history entries above the ceiling', async () => {
    const { call } = readHandler();
    const r = await call(caller, 'GET /v1/assets/{assetId}/changes', {
      pathParameters: { assetId: ASSET },
    });
    expect(r.status).toBe(200);
    const fields = JSON.parse(r.text).changes[0].fields as any[];
    const of = (name: string) => fields.find((f) => f.field === name);
    expect(of('hostname')).not.toHaveProperty('masked');
    if (see.owner) expect(of('owner')).not.toHaveProperty('masked');
    else expect(of('owner')).toEqual({ field: 'owner', masked: true, reason: 'clearance' });
    if (see.secret) expect(of('secret')).not.toHaveProperty('masked');
    else expect(of('secret')).toEqual({ field: 'secret', masked: true, reason: 'clearance' });
    expect(r.text.includes(OWNER)).toBe(see.owner);
    expect(r.text.includes(`"${SECRET}"`)).toBe(see.secret);
  });

  it('masks a held report, a namespace taken from a masked field, and the candidates', async () => {
    const reviewer =
      !caller.groups || caller.groups.some((g) => /steward|auditor|administrator/.test(g));
    const { call } = readHandler();
    const r = await call(caller, 'GET /v1/review/{itemId}', {
      pathParameters: { itemId: ITEM_ID },
    });
    if (!reviewer) {
      expect(r.status).toBe(403);
      return;
    }
    expect(r.status).toBe(200);
    const body = JSON.parse(r.text);
    expectShown(body.report.attributes.owner, see.owner, OWNER, 'report owner');
    expectShown(body.report.attributes.secret, see.secret, SECRET, 'report secret');
    const ns = Object.fromEntries(
      body.report.identifiers.map((i: any) => [i.type, i.namespace ?? null]),
    );
    expect(ns.tag).toEqual(
      see.owner ? `attr:owner#${OWNER}` : { masked: true, reason: 'clearance' },
    );
    expect(ns.badge).toEqual(
      see.secret ? `attr:secret#${SECRET}` : { masked: true, reason: 'clearance' },
    );
    expectShown(body.candidates[0].attributes.owner, see.owner, OWNER, 'candidate owner');
    expectShown(body.candidates[0].attributes.secret, see.secret, SECRET, 'candidate secret');
    expect(r.text.includes(OWNER)).toBe(see.owner);
  });

  it('reports the clearance on the schema route and drops value settings above it', async () => {
    const { clearance, fields, text, document } = await schemaAs(caller);
    expect(clearance).toBe(caller.expect);
    const [host, owner, secret] = DOCUMENT.fields;
    expect(fields.hostname).toEqual(host);
    expect(fields.owner).toEqual(see.owner ? owner : OWNER_SHOWN);
    expect(fields.secret).toEqual(see.secret ? secret : SECRET_SHOWN);
    expect(text.includes('nobody@example.com')).toBe(see.owner);
    expect(text.includes('"alpha"')).toBe(see.secret);
    // Everything else in the document is as stored.
    expect(document.identifierTypes).toEqual(DOCUMENT.identifierTypes);
  });
});

/** What GET /v1/schema shows of `owner` and `secret` above the caller's clearance, written out. */
const OWNER_SHOWN = {
  name: 'owner',
  label: 'Owner',
  description: 'Who to call',
  type: 'email',
  sensitivity: 'confidential',
  searchable: true,
  sortable: true,
  includeInDefaultExport: true,
};
const SECRET_SHOWN = {
  name: 'secret',
  label: 'Secret',
  type: 'enum',
  sensitivity: 'restricted',
  searchable: true,
  sortable: true,
  includeInDefaultExport: true,
};

/** GET /v1/schema as this caller, under this map. */
async function schemaAs(caller: Caller, map: ClearanceMap = DEFAULT_CLEARANCE) {
  const control = new FakeControlStore();
  await control.putSchema(DOCUMENT, '2026-11-04T00:00:00.000Z');
  const handler = createAdminHandler({
    control,
    identity: new FakeIdentity(),
    access: ACCESS,
    clearance: map,
    now: () => new Date('2026-11-04T00:00:00Z'),
    log: recordingLog().log,
  });
  const r = (await handler({
    ...event(caller, 'GET /v1/schema'),
    rawPath: caller.groups ? '/v1/schema' : '/iam/v1/schema',
  })) as APIGatewayProxyStructuredResultV2;
  expect(r.statusCode).toBe(200);
  const body = JSON.parse(r.body!);
  return {
    clearance: body.clearance as string,
    document: body.document,
    fields: Object.fromEntries(body.document.fields.map((f: any) => [f.name, f])) as Record<
      string,
      Record<string, unknown>
    >,
    text: r.body!,
  };
}

describe('the schema route’s allow-list', () => {
  it('names only what a field is, never a setting that holds or narrows its values', () => {
    expect([...DESCRIPTIVE_FIELD_KEYS].sort()).toEqual(
      [
        'appliesTo',
        'description',
        'display',
        'exportable',
        'includeInDefaultExport',
        'items',
        'label',
        'name',
        'searchable',
        'sensitivity',
        'sortable',
        'type',
      ].sort(),
    );
    for (const k of ['default', 'allowedValues', 'validation', 'merge', 'normalization'])
      expect(DESCRIPTIVE_FIELD_KEYS as readonly string[]).not.toContain(k);
  });
});

describe('a deployment’s own map', () => {
  it('lowers the IAM path with the administrator, and raises a reader', async () => {
    const map: ClearanceMap = {
      ...DEFAULT_CLEARANCE,
      administrator: 'internal',
      reader: 'restricted',
    };
    const { call } = readHandler(map);
    const page = (c: Caller) =>
      call(c, 'GET /v1/assets/{assetId}', { pathParameters: { assetId: ASSET } }).then(
        (r) => JSON.parse(r.text).asset.attributes,
      );
    const iam = await page({ name: 'IAM', expect: 'internal' });
    expect(iam.owner).toEqual({ masked: true, reason: 'clearance' });
    expect(iam.secret).toEqual({ masked: true, reason: 'clearance' });
    const admin = await page({ name: 'a', groups: ['muster-administrator'], expect: 'internal' });
    expect(admin.owner).toEqual({ masked: true, reason: 'clearance' });
    const reader = await page({ name: 'r', groups: ['muster-reader'], expect: 'restricted' });
    expect(reader.secret).toMatchObject({ value: SECRET });
  });

  it('applies the map on the schema route too', async () => {
    const map: ClearanceMap = {
      ...DEFAULT_CLEARANCE,
      administrator: 'internal',
      reader: 'restricted',
    };
    const [, owner, secret] = DOCUMENT.fields;
    for (const c of [
      { name: 'IAM', expect: 'internal' },
      { name: 'a', groups: ['muster-administrator'], expect: 'internal' },
    ] as Caller[]) {
      const s = await schemaAs(c, map);
      expect(s.clearance).toBe('internal');
      expect(s.fields.owner).toEqual(OWNER_SHOWN);
      expect(s.fields.secret).toEqual(SECRET_SHOWN);
      expect(s.text).not.toContain('nobody@example.com');
    }
    const reader = await schemaAs(
      { name: 'r', groups: ['muster-reader'], expect: 'restricted' },
      map,
    );
    expect(reader.clearance).toBe('restricted');
    expect(reader.fields.owner).toEqual(owner);
    expect(reader.fields.secret).toEqual(secret);
  });
});

describe('starting without MUSTER_CLEARANCE', () => {
  const ENV = {
    MUSTER_OBSERVATIONS_TABLE: 'obs',
    MUSTER_CONTROL_TABLE: 'ctl',
    MUSTER_EVIDENCE_BUCKET: 'bucket',
    MUSTER_EVIDENCE_BUCKET_OWNER: '111111111111',
    MUSTER_INVENTORY_TABLE: 'inv',
    MUSTER_USER_POOL_ID: 'pool',
    MUSTER_PEOPLE_ISSUER: ISSUER,
    MUSTER_PEOPLE_CLIENT_IDS: 'web',
    AWS_REGION: 'us-east-1',
  };
  // No identity at all: a function that started refuses it with 401 before any AWS call.
  const anonymous = {
    routeKey: 'GET /v1/schema',
    rawPath: '/v1/schema',
    headers: {},
    requestContext: { requestId: 'gw-1' },
  } as unknown as APIGatewayProxyEventV2;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  for (const [name, module] of [
    ['admin', '../src/admin/handler.js'],
    ['read and export', '../src/read/handler.js'],
  ] as const) {
    it(`stops the ${name} function when it is missing or malformed, and starts it when valid`, async () => {
      for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
      for (const bad of [
        undefined,
        '',
        'not json',
        '[]',
        '{"administrator":"restricted"}',
        JSON.stringify({ ...DEFAULT_CLEARANCE, reader: 'public' }),
        JSON.stringify({ ...DEFAULT_CLEARANCE, robot: 'internal' }),
      ]) {
        vi.resetModules();
        if (bad === undefined) vi.stubEnv('MUSTER_CLEARANCE', undefined as unknown as string);
        else vi.stubEnv('MUSTER_CLEARANCE', bad);
        const { handler } = (await import(module)) as {
          handler: (e: APIGatewayProxyEventV2) => Promise<unknown>;
        };
        await expect(handler(anonymous), String(bad)).rejects.toThrow(/MUSTER_CLEARANCE/);
      }
      vi.resetModules();
      vi.stubEnv('MUSTER_CLEARANCE', JSON.stringify(DEFAULT_CLEARANCE));
      const { handler } = (await import(module)) as {
        handler: (e: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;
      };
      expect((await handler(anonymous)).statusCode).toBe(401);
    });
  }

  it('is read by the admin and read functions only', () => {
    const src = new URL('../src', import.meta.url).pathname;
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
      });
    const users = files(src)
      .filter((f) => /loadClearance\(|MUSTER_CLEARANCE/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(src.length + 1))
      .sort();
    expect(users).toEqual(['admin/handler.ts', 'clearance.ts', 'read/handler.ts']);
  });

  it('parses a valid setting', () => {
    expect(loadClearance({ MUSTER_CLEARANCE: JSON.stringify(DEFAULT_CLEARANCE) })).toEqual(
      DEFAULT_CLEARANCE,
    );
    expect(() => loadClearance({})).toThrow(/MUSTER_CLEARANCE is not set/);
  });
});
