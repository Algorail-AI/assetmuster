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

describe('schema compile (review round: patterns, defaults, namespaces)', () => {
  it('refuses regular expressions that can backtrack catastrophically', () => {
    for (const pattern of ['^(a+)+$', '^(a|aa)+$', '(x*)*y', '^(\\d+)\\1$', '(?=a)b']) {
      const problems = validateSchema(
        minimal({ fields: [{ name: 'f', label: 'f', type: 'string', validation: { pattern } }] }),
      );
      expect(
        problems.map((p) => p.path),
        pattern,
      ).toContain('fields[0].validation.pattern');
      const ident = validateSchema(
        minimal({
          identifierTypes: [
            { name: 'h', label: 'h', strength: 'weak', namespace: { kind: 'global' }, pattern },
          ],
        }),
      );
      expect(
        ident.map((p) => p.path),
        pattern,
      ).toContain('identifierTypes[0].pattern');
    }
    for (const pattern of [
      '^[A-Z0-9-]{3,32}$',
      '^arn:[a-z0-9-]+:.+$',
      '^(dev|prod)-[0-9]+$',
      'a+b*c?',
    ]) {
      expect(
        validateSchema(
          minimal({ fields: [{ name: 'f', label: 'f', type: 'string', validation: { pattern } }] }),
        ),
        pattern,
      ).toEqual([]);
    }
  });

  it('validates defaults like reported values', () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ type: 'integer', default: 'hello' }, /expected an integer/],
      [{ type: 'integer', validation: { minimum: 5 }, default: 1 }, /below minimum/],
      [{ type: 'enum', allowedValues: ['1'], default: 1 }, /allowed values/],
      [{ type: 'string', default: 'x'.repeat(2000) }, /1024/],
    ];
    for (const [extra, message] of cases) {
      const problems = validateSchema(minimal({ fields: [{ name: 'f', label: 'f', ...extra }] }));
      expect(
        problems.find((p) => p.path === 'fields[0].default')?.message,
        JSON.stringify(extra),
      ).toMatch(message);
    }
    expect(
      validateSchema(
        minimal({
          fields: [{ name: 'f', label: 'f', type: 'enum', allowedValues: ['a'], default: 'a' }],
        }),
      ),
    ).toEqual([]);
  });

  it('supports enum lists and rejects allowedValues elsewhere', () => {
    expect(
      validateSchema(
        minimal({
          fields: [
            { name: 'f', label: 'f', type: 'list', items: 'enum', allowedValues: ['a', 'b'] },
          ],
        }),
      ),
    ).toEqual([]);
    expect(
      validateSchema(
        minimal({ fields: [{ name: 'f', label: 'f', type: 'list', items: 'enum' }] }),
      )[0]?.path,
    ).toBe('fields[0].allowedValues');
  });

  it('accepts identifier-backed namespaces and rejects chains and self-reference', () => {
    const ident = (name: string, namespace: Record<string, unknown>) => ({
      name,
      label: name,
      strength: 'strong',
      namespace,
    });
    expect(
      validateSchema(
        minimal({
          identifierTypes: [
            ident('source-native-id', { kind: 'source' }),
            ident('serial', { kind: 'field', field: 'source-native-id' }),
          ],
        }),
      ),
    ).toEqual([]);
    const chain = validateSchema(
      minimal({
        identifierTypes: [
          ident('a', { kind: 'source' }),
          ident('b', { kind: 'field', field: 'a' }),
          ident('c', { kind: 'field', field: 'b' }),
        ],
      }),
    );
    expect(chain[0]?.path).toBe('identifierTypes[2].namespace.field');
    expect(chain[0]?.message).toMatch(/chains/);
    expect(
      validateSchema(minimal({ identifierTypes: [ident('a', { kind: 'field', field: 'a' })] }))[0]
        ?.message,
    ).toMatch(/itself/);
  });

  it('bounds names', () => {
    expect(
      validateSchema(minimal({ fields: [{ name: 'a'.repeat(65), label: 'x', type: 'string' }] }))[0]
        ?.path,
    ).toBe('fields[0].name');
  });

  it('rejects a recursive YAML alias and deep nesting in defaults', () => {
    expect(() => parseConfigText('a: &x\n  b: *x\n')).toThrow();
    let deep: unknown = 'leaf';
    for (let i = 0; i < 12; i++) deep = [deep];
    expect(
      validateSchema(
        minimal({
          fields: [{ name: 'f', label: 'f', type: 'list', items: 'string', default: deep }],
        }),
      )[0]?.message,
    ).toMatch(/nested deeper/);
  });
});

