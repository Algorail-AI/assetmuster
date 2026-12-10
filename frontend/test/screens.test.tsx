import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { Api } from '../src/api.js';
import { config, fakeFetch, jsonResponse, makeSession, signedInSession } from './helpers.js';

interface Backend {
  sources: Record<string, unknown>[];
  collectors: Record<string, unknown>[];
  schema?: { version: number; activatedAt: string; clearance?: string; document: unknown };
  /** Force a reply for "METHOD /path". */
  override: Record<string, () => Response | Promise<Response>>;
  assets: Record<string, unknown>[];
  details: Record<string, Record<string, unknown>>;
  reviews: Record<string, unknown>[];
  reviewDetails: Record<string, Record<string, unknown>>;
  /** Each asset's change history, newest first; served two entries a page. */
  changes: Record<string, Record<string, unknown>[]>;
}

const ITEM = `2026-10-17T11:00:00.000Z~R${'a'.repeat(32)}`;

function reviewRow(n: number, over: Record<string, unknown> = {}) {
  return {
    itemId: n === 1 ? ITEM : `2026-10-1${n}T00:00:00.000Z~R${String(n).repeat(32)}`,
    reviewId: `R${String(n).repeat(32)}`,
    status: 'open',
    sourceId: 'example-cmdb',
    observationId: `obs-park-${n}`,
    receivedAt: '2026-10-17T11:00:00.000Z',
    reason: 'ambiguous',
    candidateCount: 2,
    ...over,
  };
}

const NOW = '2026-10-17T12:00:00.000Z';

