import { describe, expect, it } from 'vitest';
import { Api, ApiError, SessionExpired } from '../src/api.js';
import { canSee, identityFrom, isAdministrator, primaryRole } from '../src/auth/roles.js';
import { loadConfig, parseConfig } from '../src/config.js';
import { href, parseRoute } from '../src/router.js';
import {
  aboveClearance,
  diffSchemas,
  maskedValueReason,
  maskReason,
  summarize,
} from '../src/schemaDoc.js';
import { relativeAge } from '../src/ui/parts.js';
import { parseSchemaFile } from '../src/pages/SchemaActivate.js';
import {
  config,
  fakeFetch,
  fakeJwt,
  jsonResponse,
  makeSession,
  signedInSession,
} from './helpers.js';

describe('config.json', () => {
  it('accepts https addresses and trims trailing slashes', () => {
    expect(
      parseConfig({
        apiUrl: 'https://api.example.com/',
        signInUrl: 'https://signin.example.com',
        clientId: 'abc',
        collectorTokenUrl: 'https://c.example.com/oauth2/token',
        ingestScope: 'muster-ingest/observations:write',
      }),
    ).toEqual({
      apiUrl: 'https://api.example.com',
      signInUrl: 'https://signin.example.com',
      clientId: 'abc',
      collectorTokenUrl: 'https://c.example.com/oauth2/token',
      ingestScope: 'muster-ingest/observations:write',
    });
  });

  it.each([
    [
      { apiUrl: 'http://api.example.com', signInUrl: 'https://s.example.com', clientId: 'a' },
      /https/,
    ],
    [{ apiUrl: 'https://api.example.com', signInUrl: 'https://s.example.com' }, /clientId/],
    [
      { apiUrl: 'https://u:p@api.example.com', signInUrl: 'https://s.example.com', clientId: 'a' },
      /credentials/,
    ],
    [{ apiUrl: 'not a url', signInUrl: 'https://s.example.com', clientId: 'a' }, /not a URL/],
    [{ signInUrl: 'https://s.example.com', clientId: 'a' }, /apiUrl is missing/],
    [null, /not an object/],
  ])('refuses %j', (raw, message) => {
    expect(() => parseConfig(raw)).toThrow(message);
  });

  it('allows plain http only to this machine, for local development', () => {
    expect(
      parseConfig({
        apiUrl: 'http://localhost:4000',
        signInUrl: 'http://127.0.0.1:4001',
        clientId: 'a',
      }).apiUrl,
    ).toBe('http://localhost:4000');
  });

  it('loads from /config.json and reports a missing file', async () => {
    const ok = fakeFetch(() =>
      jsonResponse(200, {
        apiUrl: 'https://a.example.com',
        signInUrl: 'https://s.example.com',
        clientId: 'c',
      }),
    );
    expect((await loadConfig(ok.fn)).clientId).toBe('c');
    expect(ok.calls[0]!.url).toBe('/config.json');
    const missing = fakeFetch(() => new Response('', { status: 404 }));
    await expect(loadConfig(missing.fn)).rejects.toThrow(/HTTP 404/);
  });
});

describe('roles', () => {
  it('maps known groups and ignores everything else', () => {
    const id = identityFrom(
      fakeJwt({
        'cognito:groups': ['muster-operator', 'muster-root', 'admins', 7],
        username: 'op-b',
      }),
    );
    expect([...id.roles]).toEqual(['operator']);
    expect(id.username).toBe('op-b');
    expect(canSee(id, 'sources')).toBe(true);
    expect(canSee(id, 'schema')).toBe(true);
    expect(isAdministrator(id)).toBe(false);
    expect(primaryRole(id)).toBe('Operator');
  });

  it('gives a reader the schema only', () => {
    const id = identityFrom(fakeJwt({ 'cognito:groups': ['muster-reader'] }));
    expect(canSee(id, 'sources')).toBe(false);
    expect(canSee(id, 'collectors')).toBe(false);
    expect(canSee(id, 'schema')).toBe(true);
  });

  it('treats a malformed token as no roles', () => {
    expect(identityFrom('garbage').roles.size).toBe(0);
    expect(identityFrom('a.!!!.c').roles.size).toBe(0);
    expect(primaryRole(identityFrom('x'))).toBe('No role');
  });
});

