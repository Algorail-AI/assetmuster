import { describe, expect, it } from 'vitest';
import { href, parseRoute } from '../src/router.js';
import { summarize } from '../src/schemaDoc.js';
import {
  checkSearch,
  MAX_SEARCH_CHARS,
  oneAtATime,
  passes,
  readSearch,
  Superseded,
  TOO_LONG,
  TOO_LONG_MESSAGE,
  unusable,
  writeSearch,
  type Search,
} from '../src/search.js';

const fields = summarize({
  fields: [
    { name: 'hostname', label: 'Hostname', type: 'string', searchable: true, sortable: true },
    {
      name: 'environment',
      label: 'Environment',
      type: 'enum',
      allowedValues: ['production', 'test'],
      searchable: true,
      lowCardinality: true,
    },
    { name: 'cpuCount', label: 'CPUs', type: 'integer', searchable: true, sortable: true },
    { name: 'ratio', label: 'Ratio', type: 'number', searchable: true },
    { name: 'managed', label: 'Managed', type: 'boolean', searchable: true },
    {
      name: 'owner',
      label: 'Owner',
      type: 'string',
      sensitivity: 'confidential',
      searchable: true,
      sortable: true,
    },
    { name: 'tags', label: 'Tags', type: 'list', items: 'string', searchable: true },
    { name: 'site', label: 'Site', type: 'string' },
    { name: 'tray', label: 'Tray', type: 'string', searchable: true, appliesTo: ['printer'] },
  ],
}).fields;

const check = (s: Search) => checkSearch(s, fields, 'server', 'Server');
const one = (field: string, op: 'equals' | 'startsWith', value: string) =>
  check({ filters: [{ field, op, value }] }).filters[0];

describe('the search in the page address', () => {
  it('round-trips filters and a sort, with any character in a value', () => {
    const s: Search = {
      filters: [
        { field: 'hostname', op: 'startsWith', value: 'web 01+*,a%2B:b%' },
        { field: 'owner', op: 'equals', value: 'Zoë Ångström & co' },
      ],
      sort: 'hostname',
      order: 'desc',
    };
    const text = writeSearch(s);
    expect(readSearch(text)).toEqual({ search: s, problems: [] });
    // Encoded once, as the browser's standard encoder does it: a literal + is %2B, a space +.
    expect(text).toContain('where=hostname%3AstartsWith%3Aweb+01%2B*%2Ca%252B%3Ab%25');
  });

  it('sends an order only with a sort, and only when it is not the default', () => {
    expect(writeSearch({ filters: [], sort: 'hostname', order: 'asc' })).toBe('sort=hostname');
    expect(writeSearch({ filters: [], order: 'desc' })).toBe('');
    expect(readSearch('sort=a&order=asc')).toEqual({
      search: { filters: [], sort: 'a' },
      problems: [],
    });
  });

  it('reads a sort or order it cannot use as a problem, never as a different search', () => {
    for (const [text, problem] of [
      ['order=desc', 'The address gives an order but no sort.'],
      ['sort=a&order=sideways', '“sideways” is not an order; choose A→Z or Z→A.'],
      ['sort=', 'The address asks for a sort but names no field.'],
      ['sort=a&sort=b', 'The address names more than one sort; choose one.'],
      ['sort=a&order=asc&order=desc', 'The address gives more than one order; choose one.'],
    ] as const)
      expect(readSearch(text).problems).toEqual([problem]);
  });

  it('keeps a filter it cannot read, in its place, and will not run until it is removed', () => {
    const r = readSearch('where=hostname%3Acontains%3Aweb&where=hostname%3Aequals%3Aa');
    expect(r.search.filters).toEqual([
      { unreadable: 'hostname:contains:web' },
      { field: 'hostname', op: 'equals', value: 'a' },
    ]);
    expect(r.problems).toEqual([]);
    const c = check(r.search);
    expect(c.filters).toEqual([
      '“hostname:contains:web” is not a filter Muster can read. Remove it, then add the one you meant.',
      undefined,
    ]);
    expect(passes(c)).toBe(false);
    // Written back as it was, so it is never lost on the way.
    expect(writeSearch(r.search)).toBe(
      'where=hostname%3Acontains%3Aweb&where=hostname%3Aequals%3Aa',
    );
  });

  it('refuses a search too long to send, or one sign-in kept as too long', () => {
    expect(readSearch(TOO_LONG).problems).toEqual([TOO_LONG_MESSAGE]);
    expect(readSearch(`where=${'a'.repeat(MAX_SEARCH_CHARS)}`).problems).toEqual([
      TOO_LONG_MESSAGE,
    ]);
    const long = {
      filters: [{ field: 'hostname', op: 'equals' as const, value: 'é'.repeat(1100) }],
    };
    expect(check(long).general).toEqual([TOO_LONG_MESSAGE]);
  });

  it('keeps the search in the inventory route, still encoded', () => {
    const search = 'where=hostname%3AstartsWith%3Aweb&sort=hostname';
    const route = { screen: 'inventory' as const, assetType: 'virtual-system', search };
    expect(href(route)).toBe(`#/inventory/virtual-system?${search}`);
    expect(parseRoute(href(route))).toEqual(route);
    expect(parseRoute('#/inventory/server')).toEqual({ screen: 'inventory', assetType: 'server' });
    expect(parseRoute('#/inventory/server?')).toEqual({ screen: 'inventory', assetType: 'server' });
    expect(parseRoute('#/inventory?where=a').screen).toBe('unknown');
  });
});