function newBackend(): Backend {
  return {
    sources: [
      {
        sourceId: 'example-cmdb',
        displayName: 'Example CMDB',
        enabled: true,
        defaultPriority: 100,
        defaultObservationMode: 'snapshot',
        allowedAssetTypes: [],
        allowedFields: [],
        authoritativeFields: ['hostname'],
        expectedUpdateFrequencyHours: 6,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    collectors: [
      {
        collectorId: 'col-cmdb',
        displayName: 'CMDB exporter',
        sourceIds: ['example-cmdb'],
        clientId: 'client-1',
        enabled: false,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    schema: {
      version: 3,
      activatedAt: NOW,
      // A reader's, as the API computes it from the token (ADR-0012).
      clearance: 'internal',
      document: {
        name: 'Example inventory',
        assetTypes: [{ name: 'virtual-system', label: 'Virtual system' }],
        identifierTypes: [{ name: 'vm-id', strength: 'strong', namespace: { kind: 'global' } }],
        fields: [
          {
            name: 'hostname',
            label: 'Hostname',
            type: 'string',
            searchable: true,
            merge: { strategy: 'freshest' },
          },
          { name: 'owner', label: 'Owner', type: 'email', sensitivity: 'confidential' },
        ],
      },
    },
    override: {},
    reviews: [
      reviewRow(1),
      reviewRow(2, {
        reason: 'holder-overflow',
        candidateCount: 26,
        candidateCountIsMinimum: true,
      }),
      reviewRow(3, { reason: 'source-limit', candidateCount: 1 }),
    ],
    reviewDetails: {
      [ITEM]: {
        item: {
          ...reviewRow(1),
          instance: 'i-1',
          rules: [
            { rule: 'vm-id', count: 2 },
            // The resolver records 0 for a rule it could not finish: never shown as a count.
            { rule: 'hostname-ip', count: 0, truncated: true },
            { rule: 'serial-exact', count: 0, ambiguousRaw: true },
          ],
        },
        report: {
          observedAt: '2026-10-17T10:59:00.000Z',
          assetType: 'virtual-system',
          observationMode: 'snapshot',
          schemaRevision: '3',
          identifiers: [
            { type: 'vm-id', strength: 'strong', value: 'VM-42', normalized: 'vm-42' },
            {
              type: 'tag',
              strength: 'weak',
              value: 'T-1',
              namespace: { masked: true, reason: 'ambiguous' },
            },
          ],
          attributes: {
            hostname: { value: 'web-42' },
            owner: { masked: true, reason: 'clearance' },
          },
          artifactCount: 0,
        },
        candidates: [
          {
            assetId: '01JASSET000000000000000001',
            assetType: 'virtual-system',
            sourceCount: 2,
            attributes: { hostname: { value: 'web-01' } },
          },
          { assetId: '01JASSET000000000000000002', pending: true },
        ],
      },
    },
    assets: [
      {
        assetId: '01JASSET000000000000000001',
        assetType: 'virtual-system',
        lastObservedAt: '2026-10-17T10:00:00.000000000Z',
        sourceCount: 2,
        attributes: {
          hostname: { value: 'web-01' },
          owner: { masked: true, reason: 'clearance' },
        },
      },
      { assetId: '01JASSET000000000000000002', assetType: 'virtual-system', pending: true },
      {
        assetId: '01JASSET000000000000000003',
        assetType: 'virtual-system',
        sourceCount: 1,
        attributes: { hostname: { value: null } },
      },
    ],
    changes: {
      '01JASSET000000000000000001': [
        {
          mergeGen: 4,
          at: '2026-10-17T11:58:00.000Z',
          kind: 'merge',
          fields: [
            {
              field: 'hostname',
              before: { value: 'web-00', provenance: { sourceId: 'scan' } },
              after: {
                value: 'web-01',
                provenance: {
                  sourceId: 'example-cmdb',
                  observationId: 'obs-77',
                  rule: 'precedence:hostname',
                },
              },
            },
            { field: 'owner', masked: true, reason: 'clearance' },
            { field: 'site', masked: true, reason: 'ambiguous' },
          ],
          sources: { added: ['example-cmdb'], removed: [] },
        },
        { mergeGen: 3, at: '2026-10-16T09:00:00.000Z', kind: 'rebuild', runId: 'r1', fields: [] },
        {
          mergeGen: 2,
          at: '2026-10-15T09:00:00.000Z',
          kind: 'merge',
          truncated: true,
          changedFields: ['hostname', 'tags'],
          fields: [],
        },
        {
          mergeGen: 1,
          at: '2026-10-14T09:00:00.000Z',
          kind: 'merge',
          created: true,
          fields: [
            {
              field: 'hostname',
              after: { value: 'web-00', provenance: { sourceId: 'scan', observationId: 'o1' } },
            },
            { field: 'site', after: { value: 'bldg-1', provenance: { default: true } } },
          ],
        },
      ],
    },
    details: {
      '01JASSET000000000000000001': {
        assetId: '01JASSET000000000000000001',
        assetType: 'virtual-system',
        lastObservedAt: '2026-10-17T10:00:00.000000000Z',
        attributes: {
          hostname: {
            value: 'web-01',
            provenance: {
              sourceId: 'example-cmdb',
              observationId: 'obs-77',
              observedAt: '2026-10-17T10:00:00.000000000Z',
              rule: 'precedence:hostname',
            },
          },
          owner: { masked: true, reason: 'clearance' },
          rack: { masked: true, reason: 'not-applicable' },
          site: { value: 'bldg-1', provenance: { default: true, rule: 'default:site' } },
          tags: { value: { env: 'test' }, provenance: { sourceId: 'scan', observationId: 'o2' } },
        },
        sources: [
          { sourceId: 'example-cmdb', lastObservedAt: '2026-10-17T10:00:00.000000000Z' },
          { sourceId: 'scan' },
        ],
        artifacts: [
          {
            sha256: 'a'.repeat(64),
            mediaType: 'text/plain',
            bytes: 12,
            sourceId: 'scan',
            kind: 'report',
          },
        ],
      },
    },
  };
}

/** A small in-memory stand-in for the administration API, enough for the screens. */
interface Request {
  method: string;
  path: string;
  query?: string;
  body?: unknown;
}

function apiHandler(b: Backend, requests: Request[]) {
  return (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    requests.push({
      method,
      path: u.pathname,
      ...(u.search ? { query: u.search } : {}),
      ...(body ? { body } : {}),
    });
    const key = `${method} ${u.pathname}`;
    if (b.override[key]) return b.override[key]!();
    if (key === 'GET /v1/assets.csv')
      return new Response('\uFEFF"Asset ID","Asset type"\r\n', {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition':
            'attachment; filename="muster-virtual-system-2026-10-26T1405Z.csv"',
        },
      });
    if (key === 'GET /v1/assets') {
      const type = u.searchParams.get('type');
      const cursor = u.searchParams.get('cursor');
      const list = searched(
        b.assets.filter((a) => a.assetType === type),
        u.searchParams,
      );
      const start = cursor ? Number(cursor) : 0;
      const page = list.slice(start, start + 2);
      return jsonResponse(200, {
        assets: page,
        columns: ['hostname', 'owner'],
        ...(start + 2 < list.length ? { nextCursor: String(start + 2) } : {}),
      });
    }
    const changesPath = /^\/v1\/assets\/([^/]+)\/changes$/.exec(u.pathname);
    if (changesPath && method === 'GET') {
      const id = decodeURIComponent(changesPath[1]!);
      if (!b.details[id]) return jsonResponse(404, { error: 'asset not found' });
      const all = b.changes[id] ?? [];
      const start = Number(u.searchParams.get('cursor') ?? 0);
      return jsonResponse(200, {
        assetId: id,
        changes: all.slice(start, start + 2),
        ...(start + 2 < all.length ? { nextCursor: String(start + 2) } : {}),
      });
    }
    const assetPath = /^\/v1\/assets\/(.+)$/.exec(u.pathname);
    if (assetPath && method === 'GET') {
      const a = b.details[decodeURIComponent(assetPath[1]!)];
      return a ? jsonResponse(200, { asset: a }) : jsonResponse(404, { error: 'asset not found' });
    }
    if (key === 'GET /v1/review') {
      const start = Number(u.searchParams.get('cursor') ?? 0);
      return jsonResponse(200, {
        items: b.reviews.slice(start, start + 2),
        ...(start + 2 < b.reviews.length ? { nextCursor: String(start + 2) } : {}),
      });
    }
    const reviewPath = /^\/v1\/review\/(.+)$/.exec(u.pathname);
    if (reviewPath && method === 'GET') {
      const r = b.reviewDetails[decodeURIComponent(reviewPath[1]!)];
      return r ? jsonResponse(200, r) : jsonResponse(404, { error: 'review item not found' });
    }
    if (key === 'GET /v1/sources') return jsonResponse(200, { sources: b.sources });
    if (key === 'GET /v1/collectors') return jsonResponse(200, { collectors: b.collectors });
    if (key === 'GET /v1/schema')
      return b.schema
        ? jsonResponse(200, b.schema)
        : jsonResponse(404, { error: 'no active schema' });
    if (key === 'PUT /v1/schema') {
      b.schema = { version: (b.schema?.version ?? 0) + 1, activatedAt: NOW, document: body };
      return jsonResponse(201, { version: b.schema.version, activatedAt: NOW });
    }
    const src = /^\/v1\/sources\/(.+)$/.exec(u.pathname);
    if (src && method === 'GET') {
      const s = b.sources.find((x) => x.sourceId === decodeURIComponent(src[1]!));
      return s
        ? jsonResponse(200, { source: s })
        : jsonResponse(404, { error: 'source not found' });
    }
    if (src && method === 'PUT') {
      const record = {
        ...body,
        sourceId: decodeURIComponent(src[1]!),
        createdAt: NOW,
        updatedAt: NOW,
      };
      b.sources = [...b.sources.filter((x) => x.sourceId !== record.sourceId), record];
      return jsonResponse(201, { source: record });
    }
    if (key === 'POST /v1/collectors') {
      const record = {
        ...body,
        clientId: 'new-client-id',
        enabled: true,
        createdAt: NOW,
        updatedAt: NOW,
      };
      b.collectors.push(record);
      return jsonResponse(201, {
        collector: record,
        credentials: { clientId: 'new-client-id', clientSecret: 'example-secret-not-real' },
      });
    }
    const col = /^\/v1\/collectors\/(.+)$/.exec(u.pathname);
    if (col && method === 'PUT') {
      const c = b.collectors.find((x) => x.collectorId === decodeURIComponent(col[1]!))!;
      Object.assign(c, body);
      return jsonResponse(200, { collector: c });
    }
    if (col && method === 'DELETE') {
      b.collectors = b.collectors.filter((x) => x.collectorId !== decodeURIComponent(col[1]!));
      return new Response(null, { status: 204 });
    }
    return jsonResponse(404, { error: `no route for ${key}` });
  };
}

/** The search API, roughly: whole-value or prefix matches ignoring case, and a sort. */
function searched(assets: Record<string, unknown>[], q: URLSearchParams) {
  const valueOf = (a: Record<string, unknown>, field: string) => {
    const v = (a.attributes as Record<string, { value?: unknown }> | undefined)?.[field]?.value;
    return v === undefined || v === null ? undefined : String(v).toLowerCase();
  };
  let list = assets;
  for (const where of q.getAll('where')) {
    const [, field, op, value] = /^([^:]+):(equals|startsWith):([\s\S]*)$/.exec(where)!;
    list = list.filter((a) => {
      const v = valueOf(a, field!);
      return (
        v !== undefined &&
        (op === 'equals' ? v === value!.toLowerCase() : v.startsWith(value!.toLowerCase()))
      );
    });
  }
  const sort = q.get('sort');
  if (sort) {
    const sign = q.get('order') === 'desc' ? -1 : 1;
    list = [...list].sort((a, b) => {
      const [x, y] = [valueOf(a, sort), valueOf(b, sort)];
      if (x === y) return 0;
      if (x === undefined) return 1;
      if (y === undefined) return -1;
      return x < y ? -sign : sign;
    });
  }
  return list;
}

async function start(
  groups: string[],
  hash = '#/',
  backend = newBackend(),
  { strict = false } = {},
) {
  window.location.hash = hash;
  const s = await signedInSession(groups);
  const requests: Request[] = [];
  const f = fakeFetch(apiHandler(backend, requests));
  const api = new Api(config.apiUrl, s.session, f.fn);
  const app = <App services={{ config, session: s.session, api }} />;
  // StrictMode runs every effect twice, as the production entry point's development build does.
  render(strict ? <StrictMode>{app}</StrictMode> : app);
  await screen.findByRole('navigation', { name: 'Main' });
  return { ...s, backend, requests, api };
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('sign-in screen', () => {
  it('is shown when signed out, with any sign-in error, and starts managed login', async () => {
    const s = makeSession();
    const api = new Api(config.apiUrl, s.session);
    render(
      <App
        services={{ config, session: s.session, api }}
        signInError="Sign-in did not complete: nope"
      />,
    );
    expect((await screen.findByRole('alert')).textContent).toMatch('nope');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(s.navigations[0]).toContain('/oauth2/authorize?'));
  });
});

describe('navigation by role', () => {
  it('shows an administrator every screen and opens the inventory from the root', async () => {
    await start(['muster-administrator']);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['Inventory', 'Review queue', 'Sources', 'Collectors', 'Schema']);
    await waitFor(() => expect(window.location.hash).toBe('#/inventory'));
    expect(await screen.findByRole('navigation', { name: 'Asset types' })).toBeTruthy();
    expect(screen.getByText('Administrator')).toBeTruthy();
  });

  it('shows a reader the inventory and the schema, and refuses other screens by address', async () => {
    await start(['muster-reader'], '#/collectors');
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['Inventory', 'Schema']);
    expect(screen.getByRole('alert').textContent).toMatch('You do not have permission');
  });

  it('says so when the account has no Muster role', async () => {
    await start(['someone-else']);
    expect(screen.getByRole('alert').textContent).toMatch('no Muster role');
  });

  it('shows not found for an unknown address', async () => {
    await start(['muster-administrator'], '#/nowhere');
    expect(screen.getByRole('alert').textContent).toMatch('There is no screen at this address');
  });
});

describe('inventory', () => {
  it('lists assets of the first type, masks what the API masks, and pages', async () => {
    await start(['muster-reader'], '#/inventory');
    expect(await screen.findByText('01JASSET000000000000000001')).toBeTruthy();
    expect(screen.getByText('web-01')).toBeTruthy();
    expect(screen.getAllByText('Masked').length).toBeGreaterThan(0);
    expect(screen.getByText('Being assembled…')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Hostname' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('01JASSET000000000000000003')).toBeTruthy();
    expect(screen.getByText('empty')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(await screen.findByText('01JASSET000000000000000001')).toBeTruthy();
  });

  it('says when a type has no assets yet', async () => {
    const b = newBackend();
    b.assets = [];
    await start(['muster-reader'], '#/inventory/virtual-system', b);
    expect(await screen.findByText('No assets of this type yet')).toBeTruthy();
  });

  it('shows an asset: values with their source, masked and default fields, sources and artifacts', async () => {
    await start(['muster-reader'], '#/assets/01JASSET000000000000000001');
    const fields = within(await screen.findByRole('region', { name: 'Fields' }));
    expect(fields.getByText('Hostname')).toBeTruthy();
    expect(fields.getByText('web-01')).toBeTruthy();
    expect(fields.getByText('obs-77')).toBeTruthy();
    expect(screen.getByText('Hidden. Confidential: above your clearance.')).toBeTruthy();
    // Withheld for every role, whatever the clearance: the reason the API gave is shown.
    expect(
      screen.getByText(
        'Hidden. Not a field of this asset type in the active schema: hidden from every role.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Schema default')).toBeTruthy();
    expect(screen.getByText('{"env":"test"}')).toBeTruthy();
    expect(screen.getAllByText('scan').length).toBeGreaterThan(0);
    expect(screen.getByText(/text\/plain, 12 bytes, report/)).toBeTruthy();
  });

  it("shows the asset's change history to every role, newest first, masked, and pages back", async () => {
    await start(['muster-reader'], '#/assets/01JASSET000000000000000001');
    const history = within(await screen.findByRole('list', { name: 'Changes, newest first' }));
    expect(history.getByText('web-00')).toBeTruthy();
    expect(
      history.getByText('Reported by example-cmdb in obs-77, rule precedence:hostname.'),
    ).toBeTruthy();
    expect(history.getByText('(value hidden. Confidential: above your clearance.)')).toBeTruthy();
    expect(
      history.getByText(
        "(value hidden. Cannot be verified as recorded under this field's current definition: hidden from every role.)",
      ),
    ).toBeTruthy();
    expect(history.getByText('example-cmdb')).toBeTruthy();
    expect(history.getByText('A repair rebuild reproduced the record unchanged.')).toBeTruthy();
    expect(history.queryByText('Record created')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show older changes' }));
    expect(await history.findByText('Record created')).toBeTruthy();
    expect(history.getByText('hostname, tags')).toBeTruthy();
    expect(history.getByText('The schema default.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show older changes' })).toBeNull();
    expect(history.getAllByRole('listitem').length).toBeGreaterThanOrEqual(4);
  });

  it('says when an asset has no history yet', async () => {
    const b = newBackend();
    b.changes = {};
    await start(['muster-reader'], '#/assets/01JASSET000000000000000001', b);
    expect(await screen.findByText('No changes recorded yet.')).toBeTruthy();
  });

  it('shows a blocked asset as a notice, not a crash', async () => {
    const b = newBackend();
    b.details['01JASSET000000000000000009'] = {
      assetId: '01JASSET000000000000000009',
      assetType: 'virtual-system',
      blocked: true,
      sizes: { record: 999_999 },
    };
    await start(['muster-reader'], '#/assets/01JASSET000000000000000009', b);
    expect(await screen.findByText(/over its size budget/)).toBeTruthy();
    expect(screen.getByText('No field values yet.')).toBeTruthy();
  });

  it('shows not found for an unknown asset', async () => {
    await start(['muster-reader'], '#/assets/01JNOPE000000000000000000');
    expect(await screen.findByText('Not found')).toBeTruthy();
  });
});

describe('inventory search', () => {
  const VS = '#/inventory/virtual-system';
  function searchBackend() {
    const b = newBackend();
    b.schema = {
      version: 4,
      activatedAt: NOW,
      document: {
        name: 'Example inventory',
        assetTypes: [
          { name: 'virtual-system', label: 'Virtual system' },
          { name: 'printer', label: 'Printer' },
        ],
        identifierTypes: [],
        fields: [
          { name: 'hostname', label: 'Hostname', type: 'string', searchable: true, sortable: true },
          {
            name: 'environment',
            label: 'Environment',
            type: 'enum',
            allowedValues: ['production', 'test'],
            searchable: true,
            sortable: true,
            lowCardinality: true,
          },
          { name: 'cpuCount', label: 'CPUs', type: 'integer', searchable: true, sortable: true },
          {
            name: 'owner',
            label: 'Owner',
            type: 'string',
            sensitivity: 'confidential',
            searchable: true,
            sortable: true,
          },
          { name: 'tags', label: 'Tags', type: 'list', items: 'string', searchable: true },
        ],
      },
    };
    const host = (n: number, hostname: string, environment: string) => ({
      assetId: `01JASSET00000000000000000${n}`,
      assetType: 'virtual-system',
      sourceCount: 1,
      attributes: { hostname: { value: hostname }, environment: { value: environment } },
    });
    b.assets = [
      host(1, 'web-01', 'production'),
      host(2, 'db-01', 'production'),
      host(3, 'web-02', 'test'),
      host(4, 'WEB-03', 'production'),
      host(5, 'mail-01', 'test'),
    ];
    return b;
  }
  const listed = (requests: { path: string; query?: string }[]) =>
    requests.filter((r) => r.path === '/v1/assets').map((r) => r.query ?? '');
  const search = () => fireEvent.click(screen.getByRole('button', { name: 'Search' }));

  it('searches with a prefix and a sort, kept in the address, and pages within it', async () => {
    const { requests } = await start(['muster-reader'], VS, searchBackend());
    await screen.findByText('web-01');
    fireEvent.click(screen.getByRole('button', { name: 'Add a filter' }));
    fireEvent.change(screen.getByLabelText('Test'), { target: { value: 'startsWith' } });
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'web' } });
    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'hostname' } });
    fireEvent.change(screen.getByLabelText('Order'), { target: { value: 'desc' } });
    search();
    const text = 'where=hostname%3AstartsWith%3Aweb&sort=hostname&order=desc';
    await waitFor(() => expect(window.location.hash).toBe(`${VS}?${text}`));
    expect(await screen.findByText('web-02')).toBeTruthy();
    expect(screen.getByText('WEB-03')).toBeTruthy();
    expect(screen.queryByText('mail-01')).toBeNull();
    expect(listed(requests).at(-1)).toBe(`?type=virtual-system&${text}`);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('web-01')).toBeTruthy();
    expect(listed(requests).at(-1)).toBe(`?type=virtual-system&cursor=2&${text}`);
    // A different search starts at its first page, with no old cursor.
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'we' } });
    search();
    await waitFor(() => expect(listed(requests).at(-1)).toContain('%3Awe&'));
    expect(listed(requests).at(-1)).not.toContain('cursor');
    // Back returns to the previous search, at its first page, with its controls.
    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe(`${VS}?${text}`));
    await waitFor(() => expect(listed(requests).at(-1)).toBe(`?type=virtual-system&${text}`));
    expect((screen.getByLabelText('Value') as HTMLInputElement).value).toBe('web');
  });

  it('sends nothing while a person types, only when they search', async () => {
    const { requests } = await start(['muster-reader'], VS, searchBackend());
    await screen.findByText('web-01');
    const before = listed(requests).length;
    fireEvent.click(screen.getByRole('button', { name: 'Add a filter' }));
    for (const v of ['w', 'we', 'web'])
      fireEvent.change(screen.getByLabelText('Value'), { target: { value: v } });
    await new Promise((r) => setTimeout(r, 50));
    expect(listed(requests).length).toBe(before);
    search();
    await waitFor(() => expect(listed(requests).length).toBe(before + 1));
  });

  it('offers "starts with" only where the API takes it, and a pick-list its values', async () => {
    await start(['muster-reader'], VS, searchBackend());
    await screen.findByText('web-01');
    fireEvent.click(screen.getByRole('button', { name: 'Add a filter' }));
    const field = screen.getByLabelText('Filter 1: field');
    fireEvent.change(field, { target: { value: 'cpuCount' } });
    expect(
      (screen.getByRole('option', { name: 'starts with' }) as HTMLOptionElement).disabled,
    ).toBe(true);
    fireEvent.change(field, { target: { value: 'environment' } });
    const values = screen.getByLabelText('Value');
    expect(values.tagName).toBe('SELECT');
    expect(
      within(values)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Choose a value', 'production', 'test']);
    fireEvent.change(screen.getByLabelText('Test'), { target: { value: 'startsWith' } });
    expect(screen.getByLabelText('Value').tagName).toBe('INPUT');
  });

  it('lists fields it cannot use, disabled, each with its reason', async () => {
    await start(['muster-reader'], VS, searchBackend());
    await screen.findByText('web-01');
    fireEvent.click(screen.getByRole('button', { name: 'Add a filter' }));
    const field = screen.getByLabelText('Filter 1: field');
    const option = (name: string) =>
      within(field).getByRole('option', { name }) as HTMLOptionElement;
    expect(option('Owner (Confidential: above your clearance.)').disabled).toBe(true);
    expect(option("Tags (Lists and structured values can't be searched.)").disabled).toBe(true);
    expect(option('Hostname').disabled).toBe(false);
    const sort = screen.getByLabelText('Sort by');
    expect(
      (
        within(sort).getByRole('option', {
          name: 'Owner (Confidential: above your clearance.)',
        }) as HTMLOptionElement
      ).disabled,
    ).toBe(true);
  });

  it('offers a field the API clears the person for, and keeps one above it disabled', async () => {
    const b = searchBackend();
    b.schema!.clearance = 'confidential';
    (b.schema!.document as { fields: Record<string, unknown>[] }).fields.push({
      name: 'secret',
      label: 'Secret',
      type: 'string',
      sensitivity: 'restricted',
      searchable: true,
      sortable: true,
    });
    await start(['muster-steward'], VS, b);
    await screen.findByText('web-01');
    fireEvent.click(screen.getByRole('button', { name: 'Add a filter' }));
    const field = screen.getByLabelText('Filter 1: field');
    const option = (name: string) =>
      within(field).getByRole('option', { name }) as HTMLOptionElement;
    expect(option('Owner').disabled).toBe(false);
    expect(option('Secret (Restricted: above your clearance.)').disabled).toBe(true);
    const sort = screen.getByLabelText('Sort by');
    expect(
      (within(sort).getByRole('option', { name: 'Owner' }) as HTMLOptionElement).disabled,
    ).toBe(false);
  });

  it('sorts from a column header, A to Z, Z to A, then off, with no order sent without a sort', async () => {
    const { requests } = await start(['muster-reader'], VS, searchBackend());
    await screen.findByText('web-01');
    const header = () => screen.getByRole('button', { name: /^Hostname/ });
    fireEvent.click(header());
    await waitFor(() => expect(listed(requests).at(-1)).toBe('?type=virtual-system&sort=hostname'));
    expect(await screen.findByText('db-01')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: /Hostname/ }).getAttribute('aria-sort')).toBe(
      'ascending',
    );
    fireEvent.click(header());
    await waitFor(() =>
      expect(listed(requests).at(-1)).toBe('?type=virtual-system&sort=hostname&order=desc'),
    );
    await screen.findByText('web-02');
    fireEvent.click(header());
    await waitFor(() => expect(listed(requests).at(-1)).toBe('?type=virtual-system'));
    expect(window.location.hash).toBe(VS);
    // A confidential column is not sortable.
    expect(screen.queryByRole('button', { name: /^Owner/ })).toBeNull();
  });

  it('clears back to the plain list, with no filter, sort or order', async () => {
    const { requests } = await start(
      ['muster-reader'],
      `${VS}?where=hostname%3AstartsWith%3Aweb&sort=hostname&order=desc`,
      searchBackend(),
    );
    await screen.findByText('web-02');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(window.location.hash).toBe(VS));
    await waitFor(() => expect(listed(requests).at(-1)).toBe('?type=virtual-system'));
  });

  it('passes a value with +, spaces, commas and % to the API exactly once encoded', async () => {
    const b = searchBackend();
    b.assets[0] = {
      ...b.assets[0]!,
      attributes: { hostname: { value: 'a+b c,d%e%2B' } },
    };
    const value = 'a+b c,d%e%2B';
    const text = new URLSearchParams({ where: `hostname:equals:${value}` }).toString();
    const { requests } = await start(['muster-reader'], `${VS}?${text}`, b);
    expect(await screen.findByText(value)).toBeTruthy();
    expect(listed(requests).at(-1)).toBe(
      `?type=virtual-system&where=hostname%3Aequals%3Aa%2Bb+c%2Cd%25e%252B`,
    );
    expect((screen.getByLabelText('Value') as HTMLInputElement).value).toBe(value);
  });

  it('runs no shared search it cannot run, shows why, and keeps every filter for fixing', async () => {
    const five = Array.from({ length: 5 }, (_, i) => `where=hostname%3Aequals%3Ah${i}`).join('&');
    const { requests } = await start(['muster-reader'], `${VS}?${five}`, searchBackend());
    expect(await screen.findByText(/This search has 5 filters/)).toBeTruthy();
    expect(screen.getByText('This search was not run')).toBeTruthy();
    expect(screen.getAllByLabelText(/^Filter \d: field$/)).toHaveLength(5);
    expect(listed(requests)).toEqual([]);
    // Remove one and search: it runs.
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter 5' }));
    search();
    await waitFor(() => expect(listed(requests)).toHaveLength(1));
    cleanup();

    const hostile = [
      'where=nope%3Aequals%3Aa',
      'where=owner%3Aequals%3Ab',
      'where=hostname%3Aequals%3A%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E',
      'where=hostname%3Acontains%3Ax',
    ].join('&');
    const second = await start(['muster-reader'], `${VS}?${hostile}`, searchBackend());
    expect(await screen.findByText('“nope” is not a field of Virtual system.')).toBeTruthy();
    expect(screen.getByText('Confidential: above your clearance.')).toBeTruthy();
    expect(screen.getByText(/“hostname:contains:x” is not a filter Muster can read/)).toBeTruthy();
    // A value is text, never markup.
    expect(screen.getByDisplayValue('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
    expect(listed(second.requests)).toEqual([]);
  });

  it('refuses a search too long to send, from a link or from sign-in', async () => {
    const { requests } = await start(['muster-reader'], `${VS}?too-long`, searchBackend());
    expect(await screen.findByText(/This search is too long to send/)).toBeTruthy();
    expect(listed(requests)).toEqual([]);
  });

  it('offers Keep searching on a partial page, and asks for nothing until it is clicked', async () => {
    const b = searchBackend();
    const pages = [
      { assets: [], columns: ['hostname'], partial: true, nextCursor: 'c1' },
      { assets: [b.assets[0]], columns: ['hostname'], partial: true, nextCursor: 'c2' },
      { assets: [b.assets[2]], columns: ['hostname'], nextCursor: 'c3' },
      { assets: [], columns: ['hostname'] },
    ];
    let n = 0;
    b.override['GET /v1/assets'] = () => jsonResponse(200, pages[Math.min(n++, pages.length - 1)]);
    const { requests } = await start(
      ['muster-reader'],
      `${VS}?where=environment%3Aequals%3Atest`,
      b,
    );
    expect(await screen.findByText('No matches among the assets checked so far')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/More may match/);
    await new Promise((r) => setTimeout(r, 50));
    expect(listed(requests)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Keep searching' }));
    expect(await screen.findByText('web-01')).toBeTruthy();
    expect(listed(requests).at(-1)).toContain('cursor=c1');
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keep searching' }));
    expect(await screen.findByText('web-02')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('No further matches')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(listed(requests)).toHaveLength(4);
  });

  it('says when nothing matches, and offers to clear the search', async () => {
    await start(['muster-reader'], `${VS}?where=hostname%3Aequals%3Anothing`, searchBackend());
    expect(await screen.findByText('No assets match this search')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    await waitFor(() => expect(window.location.hash).toBe(VS));
  });

  it("shows the API's refusals of a search, and retries one that was too slow", async () => {
    const b = searchBackend();
    const answers = [
      jsonResponse(400, {
        error: 'invalid search',
        problems: [{ path: 'where[0]', message: 'expected a integer' }],
        requestId: 'req-400',
      }),
      jsonResponse(403, { error: "you may not search on 'owner'", problems: [] }),
      jsonResponse(503, {
        error: 'the inventory is answering too slowly; try again',
        requestId: 'req-503',
      }),
    ];
    let n = 0;
    b.override['GET /v1/assets'] = () =>
      answers[n++] ?? jsonResponse(200, { assets: [b.assets[0]], columns: ['hostname'] });
    const link = `${VS}?where=hostname%3Aequals%3Aweb-01`;
    await start(['muster-reader'], link, b);
    expect(await screen.findByText('expected a integer')).toBeTruthy();
    expect(screen.getByText('Muster could not run this search')).toBeTruthy();
    search();
    expect(await screen.findByText("you may not search on 'owner'")).toBeTruthy();
    search();
    expect(await screen.findByText('The inventory is answering slowly')).toBeTruthy();
    expect(screen.getByText('req-503')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('web-01')).toBeTruthy();
  });

  it('sends one request at a time: the latest, once the one in flight settles', async () => {
    const b = searchBackend();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    b.override['GET /v1/assets'] = async () => {
      calls++;
      if (calls === 2) await held;
      return jsonResponse(200, { assets: [b.assets[calls === 2 ? 1 : 4]], columns: ['hostname'] });
    };
    const { requests } = await start(['muster-reader'], VS, b, { strict: true });
    await screen.findByText('mail-01');
    window.location.hash = `${VS}?sort=hostname`;
    await waitFor(() => expect(calls).toBe(2));
    // Two more searches while the second request is held: neither is sent yet.
    window.location.hash = `${VS}?where=hostname%3Aequals%3Aa`;
    await new Promise((r) => setTimeout(r, 20));
    fireEvent.click(screen.getByRole('link', { name: 'Printer' }));
    await waitFor(() => expect(window.location.hash).toBe('#/inventory/printer'));
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(2);
    release();
    // Only the latest, the printer list, follows.
    await waitFor(() => expect(calls).toBe(3));
    await new Promise((r) => setTimeout(r, 20));
    expect(listed(requests)).toEqual([
      '?type=virtual-system',
      '?type=virtual-system&sort=hostname',
      '?type=printer',
    ]);
    // The held answer, for a search no longer on screen, never shows.
    expect(screen.queryByText('db-01')).toBeNull();
  });

  it('keeps a filter it cannot read until it is removed, even when another is edited', async () => {
    const { requests } = await start(
      ['muster-reader'],
      `${VS}?where=hostname%3Aequals%3Aa&where=hostname%3Acontains%3Az`,
      searchBackend(),
    );
    expect(await screen.findByText('This search was not run')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'web-01' } });
    search();
    expect(
      await screen.findByText(/hostname:contains:z.*is not a filter Muster can read/),
    ).toBeTruthy();
    expect(listed(requests)).toEqual([]);
    expect(window.location.hash).toBe(
      `${VS}?where=hostname%3Aequals%3Aa&where=hostname%3Acontains%3Az`,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter 2' }));
    search();
    await waitFor(() =>
      expect(listed(requests)).toEqual(['?type=virtual-system&where=hostname%3Aequals%3Aweb-01']),
    );
  });

  it('clears to the plain list at its first page, from any address', async () => {
    for (const link of [`${VS}?too-long`, `${VS}?where=zzz`, `${VS}?order=desc`]) {
      const { requests } = await start(['muster-reader'], link, searchBackend());
      expect(await screen.findByText('This search was not run')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
      await waitFor(() => expect(window.location.hash).toBe(VS));
      await waitFor(() => expect(listed(requests)).toEqual(['?type=virtual-system']));
      cleanup();
    }
    // On a later page of the plain list, Clear goes back to the first.
    const { requests } = await start(['muster-reader'], VS, searchBackend());
    await screen.findByText('web-01');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('web-02');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await screen.findByText('web-01');
    expect(listed(requests)).toEqual([
      '?type=virtual-system',
      '?type=virtual-system&cursor=2',
      '?type=virtual-system',
    ]);
  });

  it('runs an address it could not, once Search writes it properly', async () => {
    const { requests } = await start(
      ['muster-reader'],
      `${VS}?sort=hostname&order=sideways`,
      searchBackend(),
    );
    expect(await screen.findByText('“sideways” is not an order; choose A→Z or Z→A.')).toBeTruthy();
    expect(listed(requests)).toEqual([]);
    search();
    await waitFor(() => expect(window.location.hash).toBe(`${VS}?sort=hostname`));
    await waitFor(() => expect(listed(requests)).toEqual(['?type=virtual-system&sort=hostname']));
  });

  it("shows a bookmarked search's settings and problems after the schema stops offering them", async () => {
    const b = searchBackend();
    const doc = b.schema!.document as { fields: Record<string, unknown>[] };
    for (const f of doc.fields) {
      f.searchable = false;
      f.sortable = false;
    }
    const { requests } = await start(
      ['muster-reader'],
      `${VS}?where=hostname%3Aequals%3Aa&sort=cpuCount`,
      b,
    );
    expect(await screen.findByText('Hostname is not searchable.')).toBeTruthy();
    expect(screen.getByText('CPUs is not sortable.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeTruthy();
    expect(listed(requests)).toEqual([]);
  });

  it('never sends a search whose screen went away before its turn', async () => {
    const b = searchBackend();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    b.override['GET /v1/assets'] = async () => {
      calls++;
      if (calls === 2) await held;
      return jsonResponse(200, { assets: [b.assets[0]], columns: ['hostname'] });
    };
    const { requests } = await start(['muster-reader'], VS, b, { strict: true });
    await screen.findByText('web-01');
    window.location.hash = `${VS}?sort=hostname`;
    await waitFor(() => expect(calls).toBe(2));
    // A valid search, then away to a screen that sends no list request.
    window.location.hash = `${VS}?where=hostname%3Aequals%3Aa`;
    await new Promise((r) => setTimeout(r, 20));
    window.location.hash = '#/schema';
    await waitFor(() => expect(screen.queryByRole('search')).toBeNull());
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(listed(requests)).toEqual([
      '?type=virtual-system',
      '?type=virtual-system&sort=hostname',
    ]);
  });

  it('keeps keyboard focus on the control that applied a search', async () => {
    await start(['muster-reader'], VS, searchBackend());
    await screen.findByText('web-01');
    fireEvent.click(screen.getByRole('button', { name: 'Add a filter' }));
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'web-01' } });
    search();
    await waitFor(() => expect(window.location.hash).toContain('where='));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Search' })),
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Hostname/ }));
    await waitFor(() => expect(window.location.hash).toContain('sort=hostname'));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Hostname/ })),
    );
  });

  it('refuses an asset type the schema does not have, without repeating its name', async () => {
    const odd = encodeURIComponent('server, and your account is locked. Call IT at 555-0100');
    const { requests } = await start(
      ['muster-reader'],
      `#/inventory/${odd}?where=x%3Aequals%3Ay`,
      searchBackend(),
    );
    expect(await screen.findByText('Muster has no asset type by that name')).toBeTruthy();
    expect(screen.queryByText(/Call IT/)).toBeNull();
    expect(screen.queryByRole('search')).toBeNull();
    expect(listed(requests)).toEqual([]);
  });

  it('keeps Search and Clear for a bookmarked search, even after its last setting is removed', async () => {
    const b = searchBackend();
    const doc = b.schema!.document as { fields: Record<string, unknown>[] };
    for (const f of doc.fields) {
      f.searchable = false;
      f.sortable = false;
    }
    const { requests } = await start(
      ['muster-reader'],
      `${VS}?where=hostname%3Aequals%3Aa&sort=cpuCount`,
      b,
    );
    await screen.findByText('Hostname is not searchable.');
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter 1' }));
    // The sort's problem is part of its label.
    fireEvent.change(screen.getByLabelText(/^Sort by/), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Clear' })).toBeTruthy();
    search();
    await waitFor(() => expect(window.location.hash).toBe(VS));
    await waitFor(() => expect(listed(requests)).toEqual(['?type=virtual-system']));
  });

  it('puts focus on the results when a sort brings back no header to return to', async () => {
    const b = searchBackend();
    const table = () => jsonResponse(200, { assets: [b.assets[0]], columns: ['hostname'] });
    const answers = [
      table(),
      jsonResponse(200, { assets: [], columns: ['hostname'] }),
      table(),
      jsonResponse(503, { error: 'the inventory is answering too slowly; try again' }),
    ];
    let n = 0;
    b.override['GET /v1/assets'] = () => answers[n++]!;
    const results = () => screen.getByRole('region', { name: 'Results' });
    await start(['muster-reader'], `${VS}?where=hostname%3AstartsWith%3Aw`, b);
    // A sort that finds nothing.
    fireEvent.click(await screen.findByRole('button', { name: /^Hostname/ }));
    expect(await screen.findByText('No assets match this search')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(results()));
    // A sort that fails.
    window.location.hash = `${VS}?where=hostname%3AstartsWith%3Awe`;
    fireEvent.click(await screen.findByRole('button', { name: /^Hostname/ }));
    expect(await screen.findByText('The inventory is answering slowly')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(results()));
  });

  it('never takes back focus the person moved while a sort was loading', async () => {
    const b = searchBackend();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    b.override['GET /v1/assets'] = async () => {
      calls++;
      if (calls === 2) await held;
      return jsonResponse(200, { assets: [b.assets[0]], columns: ['hostname'] });
    };
    await start(['muster-reader'], VS, b);
    fireEvent.click(await screen.findByRole('button', { name: /^Hostname/ }));
    await waitFor(() => expect(calls).toBe(2));
    const searchButton = screen.getByRole('button', { name: 'Search' });
    searchButton.focus();
    release();
    await screen.findByRole('button', { name: /^Hostname/ });
    await new Promise((r) => setTimeout(r, 20));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Search' }));
  });

  it("never hands a sort's focus to another type's screen", async () => {
    const b = searchBackend();
    b.assets.push({
      assetId: '01JASSET000000000000000009',
      assetType: 'printer',
      attributes: { hostname: { value: 'prn-01' } },
    });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    b.override['GET /v1/assets'] = async () => {
      calls++;
      if (calls === 2) await held;
      return jsonResponse(200, { assets: [b.assets[calls === 2 ? 0 : 5]], columns: ['hostname'] });
    };
    await start(['muster-reader'], VS, b);
    fireEvent.click(await screen.findByRole('button', { name: /^Hostname/ }));
    await waitFor(() => expect(calls).toBe(2));
    window.location.hash = '#/inventory/printer';
    release();
    expect(await screen.findByText('prn-01')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(document.activeElement?.textContent ?? '').not.toMatch(/^Hostname/);
  });

  it('shortens a long unknown field or sort name from an address', async () => {
    const long = 'x'.repeat(500);
    await start(
      ['muster-reader'],
      `${VS}?where=${long}%3Aequals%3Ay&sort=${long}`,
      searchBackend(),
    );
    expect(await screen.findByText('This search was not run')).toBeTruthy();
    for (const option of screen.getAllByRole('option'))
      expect((option.textContent ?? '').length).toBeLessThan(120);
  });

  it('opens the other type with no search, and says the export holds every asset', async () => {
    await start(['muster-reader'], `${VS}?where=hostname%3AstartsWith%3Aweb`, searchBackend());
    await screen.findByText('web-01');
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(
      screen.getByText(
        'This exports every Virtual system asset, not only the matches of the search on screen.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Printer' }).getAttribute('href')).toBe(
      '#/inventory/printer',
    );
  });
});

