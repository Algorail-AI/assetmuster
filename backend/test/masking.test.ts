/* eslint-disable @typescript-eslint/no-explicit-any -- these tests assert on response and SDK shapes */
/**
 * Masking by asset type and by the revision a value was recorded under, on every read path,
 * through the real read store over an in-memory control, inventory and observations table.
 *
 * A value (and its provenance, which always goes with it) is shown only if the asset's type is in
 * the active schema, the field is defined and applies to that type, the caller's clearance covers
 * it, and the value is not ambiguous: it can be verified as recorded under the field's current
 * definition, which matters once the name was removed and added again, changed incompatibly, or
 * has an unusable revision in its history. Each protected value and its provenance carry their
 * own canary, and none may appear in any response body or log line.
 */
import { DEFAULT_CLEARANCE, type NormalizedObservation } from '@muster/shared';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { indexItems } from '../src/field-index.js';
import { controlKeys, observationKeys } from '../src/keys.js';
import type { Logger } from '../src/logging.js';
import { changeItems } from '../src/processing/change-log.js';
import { isRevision } from '../src/processing/validate.js';
import { EXPORT_HARD_STOP_MS } from '../src/read/export.js';
import { createHandler, DynamoReadStore } from '../src/read/handler.js';
import { LINEAGE_PARALLEL } from '../src/read/lineage.js';
import { canonicalRevision } from '../src/read/service.js';
import { compileSchema, UNSTORABLE_NUMBER_MESSAGE, validateSchema } from '@muster/shared';

type Item = Record<string, unknown> & { pk: string; sk: string };
const TABLES = { inventory: 'inv', control: 'ctl', observations: 'obs' };
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * The three tables, answering the read store's GetItem, BatchGetItem and Query calls as DynamoDB
 * does for one partition. `onControl` runs before each control-table read is answered: to make it
 * take time, stall until the request's deadline cancels it, or fail.
 */
class Tables {
  readonly items = new Map<string, Map<string, Item>>();
  readonly sent: { op: string; table: string; pk?: string; sk?: string }[] = [];
  onControl?: (key: { pk: string; sk: string }, signal?: AbortSignal) => Promise<void> | void;
  /** Current records just written: only a strongly consistent read sees them yet. */
  freshCurrent = false;

  put(table: string, item: Item): void {
    let t = this.items.get(table);
    if (!t) this.items.set(table, (t = new Map()));
    t.set(`${item.pk}\u0000${item.sk}`, structuredClone(item));
  }

  get(table: string, key: { pk: string; sk: string }): Item | undefined {
    return this.items.get(table)?.get(`${key.pk}\u0000${key.sk}`);
  }

  /** Control reads of schema revisions (not the pointer), in the order they were made. */
  revisionReads(): string[] {
    return this.sent
      .filter((s) => s.table === 'ctl' && s.pk === 'SCHEMA' && s.sk !== 'ACTIVE')
      .map((s) => s.sk!);
  }

  /** Index reads: queries of the field index's partitions. */
  indexReads(): number {
    return this.sent.filter((s) => s.op === 'Query' && s.pk?.startsWith('IDX#')).length;
  }

  readonly client = {
    send: async (cmd: any, opts?: { abortSignal?: AbortSignal }) => {
      const input = cmd.input;
      const op = cmd.constructor.name.replace(/Command$/, '');
      if (op === 'Get') {
        this.sent.push({ op, table: input.TableName, pk: input.Key.pk, sk: input.Key.sk });
        if (input.TableName === 'ctl' && this.onControl)
          await this.onControl(input.Key, opts?.abortSignal);
        const item = this.get(input.TableName, input.Key);
        return item ? { Item: structuredClone(item) } : {};
      }
      if (op === 'BatchGet') {
        const [table, req] = Object.entries(input.RequestItems as Record<string, any>)[0]!;
        this.sent.push({ op, table });
        const found = (req.Keys as { pk: string; sk: string }[])
          .map((k) => this.get(table, k))
          .filter((x): x is Item => !!x)
          .filter((x) => !this.freshCurrent || req.ConsistentRead === true || x.sk !== 'CURRENT')
          .map((x) => structuredClone(x));
        return { Responses: { [table]: found } };
      }
      if (op === 'Query') {
        const v = input.ExpressionAttributeValues as Record<string, string>;
        this.sent.push({ op, table: input.TableName, pk: v[':pk'] });
        const prefix = v[':a'] ?? v[':p'];
        let all = [...(this.items.get(input.TableName)?.values() ?? [])]
          .filter((i) => i.pk === v[':pk'])
          .filter((i) => prefix === undefined || i.sk.startsWith(prefix))
          .filter((i) => v[':below'] === undefined || byBytes(i.sk, v[':below']) < 0)
          .sort((a, b) => byBytes(a.sk, b.sk));
        if (input.ScanIndexForward === false) all.reverse();
        if (input.ExclusiveStartKey)
          all = all.slice(all.findIndex((i) => i.sk === input.ExclusiveStartKey.sk) + 1);
        const page = all.slice(0, input.Limit ?? all.length);
        const last = page.at(-1);
        return {
          Items: page.map((x) => structuredClone(x)),
          ...(all.length > page.length && last
            ? { LastEvaluatedKey: { pk: last.pk, sk: last.sk } }
            : {}),
        };
      }
      throw new Error(`unexpected ${op}`);
    },
  };
}

const IDS = (contactNamespace: boolean) => [
  { name: 'vm-id', label: 'VM', strength: 'strong', namespace: { kind: 'global' } },
  {
    name: 'tag',
    label: 'Tag',
    strength: 'strong',
    namespace: contactNamespace ? { kind: 'field', field: 'contact' } : { kind: 'global' },
  },
];

const field = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  label: name,
  type: 'string',
  ...extra,
});

/**
 * The revisions of the main history. Revision 1: servers and printers. Revision 2 removes
 * `contact` and `secret`, widens `cpus` from integer to number and `bay` from printers to
 * servers too, and adds `rack` and the `switch` type. Revision 3 adds `contact` and `secret` back.
 */
const REV1 = {
  schemaVersion: '1.0',
  assetTypes: [
    { name: 'server', label: 'Server' },
    { name: 'printer', label: 'Printer' },
  ],
  identifierTypes: IDS(true),
  fields: [
    field('hostname', { searchable: true, sortable: true, includeInDefaultExport: true }),
    field('contact', { searchable: true, sortable: true, includeInDefaultExport: true }),
    field('secret', { searchable: true, sensitivity: 'restricted' }),
    field('toner', { appliesTo: ['printer'], includeInDefaultExport: true }),
    field('cpus', { type: 'integer', searchable: true }),
    field('bay', { appliesTo: ['printer'], searchable: true }),
  ],
};
const REV2 = {
  schemaVersion: '1.1',
  assetTypes: [...REV1.assetTypes, { name: 'switch', label: 'Switch' }],
  identifierTypes: IDS(false),
  fields: [
    field('hostname', { searchable: true, sortable: true, includeInDefaultExport: true }),
    field('toner', { appliesTo: ['printer'], includeInDefaultExport: true }),
    field('cpus', { type: 'number', searchable: true }),
    field('bay', { appliesTo: ['printer', 'server'], searchable: true }),
    field('rack', { searchable: true, sortable: true }),
  ],
};
const REV3 = {
  ...REV2,
  schemaVersion: '1.2',
  identifierTypes: IDS(true),
  fields: [
    ...REV2.fields,
    field('contact', { searchable: true, sortable: true, includeInDefaultExport: true }),
    field('secret', { searchable: true, sensitivity: 'restricted' }),
  ],
};

const A = '01JASSET000000000000000001';
const B = '01JASSET000000000000000002';
const C = '01JASSET000000000000000003';
const D = '01JASSET000000000000000004';
const E = '01JASSET000000000000000005';
const F = '01JASSET000000000000000006';