describe('router', () => {
  it.each([
    ['', { screen: 'home' }],
    ['#/', { screen: 'home' }],
    ['#/sources', { screen: 'sources' }],
    ['#/inventory', { screen: 'inventory' }],
    ['#/inventory/virtual-system', { screen: 'inventory', assetType: 'virtual-system' }],
    ['#/assets/01JA', { screen: 'asset', assetId: '01JA' }],
    ['#/assets/%E0%A4%A', { screen: 'unknown', path: '/assets/%E0%A4%A' }],
    ['#/review', { screen: 'review' }],
    [
      '#/review/2026-10-17T11%3A00%3A00.000Z~Rab',
      { screen: 'review-item', itemId: '2026-10-17T11:00:00.000Z~Rab' },
    ],
    ['#/review/%E0%A4%A', { screen: 'unknown', path: '/review/%E0%A4%A' }],
    ['#/add-source', { screen: 'source-new' }],
    ['#/sources/example-cmdb', { screen: 'source', sourceId: 'example-cmdb' }],
    ['#/collectors', { screen: 'collectors' }],
    ['#/schema', { screen: 'schema' }],
    ['#/schema/activate', { screen: 'schema-activate' }],
    ['#/sources/new', { screen: 'source', sourceId: 'new' }],
    ['#/nope', { screen: 'unknown', path: '/nope' }],
    ['#/sources/%E0%A4%A', { screen: 'unknown', path: '/sources/%E0%A4%A' }],
  ])('%s', (hash, route) => {
    expect(parseRoute(hash)).toEqual(route);
  });

  it('round-trips through href', () => {
    for (const hash of [
      '#/sources',
      '#/sources/a-b',
      '#/schema/activate',
      '#/collectors',
      '#/',
      '#/inventory',
      '#/inventory/t',
      '#/assets/01JA',
      '#/review',
      '#/review/2026-10-17T11%3A00%3A00.000Z~Rab',
    ])
      expect(href(parseRoute(hash))).toBe(hash);
    expect(href({ screen: 'source', sourceId: 'a/b' })).toBe('#/sources/a%2Fb');
  });
});

