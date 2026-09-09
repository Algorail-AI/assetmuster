import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compileSchema, validateSchema, SchemaError } from '../src/schema/compile.js';
import { inventorySchemaJsonSchema, LIMITS } from '../src/schema/definition.js';
import { loadSchemaFile, parseConfigText } from '../src/schema/load.js';

const EXAMPLE = new URL('../../config/example-schema.yaml', import.meta.url).pathname;

function minimal(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: '1.0',
    assetTypes: [{ name: 'virtual-system', label: 'VM' }],
    identifierTypes: [
      { name: 'hostname', label: 'Hostname', strength: 'weak', namespace: { kind: 'global' } },
    ],
    fields: [{ name: 'deviceName', label: 'Device name', type: 'string' }],
    ...overrides,
  };
}

describe('schema compile', () => {
  it('compiles the shipped example', () => {
    const schema = loadSchemaFile(EXAMPLE);
    expect(schema.assetTypes.size).toBe(6);
    expect(schema.fields.get('os.release')?.merge?.sourcePriority).toEqual([
      'example-endpoint-agent',
      'example-scanner',
      'example-cmdb',
    ]);
    expect(schema.fieldsByAssetType.get('cloud-resource')?.map((f) => f.name)).toContain(
      'cloud.region',
    );
    expect(schema.fieldsByAssetType.get('cloud-resource')?.map((f) => f.name)).not.toContain(
      'cpuCount',
    );
    expect(schema.freshnessHoursFor('network-device')).toBe(48);
    expect(schema.freshnessHoursFor('virtual-system')).toBe(24);
  });

  it('applies defaults', () => {
    const s = compileSchema(minimal());
    const f = s.fields.get('deviceName')!;
    expect(f.required).toBe(false);
    expect(f.sensitivity).toBe('internal');
    expect(s.document.freshness.defaultHours).toBe(24);
    expect(s.document.correlation.threshold).toBe(0.9);
    expect(s.document.defaults.mergeStrategy).toBe('manual_then_precedence');
  });

  it('rejects unknown top-level keys and bad names', () => {
    expect(validateSchema(minimal({ extra: 1 })).map((p) => p.path)).toContain('(document)');
    expect(
      validateSchema(minimal({ fields: [{ name: 'Device Name', label: 'x', type: 'string' }] }))[0]
        ?.path,
    ).toBe('fields[0].name');
    expect(
      validateSchema(minimal({ assetTypes: [{ name: 'Virtual_System', label: 'x' }] }))[0]?.path,
    ).toBe('assetTypes[0].name');
  });

  it('reports every cross-reference problem at once', () => {
    const problems = validateSchema(
      minimal({
        fields: [
          { name: 'a', label: 'a', type: 'string', appliesTo: ['nope'] },
          { name: 'a', label: 'dup', type: 'enum' },
          { name: 'b', label: 'b', type: 'list' },
          { name: 'c', label: 'c', type: 'string', allowedValues: ['x'] },
          { name: 'd', label: 'd', type: 'artifact', searchable: true },
          { name: 'e', label: 'e', type: 'string', merge: { strategy: 'authoritative_only' } },
          { name: 'f', label: 'f', type: 'string', validation: { pattern: '(' } },
          { name: 'g', label: 'g', type: 'string', lowCardinality: true },
        ],
        correlation: { rules: [{ name: 'r', identifiers: ['nope'], confidence: 0.5 }] },
        freshness: { byAssetType: { ghost: 5 } },
      }),
    );
    const paths = problems.map((p) => p.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'fields[0].appliesTo[0]',
        'fields[1].name',
        'fields[1].allowedValues',
        'fields[2].items',
        'fields[3].allowedValues',
        'fields[4].searchable',
        'fields[5].merge.authoritativeSources',
        'fields[6].validation.pattern',
        'fields[7].lowCardinality',
        'correlation.rules[0].identifiers[0]',
        'correlation.rules[0].confidence',
        'freshness.byAssetType.ghost',
      ]),
    );
  });

  it('refuses a field that is also a group prefix', () => {
    const problems = validateSchema(
      minimal({
        fields: [
          { name: 'os', label: 'os', type: 'string' },
          { name: 'os.release', label: 'r', type: 'string' },
        ],
      }),
    );
    expect(problems[0]?.message).toMatch(/prefix/);
  });

  it('enforces the per-type field and index caps', () => {
    const many = Array.from({ length: LIMITS.maxFieldsPerAssetType + 1 }, (_, i) => ({
      name: `f${i}`,
      label: `f${i}`,
      type: 'string',
    }));
    expect(validateSchema(minimal({ fields: many }))[0]?.message).toMatch(/limit is 250/);
    const indexed = Array.from({ length: LIMITS.maxIndexableFieldsPerAssetType + 1 }, (_, i) => ({
      name: `f${i}`,
      label: `f${i}`,
      type: 'string',
      searchable: true,
    }));
    expect(validateSchema(minimal({ fields: indexed }))[0]?.message).toMatch(/limit is 40/);
  });

  it('namespace by field must reference something declared', () => {
    const problems = validateSchema(
      minimal({
        identifierTypes: [
          {
            name: 'serial',
            label: 's',
            strength: 'strong',
            namespace: { kind: 'field', field: 'vendor' },
          },
        ],
      }),
    );
    expect(problems[0]?.path).toBe('identifierTypes[0].namespace.field');
    expect(
      validateSchema(
        minimal({
          identifierTypes: [
            {
              name: 'serial',
              label: 's',
              strength: 'strong',
              namespace: { kind: 'field', field: 'vendor' },
            },
          ],
          fields: [{ name: 'vendor', label: 'v', type: 'string' }],
        }),
      ),
    ).toEqual([]);
  });

  it('throws a readable SchemaError from compileSchema', () => {
    expect(() => compileSchema(minimal({ schemaVersion: 'one' }))).toThrow(SchemaError);
    expect(() => compileSchema(minimal({ schemaVersion: 'one' }))).toThrow(/schemaVersion/);
  });

  it('parses YAML without merges or custom tags', () => {
    expect(parseConfigText('a: 1\nb: [x]\n')).toEqual({ a: 1, b: ['x'] });
    expect(parseConfigText('{"a":1}', 'x.json')).toEqual({ a: 1 });
    expect(() => parseConfigText('a: !!js/function "x"')).toThrow();
  });

  it('emits a JSON Schema that matches the committed copy', () => {
    const js = inventorySchemaJsonSchema();
    expect(js.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect((js.properties as Record<string, unknown>).fields).toBeDefined();
    const committed = new URL('../../docs/schema/inventory-schema.schema.json', import.meta.url)
      .pathname;
    expect(JSON.parse(readFileSync(committed, 'utf8'))).toEqual(js);
  });
});