/** Protected values and their provenance, each with its own canary. */
const CANARY = {
  contactOld: 'CANARY-contact-old-value-Vq7',
  contactOldObs: 'CANARY-contact-old-obs-Rk2',
  toner: 'CANARY-toner-on-server-Jd4',
  tonerObs: 'CANARY-toner-obs-Lm8',
  secretOld: 'CANARY-secret-old-value-Wp3',
  secretOldObs: 'CANARY-secret-old-obs-Tg5',
  reportContact: 'CANARY-report-contact-Zx5',
  reportToner: 'CANARY-report-toner-Hy6',
  historyContact: 'CANARY-history-contact-Qa1',
  historyContactObs: 'CANARY-history-contact-obs-Ub9',
  headerToner: 'CANARY-header-toner-Pc3',
  headerTonerObs: 'CANARY-header-toner-obs-Gv6',
  reportNamespaceToner: 'CANARY-report-namespace-toner-Ke7',
  compilerText: 'CANARY-compiler-text-Bf2',
};
const ALL_CANARIES = Object.values(CANARY);

/** Provenance of a value from an observation accepted under `frozen`, merged under `merged`. */
const prov = (frozen: unknown, observationId = 'o-1', merged = '3') => ({
  sourceId: 'cmdb',
  observationId,
  instance: '01JINSTANCE000000000000001',
  receivedAt: '2026-12-01T00:00:00.000000000Z',
  observedAt: '2026-12-01T00:00:00.000000000Z',
  rule: 'precedence:x',
  ...(frozen === undefined ? {} : { frozenSchemaRevision: frozen }),
  frozenSchemaVersion: '1.0',
  schemaRevision: merged,
  schemaVersion: '1.2',
  registryVersion: 'reg',
  mergeEngineVersion: 'merge-2',
});

const value = (v: unknown, p: unknown) => ({ value: v, provenance: p });

function record(assetId: string, assetType: string, attributes: Record<string, unknown>): Item {
  return {
    pk: `ASSET#${assetId}`,
    sk: 'CURRENT',
    assetId,
    assetType,
    curationState: 'discovered',
    lastObservedAt: '2026-12-01T00:00:00.000000000Z',
    updatedAt: '2026-12-01T00:00:00.000000000Z',
    sources: [{ sourceId: 'cmdb' }],
    artifacts: [],
    attributes,
    schemaRevision: '3',
  };
}

/** Asset A: an old contact and secret from before the re-add, and a toner value on a server. */
const RECORD_A = record(A, 'server', {
  hostname: value('host-a', prov('1')),
  contact: value(CANARY.contactOld, prov('1', CANARY.contactOldObs)),
  secret: value(CANARY.secretOld, prov('1', CANARY.secretOldObs)),
  toner: value(CANARY.toner, prov('1', CANARY.tonerObs)),
  cpus: value(4, prov('1')),
  // Unbroken fields: shown whatever their revision metadata says.
  rack: value('rack-a', prov('garbage')),
  bay: value('bay-a', prov('1')),
});
/** Asset B: a contact and secret recorded after the re-add. */
const RECORD_B = record(B, 'server', {
  hostname: value('host-b', prov('3')),
  contact: value('contact-b-new', prov('3')),
  secret: value('secret-b-new', prov('3')),
});

const REVIEW_AT = '2026-12-02T10:00:00.000Z';
const rid = (n: number) => `R${n.toString(16).padStart(32, '0')}`;

/** A review item holding back report `n`, with A and B as candidates. */
function reviewItem(n: number): Item {
  return {
    pk: `REVIEW#${REVIEW_AT.slice(0, 7)}`,
    sk: `${REVIEW_AT}#${rid(n)}`,
    kind: 'review',
    reviewId: rid(n),
    status: 'open',
    createdAt: REVIEW_AT,
    updatedAt: REVIEW_AT,
    occurrence: {
      sourceId: 'cmdb',
      observationId: `obs-${n}`,
      instance: `01JINSTANCE00000000000000${n}`,
      receivedAt: REVIEW_AT,
    },
    parked: { reason: 'ambiguous', candidates: [A, B], rules: [], total: 2, candidatesHash: 'h' },
  };
}

/** The report held back by review item `n`, accepted under `schemaRevision`. */
function report(n: number, schemaRevision: unknown, contact: string): Item {
  const observation = {
    sourceId: 'cmdb',
    observationId: `obs-${n}`,
    observedAt: REVIEW_AT,
    receivedAt: REVIEW_AT,
    assetType: 'server',
    observationMode: 'snapshot',
    scope: ['hostname', 'contact'],
    identifiers: [
      { type: 'vm-id', namespace: '', value: 'VM-1', normalized: 'vm-1', strength: 'strong' },
      {
        type: 'tag',
        namespace: `attr:contact#${contact}`,
        value: 'T1',
        normalized: 'T1',
        strength: 'strong',
      },
      // Taken from a field that does not apply to servers.
      {
        type: 'tag',
        namespace: `attr:toner#${CANARY.reportNamespaceToner}`,
        value: 'T2',
        normalized: 'T2',
        strength: 'strong',
      },
    ],
    attributes: { hostname: 'host-r', contact, toner: CANARY.reportToner },
    artifacts: [],
    schemaVersion: '1.0',
    schemaRevision,
    sourceRegistryVersion: 'reg',
  } as unknown as NormalizedObservation;
  return {
    ...observationKeys.observation('cmdb', `obs-${n}`),
    instance: `01JINSTANCE00000000000000${n}`,
    receivedAt: REVIEW_AT,
    observation,
  };
}

/** A change-log entry's items for `assetId` at generation `gen`. */
function entry(assetId: string, gen: number, before: Item | undefined, after: Item): Item[] {
  return changeItems(
    { assetId, mergeGen: gen, kind: 'merge', at: `2026-12-0${gen}T00:00:00Z` },
    before,
    after,
  ) as Item[];
}

/** The schema revisions `docs` (a missing one is `undefined`), the last one active. */
function putSchema(t: Tables, docs: (unknown | undefined)[]) {
  docs.forEach((document, i) => {
    if (document !== undefined)
      t.put('ctl', { ...controlKeys.schemaVersion(i + 1), version: i + 1, document });
  });
  t.put('ctl', { ...controlKeys.schemaActive(), version: docs.length });
}

/** The main history, with assets A and B, their history, two held reports, and their index. */
function mainTables(): Tables {
  const t = new Tables();
  putSchema(t, [REV1, REV2, REV3]);
  const compiled = compileSchema(REV3);
  for (const r of [RECORD_A, RECORD_B]) {
    t.put('inv', r);
    t.put('inv', { pk: 'TYPE#server', sk: `ASSET#${r.assetId}`, assetId: r.assetId });
    for (const i of indexItems(r, compiled)) t.put('inv', { ...i });
  }
  // A's history: created under revision 1, then the contact changed after the re-add.
  const first = record(A, 'server', {
    hostname: value('host-a', prov('1')),
    contact: value(CANARY.historyContact, prov('1', CANARY.historyContactObs)),
    toner: value(CANARY.toner, prov('1', CANARY.tonerObs)),
  });
  const second = record(A, 'server', {
    hostname: value('host-a2', prov('3')),
    contact: value('contact-a-new', prov('3')),
    toner: value(CANARY.toner, prov('1', CANARY.tonerObs)),
  });
  for (const i of [...entry(A, 1, undefined, first), ...entry(A, 2, first, second)])
    t.put('inv', i);
  // Generation 3: a two-part entry whose first part, the header, is not there.
  t.put('inv', {
    pk: `CHANGE#${A}`,
    sk: '000000000003#1',
    assetId: A,
    mergeGen: 3,
    part: 1,
    parts: 2,
    kind: 'merge',
    at: 't',
    fields: [
      {
        field: 'contact',
        before: value('contact-a-new', prov('3')),
        after: value(CANARY.historyContact, prov('1', CANARY.historyContactObs)),
      },
      { field: 'rack', after: value('rack-a', prov('3')) },
    ],
  });
  t.put('ctl', reviewItem(1));
  t.put('obs', report(1, '1', CANARY.reportContact));
  t.put('ctl', reviewItem(2));
  // Read as a number, '03' would be the revision of the re-add: as written, it is no revision.
  t.put('obs', report(2, '03', CANARY.reportContact));
  t.put('ctl', reviewItem(3));
  t.put('obs', report(3, '3', 'contact-report-new'));
  return t;
}