describe('checking a search against the schema', () => {
  it('passes a search the API accepts, including a prefix on a pick-list', () => {
    const ok = check({
      filters: [
        { field: 'hostname', op: 'startsWith', value: 'web' },
        { field: 'environment', op: 'startsWith', value: 'prod' },
        { field: 'cpuCount', op: 'equals', value: '-4' },
        { field: 'ratio', op: 'equals', value: '1.5e3' },
      ],
      sort: 'cpuCount',
    });
    expect(passes(ok)).toBe(true);
  });

  it('says what is wrong with each filter', () => {
    expect(one('nope', 'equals', 'a')).toBe('“nope” is not a field of Server.');
    expect(one('tray', 'equals', 'a')).toBe('“tray” is not a field of Server.');
    expect(one('owner', 'equals', 'a')).toBe('Confidential: no role may search or sort on it yet.');
    expect(one('tags', 'equals', 'a')).toBe("Lists and structured values can't be searched.");
    expect(one('site', 'equals', 'a')).toBe('Site is not searchable.');
    expect(one('cpuCount', 'startsWith', '1')).toBe('CPUs is a integer; use “is”.');
    expect(one('managed', 'startsWith', 't')).toBe('Managed is a boolean; use “is”.');
    expect(one('hostname', 'equals', '')).toBe('Enter a value.');
    expect(one('hostname', 'startsWith', '')).toBe('Enter a value.');
    expect(one('ratio', 'equals', '1,5')).toBe('Enter a number.');
    expect(one('cpuCount', 'equals', '1.5')).toBe('Enter a whole number.');
    expect(one('cpuCount', 'equals', '2e3')).toBeUndefined();
    expect(one('managed', 'equals', 'yes')).toBe('Enter true or false.');
    expect(one('managed', 'equals', 'true')).toBeUndefined();
    // 256 bytes once lower-cased: é is two.
    expect(one('hostname', 'startsWith', 'É'.repeat(128))).toBeUndefined();
    expect(one('hostname', 'startsWith', 'É'.repeat(129))).toBe(
      '“Starts with” text may be at most 256 bytes.',
    );
    expect(one('hostname', 'equals', 'a'.repeat(1010))).toBe(
      'A filter may be at most 1,024 characters.',
    );
  });

  it('refuses more than four filters, and a sort it cannot do', () => {
    const five = Array.from({ length: 5 }, () => ({
      field: 'hostname',
      op: 'equals' as const,
      value: 'a',
    }));
    expect(check({ filters: five }).general).toEqual([
      'This search has 5 filters; a search may have at most 4. Remove some, then search.',
    ]);
    expect(check({ filters: [], sort: 'owner' }).sort).toBe(
      'Confidential: no role may search or sort on it yet.',
    );
    expect(check({ filters: [], sort: 'environment' }).sort).toBe('Environment is not sortable.');
    expect(check({ filters: [], sort: 'nope' }).sort).toBe('“nope” is not a field of Server.');
  });

  it('gives each kind of unusable field its own reason', () => {
    const byName = new Map(fields.map((f) => [f.name, f]));
    expect(unusable(byName.get('owner')!, 'sort')).toMatch(/^Confidential/);
    expect(unusable(byName.get('tags')!, 'sort')).toBe(
      "Lists and structured values can't be sorted.",
    );
    expect(unusable(byName.get('hostname')!, 'search')).toBeUndefined();
  });
});

describe('one list request at a time', () => {
  it('holds a request while another runs, and never sends one a newer request replaced', async () => {
    const owner = {};
    const sent: string[] = [];
    let finish!: () => void;
    const first = oneAtATime(owner, () => {
      sent.push('a');
      return new Promise<string>((r) => (finish = () => r('a')));
    });
    // The first is under way before the others are asked for.
    await Promise.resolve();
    expect(sent).toEqual(['a']);
    const second = oneAtATime(owner, async () => {
      sent.push('b');
      return 'b';
    });
    const third = oneAtATime(owner, async () => {
      sent.push('c');
      return 'c';
    });
    await Promise.resolve();
    expect(sent).toEqual(['a']);
    finish();
    expect(await first).toBe('a');
    await expect(second).rejects.toBeInstanceOf(Superseded);
    expect(await third).toBe('c');
    expect(sent).toEqual(['a', 'c']);
    // Asked for together, before any is sent: only the newest is.
    const together = ['x', 'y', 'z'].map((v) =>
      oneAtATime(owner, async () => {
        sent.push(v);
        return v;
      }),
    );
    expect(await Promise.allSettled(together)).toMatchObject([
      { status: 'rejected' },
      { status: 'rejected' },
      { status: 'fulfilled', value: 'z' },
    ]);
    expect(sent).toEqual(['a', 'c', 'z']);
    // A request whose screen went away before its turn is never sent.
    let hold!: () => void;
    const running = oneAtATime(owner, () => new Promise<string>((r) => (hold = () => r('held'))));
    await Promise.resolve();
    const gone = new AbortController();
    const abandoned = oneAtATime(
      owner,
      async () => {
        sent.push('abandoned');
        return 'abandoned';
      },
      gone.signal,
    );
    gone.abort();
    hold();
    expect(await running).toBe('held');
    await expect(abandoned).rejects.toBeInstanceOf(Superseded);
    expect(sent).not.toContain('abandoned');
    // A failure does not block the next request.
    await expect(oneAtATime(owner, () => Promise.reject(new Error('down')))).rejects.toThrow(
      'down',
    );
    expect(await oneAtATime(owner, async () => 'd')).toBe('d');
  });
});
