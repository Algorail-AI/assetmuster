import { readFileSync } from 'node:fs';
import { compileSchema, parseConfigText, type InventorySchemaInput } from '@muster/shared';
import { describe, expect, it } from 'vitest';
import {
  encodeIndexValue,
  indexChanges,
  indexedFields,
  indexItems,
  indexPartition,
  indexPartitions,
  indexValue,
  INDEX_SHARDS,
  missingSortKey,
  shardOf,
  valueSortKey,
} from '../src/field-index.js';
import { blockedEnvelope } from '../src/processing/merge.js';
import { MAX_INDEX_CHANGES } from '../src/processing/model.js';

const example = compileSchema(
  parseConfigText(
    readFileSync(new URL('../../config/example-schema.yaml', import.meta.url), 'utf8'),
  ) as InventorySchemaInput,
);

const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const A = '01JASSET000000000000000001';

describe('indexValue', () => {
  it('orders numbers by value in byte order, negatives and fractions included', () => {
    const numbers = [-1e300, -12.5, -2, -1, -0.001, 0, 1e-9, 0.5, 1, 2, 10, 255, 1e21, 1.7e308];
    const keys = numbers.map((n) => indexValue('number', n)!);
    expect([...keys].sort(byBytes)).toEqual(keys);
    expect(keys.every((k) => /^[0-9a-f]{16}$/.test(k))).toBe(true);
    expect(indexValue('number', -0)).toBe(indexValue('number', 0));
    expect(indexValue('integer', 2)).toBe(indexValue('number', 2));
    expect(indexValue('number', Number.NaN)).toBeUndefined();
  });

  it('folds text to lower case, keeps dates, times, booleans and addresses as stored', () => {
    expect(indexValue('string', 'Web-01')).toBe('web-01');
    expect(indexValue('enum', 'PROD')).toBe('prod');
    expect(indexValue('email', 'Ops@Example.com')).toBe('ops@example.com');
    expect(indexValue('date', '2026-10-26')).toBe('2026-10-26');
    expect(indexValue('datetime', '2026-10-26T14:05:00.000000000Z')).toBe(
      '2026-10-26T14:05:00.000000000Z',
    );
    expect(indexValue('boolean', false)).toBe('false');
    expect(indexValue('ipAddress', '10.0.0.1')).toBe('10.0.0.1');
  });

  it('has no entry for an absent or empty value, or a list, object or artifact', () => {
    expect(indexValue('string', undefined)).toBeUndefined();
    expect(indexValue('string', null)).toBeUndefined();
    expect(indexValue('list', ['a'])).toBeUndefined();
    expect(indexValue('object', { a: 1 })).toBeUndefined();
    expect(indexValue('artifact', { sha256: 'x' })).toBeUndefined();
    expect(indexValue('string', 42)).toBeUndefined();
  });

  it('normalizes like ingestion first, so a schema default sorts with reported values', () => {
    // The merge copies a datetime default as written; reported values are stored at fixed width.
    const def = indexValue('datetime', '2026-10-26T00:00:00Z')!;
    const reported = indexValue('datetime', '2026-10-26T00:00:00.500000000Z')!;
    expect(def).toBe('2026-10-26T00:00:00.000000000Z');
    expect(byBytes(def, reported)).toBeLessThan(0);
    expect(indexValue('datetime', '2026-10-26T02:00:00+02:00')).toBe(def);
    expect(indexValue('ipAddress', '2001:DB8::0:1')).toBe(indexValue('ipAddress', '2001:db8::1'));
    expect(indexValue('string', '  Web-01 ', 'trim')).toBe('web-01');
  });

  it('cuts a long value at 256 bytes without splitting a character', () => {
    expect(indexValue('string', 'x'.repeat(300))).toBe('x'.repeat(256));
    // 'é' is two bytes: 128 of them fill 256 bytes exactly, and the 129th does not fit.
    expect(indexValue('string', 'é'.repeat(200))).toBe('é'.repeat(128));
    expect(Buffer.byteLength(indexValue('string', 'a' + '€'.repeat(100))!)).toBe(256);
  });
});