/** A logger that keeps every line. */
function recordingLog() {
  const lines: { message: string; fields: Record<string, unknown> }[] = [];
  const make = (base: Record<string, unknown>): Logger => ({
    child: (f) => make({ ...base, ...f }),
    debug: (message, fields = {}) => void lines.push({ message, fields: { ...base, ...fields } }),
    info: (message, fields = {}) => void lines.push({ message, fields: { ...base, ...fields } }),
    warn: (message, fields = {}) => void lines.push({ message, fields: { ...base, ...fields } }),
    error: (message, fields = {}) => void lines.push({ message, fields: { ...base, ...fields } }),
  });
  return { log: make({}), lines };
}

const ISSUER = 'https://issuer.example.com/pool';
const GROUP = {
  reader: 'muster-reader',
  steward: 'muster-steward',
  admin: 'muster-administrator',
} as const;

/** The read function over `t`: one store, so one warm instance, for every call. */
function api(
  t: Tables,
  options: { clock?: () => number; maxLineagePairs?: number; handlerClock?: () => number } = {},
) {
  const { log, lines } = recordingLog();
  const store = new DynamoReadStore(t.client as never, TABLES, async () => undefined, {
    log,
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.maxLineagePairs ? { maxLineagePairs: options.maxLineagePairs } : {}),
  } as never);
  const handler = createHandler({
    store,
    access: { issuer: ISSUER, clientIds: ['web'] },
    clearance: DEFAULT_CLEARANCE,
    log,
    ...(options.handlerClock ? { clock: options.handlerClock } : {}),
  });
  const bodies: string[] = [];
  const call = async (
    who: keyof typeof GROUP,
    routeKey: string,
    extra: Partial<APIGatewayProxyEventV2> = {},
  ) => {
    const r = (await handler({
      routeKey,
      rawPath: '/v1/x',
      headers: {},
      requestContext: {
        requestId: 'gw-1',
        authorizer: {
          jwt: {
            claims: {
              iss: ISSUER,
              token_use: 'access',
              client_id: 'web',
              sub: 'u1',
              'cognito:groups': [GROUP[who]],
            },
          },
        },
      },
      ...extra,
    } as unknown as APIGatewayProxyEventV2)) as APIGatewayProxyStructuredResultV2;
    const text = r.isBase64Encoded
      ? Buffer.from(r.body ?? '', 'base64').toString('utf8')
      : (r.body ?? '');
    bodies.push(text);
    return { status: r.statusCode!, text, json: () => JSON.parse(text) };
  };
  const asset = (who: keyof typeof GROUP, assetId: string) =>
    call(who, 'GET /v1/assets/{assetId}', { pathParameters: { assetId } });
  const history = (who: keyof typeof GROUP, assetId: string) =>
    call(who, 'GET /v1/assets/{assetId}/changes', { pathParameters: { assetId } });
  const search = (who: keyof typeof GROUP, raw: string, q: Record<string, string> = {}) =>
    call(who, 'GET /v1/assets', {
      queryStringParameters: { type: 'server', ...q },
      rawQueryString: `type=server&${raw}`,
    });
  const csv = (who: keyof typeof GROUP, q: Record<string, string>) =>
    call(who, 'GET /v1/assets.csv', { queryStringParameters: { type: 'server', ...q } });
  const review = (who: keyof typeof GROUP, n: number) =>
    call(who, 'GET /v1/review/{itemId}', {
      pathParameters: { itemId: `${REVIEW_AT}~${rid(n)}` },
    });
  /** No canary in any response so far, or any log line. */
  const nothingLeaked = () => {
    const everything = [...bodies, JSON.stringify(lines)].join('\n');
    for (const c of ALL_CANARIES) expect(everything, c).not.toContain(c);
  };
  return { call, asset, history, search, csv, review, lines, nothingLeaked, store };
}

const MASK = {
  clearance: { masked: true, reason: 'clearance' },
  notApplicable: { masked: true, reason: 'not-applicable' },
  ambiguous: { masked: true, reason: 'ambiguous' },
};