describe('CSV export', () => {
  function exportBackend() {
    const b = newBackend();
    b.schema = {
      version: 4,
      activatedAt: NOW,
      document: {
        name: 'Example inventory',
        assetTypes: [
          { name: 'virtual-system', label: 'Virtual system' },
          { name: 'printer', label: 'Printer' },
        ],
        identifierTypes: [],
        fields: [
          { name: 'hostname', label: 'Hostname', type: 'string', includeInDefaultExport: true },
          { name: 'site', label: 'Site', type: 'string' },
          {
            name: 'owner',
            label: 'Owner',
            type: 'email',
            sensitivity: 'confidential',
            includeInDefaultExport: true,
          },
          { name: 'cpus', label: 'CPUs', type: 'integer', includeInDefaultExport: true },
          { name: 'internalRef', label: 'Internal ref', type: 'string', exportable: false },
          { name: 'toner', label: 'Toner', type: 'string', appliesTo: ['printer'] },
        ],
      },
    };
    return b;
  }
  let saved: { href: string; download: string }[];
  beforeEach(() => {
    saved = [];
    URL.createObjectURL = vi.fn(() => 'blob:muster/1');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push({ href: this.href, download: this.download });
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('lets a person export the fields their clearance covers, and says why not the rest', async () => {
    const b = exportBackend();
    b.schema!.clearance = 'confidential';
    (b.schema!.document as { fields: Record<string, unknown>[] }).fields.push({
      name: 'secret',
      label: 'Secret',
      type: 'string',
      sensitivity: 'restricted',
      includeInDefaultExport: true,
    });
    const t = await start(['muster-steward'], '#/inventory/virtual-system', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Export CSV' }));
    const panel = screen.getByRole('region', { name: 'Export Virtual system as CSV' });
    const box = (name: string) => within(panel).getByRole('checkbox', { name: new RegExp(name) });
    expect((box('Owner') as HTMLInputElement).disabled).toBe(false);
    expect((box('Owner') as HTMLInputElement).checked).toBe(true);
    expect((box('Secret') as HTMLInputElement).disabled).toBe(true);
    expect(within(panel).getByText('Restricted: above your clearance. Not exported.')).toBeTruthy();
    expect(within(panel).queryByText(/Confidential: above/)).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: 'Download CSV' }));
    await within(panel).findByText(/\.csv$/);
    const call = t.requests.find((r) => r.path === '/v1/assets.csv')!;
    expect(new URLSearchParams(call.query).get('columns')).toBe('hostname,owner,cpus');
  });

  it("offers the type's exportable fields, defaults ticked, and downloads the chosen columns in order", async () => {
    const t = await start(['muster-reader'], '#/inventory/virtual-system', exportBackend());
    fireEvent.click(await screen.findByRole('button', { name: 'Export CSV' }));
    const panel = screen.getByRole('region', { name: 'Export Virtual system as CSV' });
    const box = (name: string) => within(panel).getByRole('checkbox', { name: new RegExp(name) });
    expect((box('Hostname') as HTMLInputElement).checked).toBe(true);
    expect((box('CPUs') as HTMLInputElement).checked).toBe(true);
    expect((box('Site') as HTMLInputElement).checked).toBe(false);
    // Above a reader's clearance: listed, never choosable, with the reason.
    expect((box('Owner') as HTMLInputElement).disabled).toBe(true);
    expect(
      within(panel).getByText('Confidential: above your clearance. Not exported.'),
    ).toBeTruthy();
    // Not exportable, and another type's field: not offered at all.
    expect(within(panel).queryByText('Internal ref')).toBeNull();
    expect(within(panel).queryByText('Toner')).toBeNull();

    fireEvent.click(box('Site'));
    fireEvent.click(within(panel).getByRole('button', { name: 'Move CPUs up' }));
    fireEvent.click(within(panel).getByRole('radio', { name: /Field names/ }));
    fireEvent.click(within(panel).getByRole('checkbox', { name: /last observed/ }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Download CSV' }));

    expect(
      await within(panel).findByText('muster-virtual-system-2026-10-26T1405Z.csv'),
    ).toBeTruthy();
    const call = t.requests.find((r) => r.path === '/v1/assets.csv')!;
    expect(Object.fromEntries(new URLSearchParams(call.query))).toEqual({
      type: 'virtual-system',
      columns: 'hostname,cpus,site',
      header: 'name',
      system: 'true',
    });
    expect(saved).toEqual([
      { href: 'blob:muster/1', download: 'muster-virtual-system-2026-10-26T1405Z.csv' },
    ]);
  });

  it("shows the API's refusal with its request id, says when exports are busy, and closes", async () => {
    const b = exportBackend();
    b.override['GET /v1/assets.csv'] = () =>
      jsonResponse(413, {
        requestId: 'req-413',
        error: 'virtual-system has more than 25000 assets, the most a direct export reads',
        problems: [],
      });
    await start(['muster-operator'], '#/inventory/virtual-system', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Export CSV' }));
    fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(await screen.findByText(/more than 25000 assets/)).toBeTruthy();
    expect(screen.getByText('req-413')).toBeTruthy();
    expect(saved).toEqual([]);
    const busy = /could not start, most likely because other exports are running/;
    for (const [status, message] of [
      [429, 'Too Many Requests'],
      [503, 'Service Unavailable'],
      [500, 'Internal Server Error'],
    ] as const) {
      b.override['GET /v1/assets.csv'] = () => jsonResponse(status, { message });
      fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
      expect(await screen.findByText(busy)).toBeTruthy();
    }
    // Muster's own 503 (storage slow, the export out of time, the schema unreadable) says why
    // and carries a request id: it is shown as it is, not as a busy signal.
    b.override['GET /v1/assets.csv'] = () =>
      jsonResponse(503, {
        requestId: 'req-503',
        error: 'the export did not finish in time; try again',
      });
    fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(await screen.findByText('req-503')).toBeTruthy();
    expect(screen.getByText(/the export did not finish in time; try again/)).toBeTruthy();
    expect(screen.queryByText(busy)).toBeNull();
    // Muster's own 500 carries a request id: that is a failure to report, not a busy signal.
    b.override['GET /v1/assets.csv'] = () =>
      jsonResponse(500, { requestId: 'req-500', error: 'internal error; quote the request id' });
    fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(await screen.findByText('req-500')).toBeTruthy();
    expect(screen.queryByText(busy)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('region', { name: /as CSV/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeTruthy();
  });
});

describe('review queue', () => {
  it('shows a steward the queue in the navigation, but not a reader or an operator', async () => {
    await start(['muster-steward'], '#/schema');
    const links = () =>
      within(screen.getByRole('navigation', { name: 'Main' }))
        .getAllByRole('link')
        .map((a) => a.textContent);
    expect(links()).toEqual(['Inventory', 'Review queue', 'Schema']);
    cleanup();
    await start(['muster-reader'], '#/review');
    expect(links()).not.toContain('Review queue');
    expect(screen.getByRole('alert').textContent).toMatch('You do not have permission');
    cleanup();
    await start(['muster-operator'], '#/schema');
    expect(links()).not.toContain('Review queue');
  });

  it('lists held-back reports with why each is here, and pages', async () => {
    const { requests } = await start(['muster-steward'], '#/review');
    expect(await screen.findByText('obs-park-1')).toBeTruthy();
    expect(screen.getByText('Matches 2 assets')).toBeTruthy();
    expect(screen.getByText('An identifier is shared by at least 26 assets')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'obs-park-1' }).getAttribute('href')).toBe(
      `#/review/${encodeURIComponent(ITEM)}`,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('The matching asset has the most sources it can')).toBeTruthy();
    expect(requests.filter((r) => r.path === '/v1/review')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(await screen.findByText('obs-park-1')).toBeTruthy();
  });

  it('says when nothing is waiting', async () => {
    const b = newBackend();
    b.reviews = [];
    await start(['muster-auditor'], '#/review', b);
    expect(await screen.findByText('Nothing is waiting for review')).toBeTruthy();
  });

  it('shows an item: why, the report with masked values, and the candidate assets', async () => {
    await start(['muster-steward'], `#/review/${encodeURIComponent(ITEM)}`);
    expect(await screen.findByText('Why it is here: Matches 2 assets')).toBeTruthy();
    expect(screen.getByText(/more than one existing asset/)).toBeTruthy();
    const rules = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(rules).toContain('Rule vm-id found 2 assets');
    expect(rules).toContain(
      'Rule hostname-ip could not be checked: one of its identifiers is shared by more assets than Muster compares at once',
    );
    expect(rules).toContain(
      'Rule serial-exact found 0 assets, and could not check others whose recorded spellings of the identifier were incomplete',
    );
    expect(rules.join(' ')).not.toMatch(/more than 0/);
    expect(screen.getByText('VM-42')).toBeTruthy();
    expect(screen.getByText('matched as vm-42')).toBeTruthy();
    expect(screen.getByText('web-42')).toBeTruthy();
    // The masked field and the masked namespace, each with the reason the API gave.
    const masked = screen.getAllByText('Masked');
    expect(masked).toHaveLength(2);
    expect(masked.map((m) => m.closest('[title]')?.getAttribute('title')).sort()).toEqual([
      'Confidential: above your clearance.',
      "Taken from a field whose value cannot be verified as recorded under that field's current definition.",
    ]);
    expect(
      screen.getByRole('link', { name: '01JASSET000000000000000001' }).getAttribute('href'),
    ).toBe('#/assets/01JASSET000000000000000001');
    expect(screen.getByText('Being assembled…')).toBeTruthy();
    expect(screen.getByText(/arrives in a later version/)).toBeTruthy();
  });

  it('says when the report itself is only in the archive', async () => {
    const b = newBackend();
    const d = b.reviewDetails[ITEM]!;
    delete d.report;
    d.reportUnavailable = true;
    await start(['muster-steward'], `#/review/${encodeURIComponent(ITEM)}`, b);
    expect(await screen.findByText(/no longer in the database/)).toBeTruthy();
    expect(screen.getByText('web-01')).toBeTruthy();
  });

  it('shows not found for an unknown item', async () => {
    await start(['muster-steward'], '#/review/nope');
    expect(await screen.findByText('Not found')).toBeTruthy();
  });
});

describe('sources', () => {
  it('lists sources and shows an operator no add button', async () => {
    await start(['muster-operator'], '#/sources');
    expect(await screen.findByText('Example CMDB')).toBeTruthy();
    expect(screen.getByText('every 6 h')).toBeTruthy();
    expect(screen.queryByText('Add a source')).toBeNull();
  });

  it('shows the empty state', async () => {
    const b = newBackend();
    b.sources = [];
    await start(['muster-administrator'], '#/sources', b);
    expect(await screen.findByText('No sources yet')).toBeTruthy();
  });

  it('shows an API failure with its request id, and retries', async () => {
    const b = newBackend();
    b.override['GET /v1/sources'] = () =>
      jsonResponse(500, { requestId: 'req-42', error: 'internal error' });
    await start(['muster-administrator'], '#/sources', b);
    expect(await screen.findByText('req-42')).toBeTruthy();
    delete b.override['GET /v1/sources'];
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Example CMDB')).toBeTruthy();
  });

  it('shows permission denied when the API refuses', async () => {
    const b = newBackend();
    b.override['GET /v1/sources'] = () =>
      jsonResponse(403, { error: 'your roles do not permit this action' });
    await start(['muster-administrator'], '#/sources', b);
    expect(await screen.findByText('You do not have permission to see this')).toBeTruthy();
  });

  it('adds a source with fields offered from the schema', async () => {
    const t = await start(['muster-administrator'], '#/add-source');
    const id = await screen.findByLabelText(/Source ID/);
    fireEvent.change(id, { target: { value: 'hv-inventory' } });
    fireEvent.change(screen.getByLabelText('Display name'), {
      target: { value: 'Hypervisor inventory' },
    });
    fireEvent.change(screen.getByLabelText(/Default mode/), { target: { value: 'patch' } });
    const types = screen.getByRole('group', { name: 'Allowed asset types' });
    fireEvent.click(within(types).getByLabelText(/Virtual system/));
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }));
    await waitFor(() => expect(window.location.hash).toBe('#/sources/hv-inventory'));
    const put = t.requests.find((r) => r.method === 'PUT')!;
    expect(put.path).toBe('/v1/sources/hv-inventory');
    expect(put.body).toEqual({
      displayName: 'Hypervisor inventory',
      enabled: true,
      defaultPriority: 100,
      defaultObservationMode: 'patch',
      allowedAssetTypes: ['virtual-system'],
      allowedFields: [],
      authoritativeFields: [],
    });
  });

  it('refuses to overwrite an existing source from "Add a source"', async () => {
    const t = await start(['muster-administrator'], '#/add-source');
    fireEvent.change(await screen.findByLabelText(/Source ID/), {
      target: { value: 'example-cmdb' },
    });
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Imposter' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }));
    expect(await screen.findByText(/already exists/)).toBeTruthy();
    expect(t.requests.some((r) => r.method === 'PUT')).toBe(false);
  });

  it('accepts a sub-0.1-hour frequency the API allows', async () => {
    const b = newBackend();
    b.sources[0]!.expectedUpdateFrequencyHours = 0.05;
    const t = await start(['muster-administrator'], '#/sources/example-cmdb', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(t.requests.some((r) => r.method === 'PUT')).toBe(true));
    // A source change re-merges every asset (ADR-0017 section 7): the screen says when.
    expect(await screen.findByText(/within about an hour for the rest/)).toBeTruthy();
  });

  it('will not submit an invalid source id', async () => {
    const t = await start(['muster-administrator'], '#/add-source');
    fireEvent.change(await screen.findByLabelText(/Source ID/), { target: { value: 'Bad ID' } });
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'x' } });
    expect((screen.getByRole('button', { name: 'Add source' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(t.requests.some((r) => r.method === 'PUT')).toBe(false);
  });

  it('shows a source read-only to an auditor', async () => {
    await start(['muster-auditor'], '#/sources/example-cmdb');
    expect(await screen.findByText(/Read-only/)).toBeTruthy();
    expect((screen.getByLabelText('Display name') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
  });

  it('shows the API problems when a save is refused', async () => {
    const b = newBackend();
    b.override['PUT /v1/sources/example-cmdb'] = () =>
      jsonResponse(400, {
        requestId: 'req-9',
        error: 'source references things the active schema does not define',
        problems: [{ path: 'authoritativeFields[0]', message: 'unknown field' }],
      });
    await start(['muster-administrator'], '#/sources/example-cmdb', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('authoritativeFields[0]')).toBeTruthy();
    expect(screen.getByText('req-9')).toBeTruthy();
  });
});

describe('collectors', () => {
  it('registers a collector and shows the secret once, never storing it', async () => {
    const t = await start(['muster-administrator'], '#/collectors');
    fireEvent.change(await screen.findByLabelText(/Collector ID/), {
      target: { value: 'col-hv-dc2' },
    });
    fireEvent.change(screen.getAllByLabelText('Display name')[0]!, {
      target: { value: 'Hypervisor agent' },
    });
    const group = screen.getByRole('group', { name: 'Sources it may submit for' });
    fireEvent.click(within(group).getByLabelText(/Example CMDB/));
    fireEvent.click(screen.getByRole('button', { name: 'Register collector' }));

    expect(await screen.findByText(/this is the only time it will be shown/)).toBeTruthy();
    expect(screen.getAllByText('example-secret-not-real').length).toBeGreaterThan(0);
    expect(screen.getByText(/MUSTER_TOKEN_URL=https:\/\/collectors.example.com/)).toBeTruthy();
    expect(t.requests.find((r) => r.method === 'POST')!.body).toEqual({
      collectorId: 'col-hv-dc2',
      displayName: 'Hypervisor agent',
      sourceIds: ['example-cmdb'],
    });
    // The secret is in memory only.
    const stored = JSON.stringify({ ...sessionStorage }) + JSON.stringify({ ...localStorage });
    expect(stored).not.toContain('example-secret-not-real');

    const done = screen.getByRole('button', { name: /Done/ });
    expect((done as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/I have stored the secret/));
    fireEvent.click(done);
    expect(await screen.findByText('col-hv-dc2')).toBeTruthy();
    expect(screen.queryByText('example-secret-not-real')).toBeNull();
  });

  it('says why Register collector is disabled, and what is wrong with the ID', async () => {
    await start(['muster-administrator'], '#/collectors');
    const id = await screen.findByLabelText(/Collector ID/);
    expect(
      screen.getByText(
        /To continue: enter a valid collector ID; enter a display name; tick at least one source/,
      ),
    ).toBeTruthy();
    fireEvent.change(id, { target: { value: 'Test Collector' } });
    expect(screen.getByText('Use lowercase letters only.')).toBeTruthy();
    fireEvent.change(id, { target: { value: 'test collector' } });
    expect(screen.getByText('Use hyphens instead of spaces.')).toBeTruthy();
    fireEvent.change(id, { target: { value: 'test_collector' } });
    expect(screen.getByText(/only lowercase letters, digits and hyphens/)).toBeTruthy();
    fireEvent.change(id, { target: { value: 'test--x' } });
    expect(screen.getByText(/one at a time/)).toBeTruthy();
    fireEvent.change(id, { target: { value: '1test' } });
    expect(screen.getByText('Start the ID with a letter.')).toBeTruthy();
    fireEvent.change(id, { target: { value: 'test-collector-1' } });
    fireEvent.change(screen.getAllByLabelText('Display name')[0]!, { target: { value: 'Test' } });
    expect(screen.getByText(/To continue: tick at least one source\./)).toBeTruthy();
    const group = screen.getByRole('group', { name: 'Sources it may submit for' });
    fireEvent.click(within(group).getByLabelText(/Example CMDB/));
    expect(screen.queryByText(/To continue/)).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'Register collector' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('enables a disabled collector', async () => {
    const t = await start(['muster-administrator'], '#/collectors');
    fireEvent.click(await screen.findByRole('button', { name: 'Enable' }));
    await waitFor(() =>
      expect(t.requests.find((r) => r.method === 'PUT')?.body).toEqual({ enabled: true }),
    );
    expect(await screen.findByRole('button', { name: 'Disable' })).toBeTruthy();
  });

  it('changes the sources a collector may submit for', async () => {
    const b = newBackend();
    b.sources.push({ ...b.sources[0]!, sourceId: 'scanner', displayName: 'Network scanner' });
    const t = await start(['muster-administrator'], '#/collectors', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Change sources' }));
    const form = screen.getByRole('form', { name: /may submit for/ });
    fireEvent.click(within(form).getByLabelText(/Network scanner/));
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(t.requests.find((r) => r.method === 'PUT')?.body).toEqual({
        sourceIds: ['example-cmdb', 'scanner'],
      }),
    );
  });

  it("switching Change sources between collectors does not carry the first one's choices", async () => {
    const b = newBackend();
    b.sources.push({ ...b.sources[0]!, sourceId: 'scanner', displayName: 'Network scanner' });
    b.collectors.push({ ...b.collectors[0]!, collectorId: 'col-scan', sourceIds: ['scanner'] });
    const t = await start(['muster-administrator'], '#/collectors', b);
    const buttons = await screen.findAllByRole('button', { name: 'Change sources' });
    fireEvent.click(buttons[0]!);
    fireEvent.click(
      within(screen.getByRole('form', { name: /may submit for/ })).getByLabelText(
        /Network scanner/,
      ),
    );
    fireEvent.click(buttons[1]!);
    const form = screen.getByRole('form', { name: /col-scan/ });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      const put = t.requests.find((r) => r.method === 'PUT')!;
      expect(put.path).toBe('/v1/collectors/col-scan');
      expect(put.body).toEqual({ sourceIds: ['scanner'] });
    });
  });

  it('deletes only after the exact collector id is typed', async () => {
    const t = await start(['muster-administrator'], '#/collectors');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete…' }));
    const confirm = screen.getByRole('button', { name: 'Delete collector' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    const input = screen.getByLabelText('Type the collector ID to confirm');
    fireEvent.change(input, { target: { value: 'col-cmd' } });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'col-cmdb' } });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(
        t.requests.some((r) => r.method === 'DELETE' && r.path === '/v1/collectors/col-cmdb'),
      ).toBe(true),
    );
    expect(await screen.findByText('No collectors yet')).toBeTruthy();
  });

  it('gives an operator the list without actions or the registration form', async () => {
    await start(['muster-operator'], '#/collectors');
    expect(await screen.findByText('col-cmdb')).toBeTruthy();
    expect(screen.queryByText('Register a collector')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull();
  });
});

describe('schema', () => {
  it('shows the active version, fields and identifier types', async () => {
    await start(['muster-reader'], '#/schema');
    expect(await screen.findByText('Version 3 · active')).toBeTruthy();
    expect(screen.getByText('Hostname')).toBeTruthy();
    expect(screen.getByText('vm-id')).toBeTruthy();
    expect(screen.getByText('the most recent observation wins')).toBeTruthy();
    expect(screen.queryByText('Activate a new version')).toBeNull();
  });

  it('says when no schema is active', async () => {
    const b = newBackend();
    delete b.schema;
    await start(['muster-administrator'], '#/schema', b);
    expect(await screen.findByText('No schema is active')).toBeTruthy();
    expect(screen.getByText('Activate a new version')).toBeTruthy();
  });

  it('uploads a YAML file, shows what changes, and activates it', async () => {
    const t = await start(['muster-administrator'], '#/schema/activate');
    const yaml = [
      'name: Example inventory',
      'assetTypes:',
      '  - { name: virtual-system, label: Virtual system }',
      '  - { name: container, label: Container }',
      'identifierTypes:',
      '  - { name: vm-id, strength: strong, namespace: { kind: global } }',
      'fields: []',
    ].join('\n');
    const input = await screen.findByLabelText(/Schema file/);
    fireEvent.change(input, { target: { files: [new File([yaml], 'v4.yaml')] } });
    expect(await screen.findByText('Asset type container')).toBeTruthy();
    expect(screen.getByText('Field hostname')).toBeTruthy();
    const activate = await screen.findByRole('button', { name: 'Validate and activate version 4' });
    // It says when records follow: on each asset's next report, and within the hour for the rest.
    expect(
      screen.getByText(/within about an\s+hour for assets that have stopped reporting/),
    ).toBeTruthy();
    fireEvent.click(activate);
    expect(await screen.findByText(/Version 4 is active/)).toBeTruthy();
    const put = t.requests.find((r) => r.method === 'PUT' && r.path === '/v1/schema')!;
    expect((put.body as { assetTypes: unknown[] }).assetTypes).toHaveLength(2);
  });

  it('lists the problems when the API refuses the schema', async () => {
    const b = newBackend();
    b.override['PUT /v1/schema'] = () =>
      jsonResponse(400, {
        error: 'schema is invalid',
        problems: [{ path: 'fields[0].type', message: 'unknown type' }],
      });
    await start(['muster-administrator'], '#/schema/activate', b);
    const input = await screen.findByLabelText(/Schema file/);
    fireEvent.change(input, { target: { files: [new File(['{"name":"x"}'], 's.json')] } });
    fireEvent.click(await screen.findByRole('button', { name: /Validate and activate/ }));
    expect(await screen.findByText('fields[0].type')).toBeTruthy();
    expect(screen.getByText('schema is invalid')).toBeTruthy();
  });

  it('refuses a file that is not a schema object', async () => {
    await start(['muster-administrator'], '#/schema/activate');
    const input = await screen.findByLabelText(/Schema file/);
    fireEvent.change(input, { target: { files: [new File(['- a\n- b\n'], 's.yaml')] } });
    expect(await screen.findByText(/does not contain a schema object/)).toBeTruthy();
    fireEvent.change(input, { target: { files: [new File(['{bad'], 's.json')] } });
    expect(await screen.findByText(/could not be read/)).toBeTruthy();
  });

  it('tells a non-administrator they cannot activate', async () => {
    await start(['muster-auditor'], '#/schema/activate');
    expect(screen.getByText('Only administrators can activate a schema')).toBeTruthy();
  });
});

describe('session expiry', () => {
  it('offers sign-in again when the API keeps refusing the token', async () => {
    const b = newBackend();
    b.override['GET /v1/sources'] = () => jsonResponse(401, { message: 'Unauthorized' });
    await start(['muster-administrator'], '#/sources', b);
    expect(await screen.findByText('Your session has ended.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeTruthy();
  });

  it('signs out through the shell', async () => {
    const t = await start(['muster-administrator'], '#/sources');
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(t.navigations.at(-1)).toContain('/logout?'));
  });
});

describe('theme', () => {
  it('switches and remembers the theme', async () => {
    await start(['muster-reader'], '#/schema');
    fireEvent.change(screen.getByLabelText(/Theme/), { target: { value: 'dark' } });
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem('muster.theme')).toBe('dark');
    fireEvent.change(screen.getByLabelText(/Theme/), { target: { value: 'system' } });
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });
});