describe('Api', () => {
  it('sends the access token as a bearer token and unwraps the reply', async () => {
    const s = await signedInSession(['muster-administrator']);
    const f = fakeFetch(() => jsonResponse(200, { sources: [{ sourceId: 'a' }] }));
    const api = new Api(config.apiUrl, s.session, f.fn);
    expect(await api.listSources()).toEqual([{ sourceId: 'a' }]);
    expect(f.calls[0]!.url).toBe(`${config.apiUrl}/v1/sources`);
    expect((f.calls[0]!.init!.headers as Record<string, string>).authorization).toBe(
      `Bearer ${s.token}`,
    );
    expect(f.calls[0]!.init!.body).toBeUndefined();
  });

  it('encodes ids into the path and sends JSON bodies', async () => {
    const s = await signedInSession(['muster-administrator']);
    const f = fakeFetch(() => jsonResponse(200, { collector: { collectorId: 'x' } }));
    const api = new Api(config.apiUrl, s.session, f.fn);
    await api.updateCollector('a/b', { enabled: false });
    expect(f.calls[0]!.url).toBe(`${config.apiUrl}/v1/collectors/a%2Fb`);
    expect(f.calls[0]!.init!.method).toBe('PUT');
    expect(JSON.parse(String(f.calls[0]!.init!.body))).toEqual({ enabled: false });
  });

  it('keeps the API error shape: message, problems and request id', async () => {
    const s = await signedInSession(['muster-administrator']);
    const f = fakeFetch(() =>
      jsonResponse(400, {
        requestId: 'req-1',
        error: 'invalid collector',
        problems: [{ path: 'collectorId', message: 'ids are lowercase kebab-case' }],
      }),
    );
    const api = new Api(config.apiUrl, s.session, f.fn);
    const err = (await api
      .createCollector({ collectorId: 'X', displayName: 'x', sourceIds: ['a'] })
      .catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
    expect(err.message).toBe('invalid collector');
    expect(err.requestId).toBe('req-1');
    expect(err.problems).toHaveLength(1);
  });

  it('falls back to the request id header and a generic message', async () => {
    const s = await signedInSession(['muster-administrator']);
    const f = fakeFetch(
      () => new Response('gateway', { status: 502, headers: { 'x-request-id': 'h-1' } }),
    );
    const err = (await new Api(config.apiUrl, s.session, f.fn)
      .listSources()
      .catch((e: unknown) => e)) as ApiError;
    expect(err.message).toMatch(/HTTP 502/);
    expect(err.requestId).toBe('h-1');
  });

  it('reports an unreachable API', async () => {
    const s = await signedInSession(['muster-administrator']);
    const f = fakeFetch(() => {
      throw new TypeError('network');
    });
    await expect(new Api(config.apiUrl, s.session, f.fn).listSources()).rejects.toThrow(
      /could not be reached/,
    );
  });

  it('treats 404 from GET /v1/schema as no active schema', async () => {
    const s = await signedInSession(['muster-reader']);
    const f = fakeFetch(() => jsonResponse(404, { error: 'no active schema' }));
    expect(await new Api(config.apiUrl, s.session, f.fn).getSchema()).toBeUndefined();
  });

  it('returns nothing for 204', async () => {
    const s = await signedInSession(['muster-administrator']);
    const f = fakeFetch(() => new Response(null, { status: 204 }));
    expect(await new Api(config.apiUrl, s.session, f.fn).deleteCollector('c')).toBeUndefined();
  });

  it('on 401 refreshes once and retries, then gives up and ends the session', async () => {
    const s = await signedInSession(['muster-administrator']);
    let calls = 0;
    const f = fakeFetch(() => {
      calls += 1;
      return calls === 1
        ? jsonResponse(401, { message: 'Unauthorized' })
        : jsonResponse(200, { sources: [] });
    });
    expect(await new Api(config.apiUrl, s.session, f.fn).listSources()).toEqual([]);
    expect(calls).toBe(2);

    const always = fakeFetch(() => jsonResponse(401, { message: 'Unauthorized' }));
    await expect(new Api(config.apiUrl, s.session, always.fn).listSources()).rejects.toBeInstanceOf(
      SessionExpired,
    );
    expect(always.calls).toHaveLength(2);
    expect(s.session.signedIn).toBe(false);
  });

  it('refuses to call without a session', async () => {
    const { session } = makeSession();
    const f = fakeFetch(() => jsonResponse(200, {}));
    await expect(new Api(config.apiUrl, session, f.fn).listSources()).rejects.toBeInstanceOf(
      SessionExpired,
    );
    expect(f.calls).toHaveLength(0);
  });
});

const schemaV1 = {
  name: 'Example',
  schemaVersion: '1.0',
  assetTypes: [{ name: 'virtual-system', label: 'Virtual system' }, { name: 'container' }],
  identifierTypes: [
    { name: 'vm-id', strength: 'strong', namespace: { kind: 'field', field: 'hypervisor' } },
    { name: 'source-native-id', strength: 'strong', namespace: { kind: 'source' } },
    { name: 'fqdn', strength: 'weak', namespace: { kind: 'global' } },
  ],
  fields: [
    { name: 'hostname', label: 'Hostname', type: 'string', searchable: true, required: true },
    {
      name: 'environment',
      label: 'Environment',
      type: 'enum',
      allowedValues: ['dev', 'prod'],
      lowCardinality: true,
    },
    {
      name: 'tags',
      label: 'Tags',
      type: 'list',
      items: 'string',
      exportable: false,
      display: false,
    },
    {
      name: 'owner',
      label: 'Owner',
      type: 'email',
      sensitivity: 'confidential',
      appliesTo: ['virtual-system'],
      merge: { strategy: 'freshest' },
    },
    { label: 'no name' },
  ],
  correlation: { rules: [{ name: 'r1' }, { name: 'r2' }] },
};

describe('schema summary', () => {
  it('picks out names, labels, types and flags', () => {
    const s = summarize(schemaV1);
    expect(s.name).toBe('Example');
    expect(s.assetTypes.map((t) => t.label)).toEqual(['Virtual system', 'container']);
    expect(s.fields.map((f) => f.type)).toEqual([
      'string',
      'enum · 2 values',
      'list of string',
      'email',
    ]);
    expect(s.fields[0]!.flags).toEqual(['required', 'searchable']);
    expect(s.fields[1]!.flags).toEqual(['lowCardinality']);
    expect(s.fields[2]!.flags).toEqual(['hidden', 'notExportable']);
    expect(s.fields[3]).toMatchObject({
      sensitivity: 'confidential',
      merge: 'freshest',
      appliesTo: ['virtual-system'],
    });
    expect(s.identifierTypes.map((i) => i.namespace)).toEqual([
      'its hypervisor',
      'its source',
      'global',
    ]);
    expect(s.ruleCount).toBe(2);
  });

  it('marks the fields above the clearance the API reports, and fails closed without one', () => {
    const doc = {
      fields: [
        { name: 'plain', label: 'Plain', type: 'string' },
        { name: 'inner', label: 'Inner', type: 'string', sensitivity: 'internal' },
        { name: 'conf', label: 'Conf', type: 'string', sensitivity: 'confidential' },
        { name: 'rest', label: 'Rest', type: 'string', sensitivity: 'restricted' },
        { name: 'odd', label: 'Odd', type: 'string', sensitivity: 'public' },
      ],
    };
    const hidden = (clearance?: string) =>
      summarize(doc, clearance)
        .fields.filter((f) => f.withheld)
        .map((f) => f.name);
    expect(hidden('internal')).toEqual(['conf', 'rest', 'odd']);
    expect(hidden('confidential')).toEqual(['rest', 'odd']);
    expect(hidden('restricted')).toEqual(['odd']);
    expect(hidden(undefined)).toEqual(['conf', 'rest', 'odd']);
    expect(hidden('everything')).toEqual(['conf', 'rest', 'odd']);
    expect(aboveClearance(undefined, 'internal')).toBe(false);
    expect(aboveClearance('restricted', 'restricted')).toBe(false);
    const fields = summarize(doc, 'internal').fields;
    expect(maskReason(fields[2])).toBe('Confidential: above your clearance.');
    expect(maskReason(fields[3])).toBe('Restricted: above your clearance.');
    expect(maskReason(undefined)).toBe('Not in the active schema: hidden from every role.');
  });

  it('explains a withheld value by the reason the API gave, else by the field’s clearance', () => {
    const byField = 'Confidential: above your clearance.';
    expect(maskedValueReason('not-applicable', byField)).toBe(
      'Not a field of this asset type in the active schema: hidden from every role.',
    );
    expect(maskedValueReason('ambiguous', byField)).toBe(
      "Cannot be verified as recorded under this field's current definition: hidden from every role.",
    );
    for (const other of ['clearance', undefined, 'something-new', 3])
      expect(maskedValueReason(other, byField)).toBe(byField);
  });

  it('survives anything', () => {
    expect(summarize(null)).toMatchObject({ name: 'Unnamed schema', fields: [], ruleCount: 0 });
    expect(summarize({ fields: 'x', assetTypes: [null, 3] }).fields).toEqual([]);
  });

  it('lists additions, changes and removals by name', () => {
    const v2 = structuredClone(schemaV1) as typeof schemaV1;
    v2.fields = v2.fields.filter((f) => f.name !== 'tags');
    v2.fields[0]!.label = 'Host name';
    v2.assetTypes.push({ name: 'network-device', label: 'Network device' });
    v2.correlation.rules.pop();
    expect(diffSchemas(schemaV1, v2)).toEqual({
      added: ['Asset type network-device'],
      removed: ['Field tags'],
      changed: ['Field hostname', 'Correlation rules'],
    });
    expect(diffSchemas(undefined, schemaV1).added).toHaveLength(9);
  });

  it('shows changes confined to global settings', () => {
    const before = {
      ...schemaV1,
      defaults: { merge: 'precedence' },
      freshness: { defaultHours: 24 },
    };
    const after = {
      ...schemaV1,
      defaults: { merge: 'freshest' },
      freshness: { defaultHours: 12 },
      extra: 1,
    };
    expect(diffSchemas(before, after).changed).toEqual(['Defaults', 'Setting extra', 'Freshness']);
  });
});

describe('schema files', () => {
  it('reads YAML and JSON', () => {
    expect(parseSchemaFile('s.yaml', 'name: A\nfields: []\n')).toEqual({ name: 'A', fields: [] });
    expect(parseSchemaFile('s.json', '{"name":"B"}')).toEqual({ name: 'B' });
  });

  it('refuses YAML aliases (no exponential expansion in the browser)', () => {
    const bomb = 'a: &a [x, x]\nb: [*a, *a]\n';
    expect(() => parseSchemaFile('s.yaml', bomb)).toThrow();
  });
});

describe('relativeAge', () => {
  const now = Date.parse('2026-10-17T12:00:00Z');
  it.each([
    ['2026-10-17T11:59:30Z', '30 s ago'],
    ['2026-10-17T11:48:00Z', '12 min ago'],
    ['2026-10-17T09:00:00Z', '3 h ago'],
    ['2026-10-14T12:00:00Z', '3 d ago'],
    ['2026-08-01T00:00:00Z', '2026-08-01'],
    ['2026-10-17T12:05:00Z', 'just now'],
    ['not a time', 'not a time'],
  ])('%s', (iso, text) => {
    expect(relativeAge(iso, now)).toBe(text);
  });
});