describe('masking by asset type and by the revision a value was recorded under', () => {
  it('asset detail: withholds a value from before its field was re-added, and one under a field that does not apply to the type', async () => {
    const t = mainTables();
    const x = api(t);
    const a = (await x.asset('admin', A)).json().asset.attributes;
    expect(a.contact).toEqual(MASK.ambiguous);
    expect(a.secret).toEqual(MASK.ambiguous);
    expect(a.toner).toEqual(MASK.notApplicable);
    expect(a.hostname).toEqual(value('host-a', prov('1')));
    // Widened from integer to number: the same stored form, shown.
    expect(a.cpus).toEqual(value(4, prov('1')));
    // Added later, and widened to servers later: unbroken, shown whatever the metadata says.
    expect(a.rack).toEqual(value('rack-a', prov('garbage')));
    expect(a.bay).toEqual(value('bay-a', prov('1')));
    const b = (await x.asset('admin', B)).json().asset.attributes;
    expect(b.contact).toEqual(value('contact-b-new', prov('3')));
    expect(b.secret).toEqual(value('secret-b-new', prov('3')));
    // Clearance is checked before ambiguity: a reader learns nothing about the old value.
    expect((await x.asset('reader', A)).json().asset.attributes.secret).toEqual(MASK.clearance);
    expect((await x.asset('reader', B)).json().asset.attributes.secret).toEqual(MASK.clearance);
    x.nothingLeaked();
  });

  it('history: judges each side on its own provenance, and takes a headerless entry’s type from the asset’s record', async () => {
    const t = mainTables();
    const x = api(t);
    const changes = (await x.history('admin', A)).json().changes as any[];
    expect(changes.map((c) => c.mergeGen)).toEqual([3, 2, 1]);
    const of = (gen: number, name: string) =>
      changes.find((c) => c.mergeGen === gen).fields.find((f: any) => f.field === name);
    // Generation 3 has no header: its type comes from the asset's record.
    expect(of(3, 'contact')).toEqual({ field: 'contact', ...MASK.ambiguous });
    expect(of(3, 'rack')).toMatchObject({ after: { value: 'rack-a' } });
    // One old side withholds the whole change; a change wholly after the re-add is shown.
    expect(of(2, 'contact')).toEqual({ field: 'contact', ...MASK.ambiguous });
    expect(of(2, 'hostname')).toMatchObject({ after: { value: 'host-a2' } });
    expect(of(1, 'contact')).toEqual({ field: 'contact', ...MASK.ambiguous });
    expect(of(1, 'toner')).toEqual({ field: 'toner', ...MASK.notApplicable });
    expect(of(1, 'hostname')).toMatchObject({ after: { value: 'host-a' } });
    x.nothingLeaked();
  });

  it('history: an entry whose header disagrees with the asset’s record is masked whole, the same on one page as on pages of one entry', async () => {
    const t = mainTables();
    const x = api(t);
    // Asset C is a server. Its second entry's header says printer, a type toner applies to,
    // unbroken: judged as a printer's, the toner value would be shown.
    const first = record(C, 'server', { hostname: value('host-c', prov('3')) });
    const second = record(C, 'server', {
      hostname: value('host-c2', prov('3')),
      toner: value(CANARY.headerToner, prov('1', CANARY.headerTonerObs)),
    });
    const third = record(C, 'server', {
      hostname: value('host-c3', prov('3')),
      toner: value(CANARY.headerToner, prov('1', CANARY.headerTonerObs)),
    });
    t.put('inv', third);
    const mislabelled = entry(C, 2, first, second).map((i) =>
      i.part === 0 ? { ...i, assetType: 'printer' } : i,
    );
    for (const i of [
      ...entry(C, 1, undefined, first),
      ...mislabelled,
      ...entry(C, 3, second, third),
    ])
      t.put('inv', i);

    const together = (await x.history('admin', C)).json().changes as any[];
    const separate: any[] = [];
    let cursor: string | undefined;
    do {
      const page = (
        await x.call('admin', 'GET /v1/assets/{assetId}/changes', {
          pathParameters: { assetId: C },
          queryStringParameters: { limit: '1', ...(cursor ? { cursor } : {}) },
        })
      ).json();
      expect(page.changes).toHaveLength(1);
      separate.push(...page.changes);
      cursor = page.nextCursor;
    } while (cursor);
    expect(separate).toEqual(together);
    expect(together.map((c) => c.mergeGen)).toEqual([3, 2, 1]);
    const [g3, g2, g1] = together;
    expect(g2.fields.length).toBeGreaterThan(1);
    for (const f of g2.fields) expect(f).toEqual({ field: f.field, ...MASK.notApplicable });
    expect(g3.fields).toEqual([expect.objectContaining({ after: value('host-c3', prov('3')) })]);
    expect(g1.fields).toEqual([expect.objectContaining({ after: value('host-c', prov('3')) })]);
    x.nothingLeaked();
  });

  it('history: masks every change when the asset’s type cannot be read from its record', async () => {
    const t = mainTables();
    const x = api(t);
    // D's entries name no type; E's name one, but neither asset has a current record to confirm it.
    const server = record(D, 'server', { hostname: value('host-d', prov('3')) });
    for (const i of entry(D, 1, undefined, server)) {
      delete i.assetType;
      t.put('inv', i);
    }
    for (const i of entry(E, 1, undefined, { ...server, assetId: E })) t.put('inv', i);
    // F's record names no type the schema has.
    t.put('inv', record(F, 'boat', { hostname: value('host-f', prov('3')) }));
    for (const i of entry(F, 1, undefined, { ...server, assetId: F })) t.put('inv', i);
    for (const id of [D, E, F]) {
      const r = await x.history('admin', id);
      expect(r.status, id).toBe(200);
      const fields = (r.json().changes as any[]).flatMap((c) => c.fields);
      expect(fields.length, id).toBeGreaterThan(0);
      for (const f of fields) expect(f, id).toEqual({ field: f.field, ...MASK.notApplicable });
    }
  });

  it('history: reads the asset’s type strongly, so a record committed with its first entry is seen', async () => {
    const t = mainTables();
    // The first merge writes the entry and the record together; an eventually consistent read
    // may not see the record yet.
    t.freshCurrent = true;
    const fresh = record(E, 'server', { hostname: value('host-e', prov('3')) });
    t.put('inv', fresh);
    for (const i of entry(E, 1, undefined, fresh)) t.put('inv', i);
    const x = api(t);
    const changes = (await x.history('admin', E)).json().changes as any[];
    expect(changes).toHaveLength(1);
    expect(changes[0].fields).toEqual([
      expect.objectContaining({ field: 'hostname', after: value('host-e', prov('3')) }),
    ]);
    // An asset with no history yet is found the same way.
    t.put('inv', record(F, 'server', { hostname: value('host-f', prov('3')) }));
    const none = await x.history('admin', F);
    expect(none.status).toBe(200);
    expect(none.json().changes).toEqual([]);
  });

  it('history: withholds a change with a side that has a value but no recognisable provenance', async () => {
    const t = mainTables();
    const genuineDefault = { default: true, rule: 'default:secret', schemaRevision: '3' };
    const noRevision = prov(undefined);
    t.put('inv', {
      pk: `CHANGE#${A}`,
      sk: '000000000004#0',
      assetId: A,
      mergeGen: 4,
      part: 0,
      parts: 1,
      kind: 'merge',
      at: 't',
      assetType: 'server',
      fields: [
        { field: 'hostname', before: value('host-a2', prov('3')), after: { value: 'host-a3' } },
        { field: 'rack', before: value('rack-a', prov('3')), after: value('rack-b', prov('3')) },
        // Unbroken, but the new side's provenance names neither an observation nor a default.
        { field: 'cpus', before: value(4, prov('1')), after: value(5, {}) },
        // Broken: a revision in range, but nothing else says where the value came from.
        { field: 'contact', after: value('c-bare', { frozenSchemaRevision: '3' }) },
        // Unbroken: an observation's provenance without revision metadata is still shown.
        { field: 'bay', after: value('bay-b', noRevision) },
        // A genuine default after the re-add.
        { field: 'secret', after: value('s-default', genuineDefault) },
      ],
    });
    const changes = (await api(t).history('admin', A)).json().changes as any[];
    expect(changes[0].fields).toEqual([
      { field: 'hostname', ...MASK.ambiguous },
      { field: 'rack', before: value('rack-a', prov('3')), after: value('rack-b', prov('3')) },
      { field: 'cpus', ...MASK.ambiguous },
      { field: 'contact', ...MASK.ambiguous },
      { field: 'bay', after: value('bay-b', noRevision) },
      { field: 'secret', after: value('s-default', genuineDefault) },
    ]);
  });

  it('history: withholds a side whose provenance names a source or report not written as ingest writes them', async () => {
    const t = mainTables();
    const odd = (ids: Record<string, string>) => ({ ...prov('3'), ...ids });
    const unbroken = ['hostname', 'rack', 'cpus', 'bay'];
    const cases: Record<string, string>[] = [
      { sourceId: '   ' },
      { observationId: '  ' },
      { sourceId: 'CMDB' },
      { sourceId: `s${'a'.repeat(64)}` },
      { observationId: 'obs 1' },
    ];
    t.put('inv', {
      pk: `CHANGE#${A}`,
      sk: '000000000004#0',
      assetId: A,
      mergeGen: 4,
      part: 0,
      parts: 1,
      kind: 'merge',
      at: 't',
      assetType: 'server',
      fields: [
        ...cases.slice(0, 4).map((ids, i) => ({
          field: unbroken[i],
          after: value(`v-${i}`, odd(ids)),
        })),
        // Broken, with a revision from the re-add: the source still decides.
        { field: 'contact', after: value('c-odd', odd(cases[4]!)) },
        // Written as ingest writes them: shown.
        {
          field: 'secret',
          after: value('s-ok', odd({ sourceId: 'cmdb-2', observationId: 'o:1' })),
        },
      ],
    });
    const x = api(t);
    const changes = (await x.history('admin', A)).json().changes as any[];
    expect(changes[0].fields).toEqual([
      ...unbroken.map((field) => ({ field, ...MASK.ambiguous })),
      { field: 'contact', ...MASK.ambiguous },
      {
        field: 'secret',
        after: value('s-ok', odd({ sourceId: 'cmdb-2', observationId: 'o:1' })),
      },
    ]);
  });

  it('held reports: the observation’s revision decides every attribute and namespace; the occurrence stays', async () => {
    const t = mainTables();
    const x = api(t);
    const old = (await x.review('steward', 1)).json();
    expect(old.item).toMatchObject({
      observationId: 'obs-1',
      instance: '01JINSTANCE000000000000001',
    });
    expect(old.report.schemaRevision).toBe('1');
    expect(old.report.attributes).toEqual({
      hostname: { value: 'host-r' },
      contact: MASK.ambiguous,
      toner: MASK.notApplicable,
    });
    const ns = (r: any) =>
      Object.fromEntries(r.report.identifiers.map((i: any) => [i.value, i.namespace]));
    // Taken from the old contact, and from toner, which does not apply to servers.
    expect(ns(old)).toEqual({ 'VM-1': undefined, T1: MASK.ambiguous, T2: MASK.notApplicable });
    // Candidates: A's old contact withheld, B's new one shown.
    const [ca, cb] = old.candidates;
    expect(ca.attributes.contact).toEqual(MASK.ambiguous);
    expect(cb.attributes.contact).toEqual({ value: 'contact-b-new' });

    // A malformed revision ('03') is left out of the reply, and withholds what it would decide.
    const malformed = (await x.review('steward', 2)).json();
    expect(malformed.report).not.toHaveProperty('schemaRevision');
    expect(malformed.report.attributes.contact).toEqual(MASK.ambiguous);
    expect(ns(malformed).T1).toEqual(MASK.ambiguous);
    expect(malformed.item).toMatchObject({ observationId: 'obs-2' });

    const fresh = (await x.review('steward', 3)).json();
    expect(fresh.report.schemaRevision).toBe('3');
    expect(fresh.report.attributes.contact).toEqual({ value: 'contact-report-new' });
    expect(ns(fresh)).toEqual({
      'VM-1': undefined,
      T1: 'attr:contact#contact-report-new',
      T2: MASK.notApplicable,
    });
    x.nothingLeaked();
  });

  it('held reports: echo a revision only within the canonical range stored evidence is checked against', async () => {
    const t = mainTables();
    const x = api(t);
    const cases = [
      ['1', true],
      ['999999999', true],
      ['1000000000', false],
      ['0', false],
      ['1e3', false],
    ] as const;
    for (const [i, [revision, canonical]] of cases.entries()) {
      // Processing's check on stored evidence and the read paths' agree.
      expect(isRevision(revision), revision).toBe(canonical);
      expect(canonicalRevision(revision) !== undefined, revision).toBe(canonical);
      t.put('ctl', reviewItem(10 + i));
      t.put('obs', report(10 + i, revision, 'contact-x'));
      const r = (await x.review('steward', 10 + i)).json();
      expect(r.report.schemaRevision, revision).toBe(canonical ? revision : undefined);
      // Never a revision from the re-add to the active one: the old definition's value is withheld.
      expect(r.report.attributes.contact, revision).toEqual(MASK.ambiguous);
    }
  });

  it('list and search summaries: withheld on every field shown, not only the one searched', async () => {
    const t = mainTables();
    const x = api(t);
    const listed = (
      await x.call('admin', 'GET /v1/assets', {
        queryStringParameters: { type: 'server' },
      })
    ).json();
    const rows = Object.fromEntries(listed.assets.map((a: any) => [a.assetId, a.attributes]));
    expect(rows[A].contact).toEqual(MASK.ambiguous);
    expect(rows[A].secret).toEqual(MASK.ambiguous);
    expect(rows[A].hostname).toEqual({ value: 'host-a' });
    expect(rows[B].contact).toEqual({ value: 'contact-b-new' });

    const found = (await x.search('admin', 'where=hostname%3AstartsWith%3Ahost')).json();
    const hits = Object.fromEntries(found.assets.map((a: any) => [a.assetId, a.attributes]));
    expect(Object.keys(hits).sort()).toEqual([A, B]);
    expect(hits[A].contact).toEqual(MASK.ambiguous);
    expect(hits[B].contact).toEqual({ value: 'contact-b-new' });
    const sorted = (await x.search('admin', '', { sort: 'rack' })).json();
    expect(sorted.assets.find((a: any) => a.assetId === A).attributes.contact).toEqual(
      MASK.ambiguous,
    );
    x.nothingLeaked();
  });

  it('search: refuses a filter or sort on a re-added field with 409 before any index read, after the clearance check', async () => {
    const t = mainTables();
    const x = api(t);
    for (const [raw, q] of [
      ['where=contact%3Aequals%3Acontact-b-new', {}],
      ['where=hostname%3AstartsWith%3Ahost&where=contact%3AstartsWith%3Ac', {}],
      ['', { sort: 'contact' }],
      ['where=secret%3Aequals%3Ax', {}],
    ] as const) {
      const r = await x.search('admin', raw, q);
      expect(r.status, raw || 'sort').toBe(409);
      expect(r.json(), raw).toMatchObject({ reason: 'ambiguous-history' });
    }
    // A field above the reader's clearance is refused for that first.
    const r = await x.search('reader', 'where=secret%3Aequals%3Ax');
    expect(r.status).toBe(403);
    expect(t.indexReads()).toBe(0);
    // Added later, widened from integer to number, and widened to servers: searchable, and the
    // old record's values found and shown.
    for (const raw of [
      'where=rack%3Aequals%3Arack-a',
      'where=bay%3Aequals%3Abay-a',
      'where=cpus%3Aequals%3A4',
    ]) {
      const found = await x.search('admin', raw);
      expect(found.status, raw).toBe(200);
      expect(
        found.json().assets.map((a: any) => a.assetId),
        raw,
      ).toEqual([A]);
    }
    // A type added later: searchable, its record found with its values shown.
    const compiled = compileSchema(REV3);
    const sw = record(E, 'switch', {
      hostname: value('sw-1', prov('2')),
      rack: value('rack-sw', prov('2')),
    });
    t.put('inv', sw);
    for (const i of indexItems(sw, compiled)) t.put('inv', { ...i });
    const swFound = await x.call('admin', 'GET /v1/assets', {
      queryStringParameters: { type: 'switch' },
      rawQueryString: 'type=switch&where=hostname%3Aequals%3Asw-1',
    });
    expect(swFound.status).toBe(200);
    expect(swFound.json().assets).toEqual([
      expect.objectContaining({
        assetId: E,
        assetType: 'switch',
        attributes: { hostname: { value: 'sw-1' }, rack: { value: 'rack-sw' } },
      }),
    ]);
    x.nothingLeaked();
  });

  it('CSV: a withheld value is an empty cell, in the default columns and in named ones', async () => {
    const t = mainTables();
    const x = api(t);
    const rowsOf = (text: string) => text.replace(/^﻿/, '').trimEnd().split('\r\n');
    const def = await x.csv('admin', { header: 'name' });
    expect(def.status).toBe(200);
    expect(rowsOf(def.text)).toEqual([
      '"assetId","assetType","hostname","contact"',
      `"${A}","server","host-a",`,
      `"${B}","server","host-b","contact-b-new"`,
    ]);
    const named = await x.csv('admin', { header: 'name', columns: 'secret,contact,rack,cpus' });
    expect(rowsOf(named.text)).toEqual([
      '"assetId","assetType","secret","contact","rack","cpus"',
      `"${A}","server",,,"rack-a","4"`,
      `"${B}","server","secret-b-new","contact-b-new",,`,
    ]);
    // A named column above the caller's clearance is still refused whole, with 403.
    expect((await x.csv('reader', { columns: 'secret' })).status).toBe(403);
    x.nothingLeaked();
  });

  it('gives the same answers whichever caller comes first, on a cold or a warm instance', async () => {
    const answers = async (order: (keyof typeof GROUP)[]) => {
      const x = api(mainTables());
      const out: Record<string, unknown> = {};
      for (const who of order) out[who] = (await x.asset(who, A)).json().asset.attributes;
      for (const who of order)
        out[`${who} again`] = (await x.asset(who, B)).json().asset.attributes;
      return out;
    };
    const one = await answers(['admin', 'reader']);
    const two = await answers(['reader', 'admin']);
    expect(one).toEqual(two);
    expect((one.reader as any).secret).toEqual(MASK.clearance);
    expect((one['admin again'] as any).secret).toEqual(value('secret-b-new', prov('3')));
  });
});