describe('sort keys', () => {
  it('sort a value before its continuations, and missing values last', () => {
    const keys = ['web', 'web 2', 'web#3', 'web%4', 'web-01', 'web01', 'webz'].map((v) =>
      valueSortKey(v, A),
    );
    expect([...keys].sort(byBytes)).toEqual(keys);
    expect(byBytes(valueSortKey('\u{10FFFF}', A), missingSortKey(A))).toBeLessThan(0);
  });

  it("stay within DynamoDB's 1,024-byte sort key for the longest, most escaped value", () => {
    // Every escaped character triples; 4-byte characters do not escape. Either way, well under.
    for (const v of ['#'.repeat(400), '\u0000'.repeat(400), '\u{1F600}'.repeat(100)]) {
      const key = valueSortKey(indexValue('string', v)!, A);
      expect(Buffer.byteLength(key, 'utf8')).toBeLessThanOrEqual(1024);
    }
    expect(Buffer.byteLength(valueSortKey(indexValue('string', '#'.repeat(400))!, A))).toBe(802);
  });

  it('keep a prefix a prefix, and never let a value end early', () => {
    for (const v of ['web 01', 'a#b', '50%', 'tab\there', 'x\u0000y']) {
      const full = encodeIndexValue(v);
      for (let i = 0; i <= v.length; i++)
        expect(full.startsWith(encodeIndexValue(v.slice(0, i)))).toBe(true);
      expect(full).not.toMatch(/[\u0000-$]/);
    }
    expect(encodeIndexValue('a#b%c d')).toBe('a%23b%25c%20d');
  });

  it('spread a low-variety field over eight partitions by asset id', () => {
    const shards = new Set(Array.from({ length: 200 }, (_, i) => shardOf(`01JASSET${i}`)));
    expect(shards.size).toBe(INDEX_SHARDS);
    const env = example.fields.get('environment')!;
    expect(indexPartitions('virtual-system', env)).toEqual(
      Array.from({ length: 8 }, (_, s) => `IDX#virtual-system#environment#${s}`),
    );
    expect(indexPartitions('virtual-system', example.fields.get('deviceName')!)).toEqual([
      'IDX#virtual-system#deviceName',
    ]);
    expect(indexPartition('a#b', 'f')).toBe('IDX#a%23b#f');
  });
});

describe('indexItems', () => {
  const record = (attributes: Record<string, unknown>) => ({
    assetId: A,
    assetType: 'virtual-system',
    attributes: Object.fromEntries(
      Object.entries(attributes).map(([k, value]) => [k, { value, provenance: {} }]),
    ),
  });

  it("covers the type's searchable and sortable scalar fields, and nothing else", () => {
    const names = indexedFields(example, 'virtual-system').map((f) => f.name);
    expect(names).toContain('deviceName');
    expect(names).toContain('cpuCount');
    expect(names).toContain('pointOfContactEmail');
    // Another type's field, and fields neither searchable nor sortable, are not indexed.
    expect(names).not.toContain('physicalLocation');
    expect(names).not.toContain('managementUrl');
  });

  it('writes a value entry per value, and a "no value" entry only for sortable fields', () => {
    const items = indexItems(
      record({ deviceName: 'Web-01', cpuCount: 4, environment: 'prod', hypervisor: 'hv-a' }),
      example,
    );
    const at = (field: string) =>
      items.filter((i) => i.pk.startsWith(`IDX#virtual-system#${field}`));
    expect(at('deviceName')).toEqual([
      { pk: 'IDX#virtual-system#deviceName', sk: `=web-01#ASSET#${A}`, assetId: A },
    ]);
    expect(at('cpuCount')[0]!.sk).toBe(valueSortKey(indexValue('integer', 4)!, A));
    expect(at('environment')).toEqual([
      { pk: `IDX#virtual-system#environment#${shardOf(A)}`, sk: `=prod#ASSET#${A}`, assetId: A },
    ]);
    // Sortable without a value: last in a sorted list. Searchable only: no entry.
    expect(at('lastPatched')).toEqual([
      { pk: 'IDX#virtual-system#lastPatched', sk: missingSortKey(A), assetId: A },
    ]);
    expect(at('pointOfContactEmail')).toEqual([]);
    const sortable = indexedFields(example, 'virtual-system').filter((f) => f.sortable).length;
    expect(items.filter((i) => i.sk === missingSortKey(A))).toHaveLength(sortable - 2);
  });

  it('gives a blocked envelope only "no value" entries', () => {
    const full = { ...record({ deviceName: 'web-01' }), schemaRevision: '1', registryVersion: 'R' };
    const items = indexItems(blockedEnvelope(full, 999_999), example);
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.sk === missingSortKey(A))).toBe(true);
  });
});

describe('indexChanges', () => {
  it('deletes what went and puts what came, leaving the rest alone', () => {
    const i = (sk: string) => ({ pk: 'IDX#t#f', sk, assetId: A });
    expect(indexChanges([i('=a'), i('=b')], [i('=b'), i('=c')])).toEqual({
      put: [i('=c')],
      delete: [{ pk: 'IDX#t#f', sk: '=a' }],
    });
    expect(indexChanges([i('=a')], [i('=a')])).toEqual({ put: [], delete: [] });
  });

  it('stays inside one transaction even when every one of 40 indexed fields changes', () => {
    const doc = {
      schemaVersion: '1.0',
      assetTypes: [{ name: 't', label: 'T' }],
      identifierTypes: [
        { name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } },
      ],
      fields: Array.from({ length: 40 }, (_, n) => ({
        name: `f${n}`,
        label: `F${n}`,
        type: 'string',
        searchable: true,
        sortable: n % 2 === 0,
        lowCardinality: n % 3 === 0,
      })),
    };
    const wide = compileSchema(doc);
    const rec = (v: string) => ({
      assetId: A,
      assetType: 't',
      attributes: Object.fromEntries(doc.fields.map((f) => [f.name, { value: `${v}${f.name}` }])),
    });
    const change = indexChanges(indexItems(rec('a'), wide), indexItems(rec('b'), wide));
    expect(change.put.length + change.delete.length).toBe(MAX_INDEX_CHANGES);
  });
});