describe('schema compile (review round two)', () => {
  it('refuses wrapper-group and optional-quantifier bypasses', () => {
    for (const pattern of ['^((a+))+$', '^(a?a?)+$', '^(?:(?:a+))*$', '^(a|a)*$']) {
      const problems = validateSchema(
        minimal({ fields: [{ name: 'f', label: 'f', type: 'string', validation: { pattern } }] }),
      );
      expect(
        problems.map((p) => p.path),
        pattern,
      ).toContain('fields[0].validation.pattern');
    }
  });

  it('applies index limits to defaults through the shared path', () => {
    const problems = validateSchema(
      minimal({
        fields: [
          { name: 'f', label: 'f', type: 'string', searchable: true, default: 'x'.repeat(257) },
        ],
      }),
    );
    expect(problems[0]?.message).toMatch(/256 bytes/);
  });

  it('does not evaluate a rejected pattern against a default', () => {
    expect(() =>
      validateSchema(
        minimal({
          fields: [
            { name: 'f', label: 'f', type: 'string', validation: { pattern: '(' }, default: 'a' },
          ],
        }),
      ),
    ).not.toThrow();
    const problems = validateSchema(
      minimal({
        fields: [
          { name: 'f', label: 'f', type: 'string', validation: { pattern: '(' }, default: 'a' },
        ],
      }),
    );
    expect(problems.map((p) => p.path)).toEqual(['fields[0].validation.pattern']);
  });

  it('requires allowed values to be fixed points of the field normalization', () => {
    const problems = validateSchema(
      minimal({
        fields: [
          {
            name: 'f',
            label: 'f',
            type: 'enum',
            allowedValues: ['A', 'b'],
            normalization: 'lowercase',
          },
        ],
      }),
    );
    expect(problems[0]?.path).toBe('fields[0].allowedValues');
    expect(problems[0]?.message).toMatch(/A/);
    expect(
      validateSchema(
        minimal({
          fields: [
            {
              name: 'f',
              label: 'f',
              type: 'enum',
              allowedValues: ['a', 'b'],
              normalization: 'lowercase',
            },
          ],
        }),
      ),
    ).toEqual([]);
  });
});

describe('pattern dialect (round three)', () => {
  const pat = (pattern: string) =>
    validateSchema(
      minimal({ fields: [{ name: 'f', label: 'f', type: 'string', validation: { pattern } }] }),
    ).map((p) => p.path);
  it('refuses adjacent overlapping repetitions, including across optional atoms', () => {
    for (const p of [
      '^\\d+\\d+\\d+\\d+\\d+\\d+\\d+$',
      '^\\d+\\d+$',
      '^\\d+a?\\d+$',
      '.*x*',
      '^a?a?$',
      '^[a-z]+[0-9a-z]+$',
      '^\\w+\\d*$',
      '^(ab)+(ac)*$',
      '^((a+))+$',
      '^(a?a?)+$',
      '^(a|aa)+$',
      // Conservatively refused: a repeated group containing a repetition. Use the
      // hostname type or '^[a-z][a-z.]*$' instead.
      '^[a-z]+(\\.[a-z]+)*$',
    ]) {
      expect(pat(p), p).toContain('fields[0].validation.pattern');
    }
  });
  it('accepts the safe shapes real schemas use', () => {
    for (const p of [
      '^[A-Z0-9-]{3,32}$',
      '^arn:[a-z0-9-]+:[a-z0-9-]+:[a-z0-9-]*:[0-9]{0,12}:.+$',
      '^(dev|prod)-[0-9]+$',
      'a+b*c?',
      '^[A-Z]+[0-9]+$',
      '^\\d+-\\d+$',
      '^(ab)+$',
      '^\\d{4}-\\d{2}-\\d{2}$',
      '^[^@\\s]+@[^@\\s]+$',
      '^(FDO|FOC)[0-9A-Z]{8}$',
    ]) {
      expect(pat(p), p).toEqual([]);
    }
  });
});