describe('which revision a value counts as recorded under', () => {
  /** Asset A with one `contact` value of this provenance, under the main history. */
  async function contactWith(provenance: unknown) {
    const t = mainTables();
    t.put('inv', record(A, 'server', { contact: value('c-x', provenance) }));
    return (await api(t).asset('admin', A)).json().asset.attributes.contact;
  }

  it('of two winners under the same name, withholds the one from before the re-add and shows the one from after it', async () => {
    expect(await contactWith(prov('1'))).toEqual(MASK.ambiguous);
    // Revision 2 had no contact field at all.
    expect(await contactWith(prov('2'))).toEqual(MASK.ambiguous);
    expect(await contactWith(prov('3'))).toEqual(value('c-x', prov('3')));
  });

  it('withholds a malformed, missing or future revision, and never falls back to the merge’s', async () => {
    for (const frozen of ['01', ' 3', '3.0', '+3', '', '0', '4', '1e0', 3, ['3'], null, undefined])
      expect(await contactWith(prov(frozen)), JSON.stringify(frozen)).toEqual(MASK.ambiguous);
    // An old winner carried into a newer merge: the observation's revision decides.
    expect(await contactWith(prov('1', 'o-1', '3'))).toEqual(MASK.ambiguous);
    expect(await contactWith(undefined)).toEqual(MASK.ambiguous);
    expect(await contactWith('not provenance')).toEqual(MASK.ambiguous);
  });

  it('judges a genuine default by its merge’s revision: shown after the break, withheld before it', async () => {
    const def = (schemaRevision: unknown, extra: Record<string, unknown> = {}) => ({
      default: true,
      rule: 'default:contact',
      schemaRevision,
      ...extra,
    });
    expect(await contactWith(def('3'))).toEqual(value('c-x', def('3')));
    expect(await contactWith(def('1'))).toEqual(MASK.ambiguous);
    // Marked default but carrying any of an observation's metadata: not a genuine default.
    for (const extra of [
      { observationId: 'o-9' },
      { sourceId: 'cmdb' },
      { instance: '01JINSTANCE000000000000001' },
      { receivedAt: '2026-12-01T00:00:00.000000000Z' },
      { observedAt: '2026-12-01T00:00:00.000000000Z' },
      { frozenSchemaRevision: '1' },
      { frozenSchemaRevision: '3' },
      { frozenSchemaVersion: '1.0' },
    ])
      expect(await contactWith(def('3', extra)), JSON.stringify(extra)).toEqual(MASK.ambiguous);
    // Marked default but chosen as an observation's winner is, or with no rule at all.
    for (const rule of ['freshest:contact', 'precedence:contact', 'default', undefined, 7])
      expect(await contactWith({ ...def('3'), rule }), String(rule)).toEqual(MASK.ambiguous);
    // Not marked `default: true`, and naming no observation: nothing recognisable.
    expect(await contactWith({ ...def('3'), default: 'true' })).toEqual(MASK.ambiguous);
    expect(await contactWith({ rule: 'x', frozenSchemaRevision: '3' })).toEqual(MASK.ambiguous);
    // An observation's provenance whose source or report is not written as ingest writes them.
    for (const ids of [
      { sourceId: ' ' },
      { observationId: '\t' },
      { sourceId: 'Cmdb' },
      { sourceId: 'a'.repeat(65) },
      { observationId: '-starts-with-a-dash' },
    ])
      expect(await contactWith({ ...prov('3'), ...ids }), JSON.stringify(ids)).toEqual(
        MASK.ambiguous,
      );
    expect(await contactWith({ ...prov('3'), sourceId: 'a'.repeat(64) })).toMatchObject({
      value: 'c-x',
    });
  });

  it('withholds a default carrying an observation’s frozen revision on detail, summaries and CSV', async () => {
    const t = mainTables();
    const contradictory = {
      default: true,
      rule: 'default:contact',
      frozenSchemaRevision: '1',
      schemaRevision: '3',
    };
    const old = record(A, 'server', {
      hostname: value('host-a', prov('1')),
      contact: value(CANARY.contactOld, contradictory),
    });
    t.put('inv', old);
    const x = api(t);
    expect((await x.asset('admin', A)).json().asset.attributes.contact).toEqual(MASK.ambiguous);
    const listed = (
      await x.call('admin', 'GET /v1/assets', { queryStringParameters: { type: 'server' } })
    ).json();
    expect(listed.assets.find((a: any) => a.assetId === A).attributes.contact).toEqual(
      MASK.ambiguous,
    );
    const csv = await x.csv('admin', { header: 'name', columns: 'contact' });
    expect(csv.status).toBe(200);
    expect(csv.text.replace(/^﻿/, '').trimEnd().split('\r\n')).toEqual([
      '"assetId","assetType","contact"',
      `"${A}","server",`,
      `"${B}","server","contact-b-new"`,
    ]);
    x.nothingLeaked();
  });
});

describe('incompatible changes and gaps', () => {
  it('withholds values from before a change of shape, of normalization, or number narrowed to integer', async () => {
    const t = new Tables();
    const before = {
      ...REV1,
      fields: [field('hostname'), field('name'), field('site'), field('load', { type: 'number' })],
    };
    const after = {
      ...REV1,
      fields: [
        field('hostname'),
        field('name', { type: 'hostname' }),
        field('site', { normalization: 'lowercase' }),
        field('load', { type: 'integer' }),
      ],
      identifierTypes: IDS(false),
    };
    putSchema(t, [{ ...before, identifierTypes: IDS(false) }, after]);
    t.put(
      'inv',
      record(A, 'server', {
        hostname: value('h', prov('1')),
        name: value('n-old', prov('1')),
        site: value('s-old', prov('1')),
        load: value(2, prov('1')),
      }),
    );
    t.put(
      'inv',
      record(B, 'server', {
        name: value('n-new', prov('2')),
        site: value('s-new', prov('2')),
        load: value(3, prov('2')),
      }),
    );
    const x = api(t);
    const a = (await x.asset('admin', A)).json().asset.attributes;
    expect(a.hostname).toEqual(value('h', prov('1')));
    for (const name of ['name', 'site', 'load']) expect(a[name], name).toEqual(MASK.ambiguous);
    const b = (await x.asset('admin', B)).json().asset.attributes;
    expect(b.name).toEqual(value('n-new', prov('2')));
    expect(b.load).toEqual(value(3, prov('2')));
  });

  it('counts every field broken after an older revision that is missing, mislabelled or does not compile, and logs which once', async () => {
    // Its document quotes this text where a compiler's message would repeat it.
    const broken = {
      ...REV1,
      identifierTypes: IDS(false),
      fields: [field(CANARY.compilerText, { type: CANARY.compilerText })],
    };
    for (const [reason, stored] of [
      ['missing', undefined],
      ['mislabelled', { ...controlKeys.schemaVersion(2), version: 7, document: REV1 }],
      ['does-not-compile', { ...controlKeys.schemaVersion(2), version: 2, document: broken }],
    ] as const) {
      const t = new Tables();
      putSchema(t, [REV1, undefined, REV1]);
      if (stored) t.put('ctl', stored);
      t.put('inv', record(A, 'server', { hostname: value('h-old', prov('1')) }));
      t.put('inv', record(B, 'server', { hostname: value('h-new', prov('3')) }));
      const x = api(t);
      expect((await x.asset('admin', A)).json().asset.attributes.hostname, reason).toEqual(
        MASK.ambiguous,
      );
      expect((await x.asset('admin', B)).json().asset.attributes.hostname, reason).toMatchObject({
        value: 'h-new',
      });
      const r = await x.search('admin', 'where=hostname%3Aequals%3Ah-new');
      expect(r.status, reason).toBe(409);
      expect(t.indexReads(), reason).toBe(0);
      const warned = x.lines.filter((l) => l.fields.revision !== undefined);
      expect(
        warned.map((l) => l.fields),
        reason,
      ).toEqual([expect.objectContaining({ revision: 2, reason })]);
      expect(JSON.stringify(x.lines), reason).not.toContain(CANARY.compilerText);
    }
  });

  it('compiler compatibility: the lineage walk reads an older revision without the admission rule', async () => {
    // Compiler separation only, not what DynamoDB holds: numbers injected after decoding (the SDK gives 2^60 as a bigint).
    // A value recorded under the revision is still shown, not withheld as unusable history.
    const older = {
      ...REV1,
      fields: [...REV1.fields, field('n', { type: 'number', default: 2 ** 60 })],
      correlation: { threshold: 1e-131, rules: [] },
    };
    expect(validateSchema(older).map((p) => p.message)).toContain(UNSTORABLE_NUMBER_MESSAGE);
    const t = new Tables();
    putSchema(t, [older, REV1]);
    t.put('inv', record(A, 'server', { hostname: value('h-old', prov('1', 'o-1', '2')) }));
    const x = api(t);
    expect((await x.asset('admin', A)).json().asset.attributes.hostname).toMatchObject({
      value: 'h-old',
    });
    expect(t.revisionReads()).toContain('V#000001');
    expect(x.lines.filter((l) => l.fields.revision !== undefined)).toEqual([]);
  });

  it('logs an unusable older revision once per instance, however often it is read', async () => {
    const t = new Tables();
    putSchema(t, [REV1, undefined, REV1]);
    t.put('inv', record(B, 'server', { hostname: value('h-new', prov('3')) }));
    // Revision 1's first read fails, so its round is not recorded and the next request reads 2
    // again.
    let fail = true;
    t.onControl = (key) => {
      if (key.sk === 'V#000001' && fail) {
        fail = false;
        throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
      }
    };
    const x = api(t);
    expect((await x.asset('admin', B)).status).toBe(503);
    expect((await x.asset('admin', B)).status).toBe(200);
    expect(t.revisionReads().filter((s) => s === 'V#000002')).toHaveLength(2);
    const warned = x.lines.filter((l) => l.fields.revision === 2);
    expect(warned.map((l) => l.fields)).toEqual([
      expect.objectContaining({ revision: 2, reason: 'missing' }),
    ]);
  });

  it('search: refuses a filter on an incompatibly changed field with 409 before interpreting its value', async () => {
    const t = new Tables();
    const one = {
      ...REV1,
      identifierTypes: IDS(false),
      fields: [
        field('hostname', { searchable: true }),
        field('load', { type: 'number', searchable: true, sortable: true }),
        field('secret', { searchable: true, sensitivity: 'restricted' }),
      ],
    };
    const two = {
      ...one,
      fields: [
        field('hostname', { searchable: true }),
        field('load', { type: 'integer', searchable: true, sortable: true }),
        field('secret', { searchable: true, sensitivity: 'restricted' }),
      ],
    };
    putSchema(t, [one, two]);
    const x = api(t);
    // Text, a decimal and a prefix: none is a valid integer filter, but the field is refused first.
    for (const raw of [
      'where=load%3Aequals%3Aabc',
      'where=load%3Aequals%3A1.5',
      'where=load%3AstartsWith%3A1',
      'where=hostname%3Aequals%3Ah&where=load%3Aequals%3Aabc',
    ]) {
      const r = await x.search('admin', raw);
      expect(r.status, raw).toBe(409);
      expect(r.json(), raw).toMatchObject({ reason: 'ambiguous-history' });
    }
    // A field above the caller's clearance is refused first, wherever it is named.
    expect(
      (await x.search('reader', 'where=load%3Aequals%3Aabc&where=secret%3Aequals%3Ax')).status,
    ).toBe(403);
    // A bad value on a field whose values can all be verified is still a 400.
    expect((await x.search('admin', 'where=hostname%3AstartsWith%3A')).status).toBe(400);
    expect(t.indexReads()).toBe(0);
  });

  it('search: answers the same whatever order the filters come in: form and names, then clearance, then history, then values', async () => {
    const t = mainTables();
    const x = api(t);
    const restricted = 'where=secret%3Aequals%3Ax';
    const both = (a: string, b: string) => [`${a}&${b}`, `${b}&${a}`];
    // A malformed filter, or one naming no field of the type: 400 beside a restricted one.
    for (const other of ['where=no-operator-here', 'where=nosuchfield%3Aequals%3Ax'])
      for (const raw of both(restricted, other)) {
        const r = await x.search('reader', raw);
        expect(r.status, raw).toBe(400);
        // The refusal names the bad filter, never the restricted field.
        expect(r.text, raw).not.toContain('secret');
      }
    // A restricted filter beside a broken field: 403 either way.
    for (const raw of both(restricted, 'where=contact%3Aequals%3Ac'))
      expect((await x.search('reader', raw)).status, raw).toBe(403);
    // A broken field beside a bad value on another: 409 either way.
    for (const raw of both('where=contact%3Aequals%3Ac', 'where=hostname%3AstartsWith%3A'))
      expect((await x.search('admin', raw)).status, raw).toBe(409);
    // A malformed sort order beside a restricted filter: 400.
    const order = await x.search('reader', restricted, { sort: 'hostname', order: 'sideways' });
    expect(order.status).toBe(400);
    expect(t.indexReads()).toBe(0);
  });

  it('past the pair limit, withholds a re-added field’s old values, refuses search on it, and logs the limit', async () => {
    const t = new Tables();
    const many = (names: string[]) => ({
      ...REV1,
      identifierTypes: IDS(false),
      fields: names.map((n) => field(n, { searchable: true })),
    });
    // Two types, so each name is two pairs: 10 pairs by the third revision, past a limit of 8.
    putSchema(t, [many(['first', 'b']), many(['c', 'd']), many(['e', 'g']), many(['first'])]);
    t.put('inv', record(A, 'server', { first: value('old', prov('1')) }));
    t.put('inv', record(B, 'server', { first: value('new', prov('4')) }));
    const x = api(t, { maxLineagePairs: 8 });
    expect((await x.asset('admin', A)).json().asset.attributes.first).toEqual(MASK.ambiguous);
    expect((await x.asset('admin', B)).json().asset.attributes.first).toMatchObject({
      value: 'new',
    });
    expect((await x.search('admin', 'where=first%3Aequals%3Anew')).status).toBe(409);
    const warned = x.lines.filter((l) => /limit/.test(l.message));
    expect(warned).toHaveLength(1);
    expect(warned[0]!.fields).toMatchObject({ limit: 8 });
  });
});

describe('reading older revisions', () => {
  /** Twenty revisions of the same schema, the last active. */
  function long(n = 20) {
    const t = new Tables();
    putSchema(
      t,
      Array.from({ length: n }, () => REV3),
    );
    t.put('inv', RECORD_B);
    return t;
  }

  it('reads them strongly, in rounds, once per instance, and only the new ones when the active one moves on', async () => {
    const t = long();
    let inFlight = 0;
    let most = 0;
    t.onControl = async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
    };
    const x = api(t);
    expect((await x.asset('admin', B)).status).toBe(200);
    const older = Array.from({ length: 19 }, (_, i) => `V#${String(i + 1).padStart(6, '0')}`);
    expect(t.revisionReads()).toEqual(['V#000020', ...older]);
    expect(most).toBeLessThanOrEqual(LINEAGE_PARALLEL);
    expect(most).toBeGreaterThan(1);
    // Warm: the pointer only.
    await x.asset('reader', B);
    expect(t.revisionReads()).toHaveLength(20);
    // The active revision moves on to 22: 22 for the schema, 21 for the lineage.
    for (const v of [21, 22])
      t.put('ctl', { ...controlKeys.schemaVersion(v), version: v, document: REV3 });
    t.put('ctl', { ...controlKeys.schemaActive(), version: 22 });
    await x.asset('admin', B);
    expect(t.revisionReads().slice(20)).toEqual(['V#000022', 'V#000021']);
  });

  it('answers 503 when it runs out of time, and the next request goes on from where it stopped', async () => {
    const t = long();
    let now = 0;
    // Each revision read takes 1.5 seconds of the store's own 20-second allowance, so it runs
    // out part-way through the second round of eight.
    t.onControl = (key) => {
      if (key.sk !== 'ACTIVE') now += 1_500;
    };
    const x = api(t, { clock: () => now });
    const first = await x.asset('admin', B);
    expect(first.status).toBe(503);
    expect(first.json().error).toMatch(/retry/);
    expect(t.revisionReads().length).toBeGreaterThan(1 + LINEAGE_PARALLEL);
    expect(t.revisionReads().length).toBeLessThan(20);
    now = 0;
    const second = await x.asset('admin', B);
    expect(second.status).toBe(200);
    // Every older revision was read once in all: the second request read only what was left.
    const older = t.revisionReads().filter((s) => s !== 'V#000020');
    expect(new Set(older).size).toBe(older.length);
    expect(older).toHaveLength(19);
    expect(t.revisionReads().filter((s) => s === 'V#000020')).toHaveLength(1);
  });

  it('answers 503 when the last round of reads ends past its deadline, and the next request uses what it read', async () => {
    const t = long(10);
    let now = 0;
    // Eight reads take 18.4 seconds; the ninth, the last older revision, ends past 20.
    t.onControl = (key) => {
      if (key.sk !== 'ACTIVE' && key.sk !== 'V#000010') now += 2_300;
    };
    const x = api(t, { clock: () => now });
    const first = await x.asset('admin', B);
    expect(first.status).toBe(503);
    expect(t.revisionReads()).toHaveLength(10);
    now = 0;
    const second = await x.asset('admin', B);
    expect(second.status).toBe(200);
    // Nothing was read again.
    expect(t.revisionReads()).toHaveLength(10);
  });

  it('answers 503 when a warm instance’s pointer read ends past its deadline', async () => {
    const t = long(3);
    let now = 0;
    const x = api(t, { clock: () => now });
    expect((await x.asset('admin', B)).status).toBe(200);
    t.onControl = (key) => {
      if (key.sk === 'ACTIVE') now += 20_000;
    };
    expect((await x.asset('admin', B)).status).toBe(503);
    t.onControl = undefined;
    expect((await x.asset('admin', B)).status).toBe(200);
  });

  it('answers 503, not "no active schema", when a pointer read that finds none ends past its deadline', async () => {
    const t = new Tables();
    let now = 0;
    t.onControl = (key) => {
      if (key.sk === 'ACTIVE') now += 20_000;
    };
    const x = api(t, { clock: () => now });
    expect((await x.asset('admin', B)).status).toBe(503);
    t.onControl = undefined;
    const settled = await x.asset('admin', B);
    expect(settled.status).toBe(404);
    expect(settled.json().error).toBe('no active schema');
  });

  it('retries a failed read on the next request, and never records it', async () => {
    const t = long(6);
    let fail = true;
    t.onControl = (key) => {
      if (key.sk === 'V#000003' && fail) {
        fail = false;
        throw Object.assign(new Error('CANARY-throttled-Ny3'), { name: 'ThrottlingException' });
      }
    };
    const x = api(t);
    const first = await x.asset('admin', B);
    expect(first.status).toBe(503);
    expect(first.text).not.toContain('CANARY-throttled-Ny3');
    expect(JSON.stringify(x.lines)).not.toContain('CANARY-throttled-Ny3');
    const second = await x.asset('admin', B);
    expect(second.status).toBe(200);
    expect(t.revisionReads().filter((s) => s === 'V#000003')).toHaveLength(2);
    expect(t.revisionReads().filter((s) => s === 'V#000002')).toHaveLength(1);
  });

  it('answers a search 503 when the older revisions run into its hard stop', async () => {
    const t = long();
    let now = 0;
    t.onControl = (key) => {
      if (key.sk !== 'ACTIVE') now += 3_000;
    };
    const x = api(t, { handlerClock: () => now });
    const r = await x.search('admin', 'where=hostname%3Aequals%3Ahost-b');
    expect(r.status).toBe(503);
    expect(t.indexReads()).toBe(0);
  });
});

describe('a CSV export whose older-revision read stalls', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers 503 with its started and finished audit lines: hard-stop at the stop, storage-timeout before it', async () => {
    for (const [how, reason] of [
      ['stall', 'hard-stop'],
      ['timeout', 'storage-timeout'],
    ] as const) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const t = mainTables();
      t.onControl = (key, signal) => {
        if (key.sk !== 'V#000001') return;
        if (how === 'timeout')
          throw Object.assign(new Error('socket timed out'), { name: 'TimeoutError' });
        // Still running at the hard stop: the deadline cancels it there, as the SDK's abort does.
        return new Promise<void>((_, reject) => {
          if (!signal) return reject(new Error('the read was not given the deadline'));
          signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        });
      };
      const x = api(t);
      const pending = x.csv('reader', {});
      await vi.advanceTimersByTimeAsync(EXPORT_HARD_STOP_MS + 1);
      const r = await pending;
      vi.useRealTimers();
      expect(r.status, how).toBe(503);
      expect(r.json(), how).toMatchObject({ reason });
      const audit = x.lines.filter((l) => l.message === 'audit').map((l) => l.fields);
      expect(
        audit.map((a) => a.action),
        how,
      ).toEqual(['inventory.export.started', 'inventory.export.finished']);
      expect(audit[1], how).toMatchObject({ status: 503, reason });
    }
  });

  it('records storage-timeout when one read times out early while another in its round stalls to the hard stop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const t = mainTables();
    t.onControl = async (key, signal) => {
      // The first of the round stalls until it is cancelled.
      if (key.sk === 'V#000001')
        return new Promise<void>((_, reject) => {
          if (!signal) return reject(new Error('the read was not given the deadline'));
          signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        });
      // The second times out on its own after a second.
      if (key.sk === 'V#000002') {
        await new Promise((r) => setTimeout(r, 1_000));
        throw Object.assign(new Error('socket timed out'), { name: 'TimeoutError' });
      }
    };
    const x = api(t);
    const pending = x.csv('reader', {});
    await vi.advanceTimersByTimeAsync(EXPORT_HARD_STOP_MS + 1);
    const r = await pending;
    vi.useRealTimers();
    expect(r.status).toBe(503);
    expect(r.json()).toMatchObject({ reason: 'storage-timeout' });
    const audit = x.lines.filter((l) => l.message === 'audit').map((l) => l.fields);
    expect(audit.map((a) => a.action)).toEqual([
      'inventory.export.started',
      'inventory.export.finished',
    ]);
    expect(audit[1]).toMatchObject({ status: 503, reason: 'storage-timeout' });
  });

  it('records storage-timeout for a read that timed out just before the hard stop, though its round settles just after it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const t = mainTables();
    t.onControl = async (key, signal) => {
      // Cancelled with its round, it takes two milliseconds to settle: until 24,001.
      if (key.sk === 'V#000001')
        return new Promise<void>((_, reject) => {
          if (!signal) return reject(new Error('the read was not given the deadline'));
          signal.addEventListener('abort', () =>
            setTimeout(
              () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
              2,
            ),
          );
        });
      // Times out on its own at 23,999, one millisecond before the hard stop.
      if (key.sk === 'V#000002') {
        await new Promise((r) => setTimeout(r, EXPORT_HARD_STOP_MS - 1));
        throw Object.assign(new Error('socket timed out'), { name: 'TimeoutError' });
      }
    };
    const x = api(t);
    const pending = x.csv('reader', {});
    await vi.advanceTimersByTimeAsync(EXPORT_HARD_STOP_MS + 10);
    const r = await pending;
    vi.useRealTimers();
    expect(r.status).toBe(503);
    expect(r.json()).toMatchObject({ reason: 'storage-timeout' });
    const audit = x.lines.filter((l) => l.message === 'audit').map((l) => l.fields);
    expect(audit[1]).toMatchObject({
      action: 'inventory.export.finished',
      status: 503,
      reason: 'storage-timeout',
    });
  });
});
