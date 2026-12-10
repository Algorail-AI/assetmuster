import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  admissionProblems,
  compileSchema,
  compileSchemaForAdmission,
  MAX_ADMISSION_PROBLEM_TEXT,
  MAX_ADMISSION_PROBLEMS,
  MORE_PROBLEMS_LEFT_OUT,
  validateSchema,
  SchemaError,
} from '../src/schema/compile.js';
import { UNSTORABLE_NUMBER_MESSAGE } from '../src/observation/numbers.js';
import { inventorySchemaJsonSchema, LIMITS } from '../src/schema/definition.js';
import { valueProblem } from '../src/observation/values.js';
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

describe('schema compile: patterns, defaults, namespaces and names', () => {
  it('refuses unsupported pattern syntax and accepts everything else', () => {
    for (const pattern of ['^(\\d+)\\1$', '(?=a)b', '\\bx\\b']) {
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
    // Patterns that would be catastrophic under RegExp are fine: Muster's engine is linear-time.
    for (const pattern of [
      '^(a+)+$',
      '^(a|aa)+$',
      '^[A-Z0-9-]{3,32}$',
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
      [{ type: 'integer', validation: { minimum: 5 }, default: 1 }, /below the field's minimum/],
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

describe('schema compile: pattern time bounds, index limits and allowed values', () => {
  it('validates values against catastrophic patterns in bounded time', () => {
    const schema = compileSchema(
      minimal({
        fields: [{ name: 'f', label: 'f', type: 'string', validation: { pattern: '^((a|aa))+$' } }],
      }),
    );
    const field = schema.fields.get('f')!;
    const started = process.hrtime.bigint();
    const problem = valueProblem(field, 'a'.repeat(1000) + '!');
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(200);
    expect(problem).toMatch(/does not match/);
    expect(valueProblem(field, 'aaaa')).toBeUndefined();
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

describe('schema compile: merge strategy, namespace fields, freshness and defaults', () => {
  it('checks the effective merge strategy, including the document default', () => {
    const problems = validateSchema(
      minimal({
        defaults: { mergeStrategy: 'authoritative_only' },
        fields: [{ name: 'f', label: 'f', type: 'string' }],
      }),
    );
    expect(problems[0]?.path).toBe('fields[0].merge.authoritativeSources');
    expect(problems[0]?.message).toMatch(/inherited/);
  });

  it('requires a namespace field to hold text', () => {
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
        fields: [{ name: 'vendor', label: 'v', type: 'integer' }],
      }),
    );
    expect(problems[0]?.path).toBe('identifierTypes[0].namespace.field');
    expect(problems[0]?.message).toMatch(/must hold text/);
  });

  it('freshness lookup ignores inherited object properties', () => {
    const s = compileSchema(minimal({ freshness: { byAssetType: {} } }));
    // A lookup for a name that exists on Object.prototype must not return a function.
    expect(s.freshnessHoursFor('constructor')).toBe(24);
    expect(s.freshnessHoursFor('toString')).toBe(24);
  });

  it('refuses defaults that JSON or DynamoDB cannot hold exactly', () => {
    for (const [extra, message] of [
      [{ type: 'number', default: 1e300 }, /too large/],
      [{ type: 'number', default: 1e-300 }, /too small/],
      [{ type: 'object', default: { __proto__: { x: 1 } } }, /not allowed|plain/],
    ] as const) {
      const problems = validateSchema(minimal({ fields: [{ name: 'f', label: 'f', ...extra }] }));
      expect(problems[0]?.message, JSON.stringify(extra)).toMatch(message);
    }
    expect(() => parseConfigText('a: !!set {x: null}')).toThrow();
  });
});

describe('schema compile: reserved names', () => {
  it('reserves prototype-shaped names', () => {
    for (const name of ['constructor', 'prototype', 'toString']) {
      expect(
        validateSchema(minimal({ fields: [{ name, label: 'x', type: 'string' }] }))[0]?.path,
        name,
      ).toBe('fields[0].name');
      expect(
        validateSchema(minimal({ fields: [{ name: `os.${name}`, label: 'x', type: 'string' }] }))[0]
          ?.path,
        name,
      ).toBe('fields[0].name');
      expect(validateSchema(minimal({ assetTypes: [{ name, label: 'x' }] }))[0]?.path, name).toBe(
        'assetTypes[0].name',
      );
      expect(
        validateSchema(
          minimal({
            identifierTypes: [
              { name, label: 'x', strength: 'weak', namespace: { kind: 'global' } },
            ],
          }),
        )[0]?.path,
        name,
      ).toBe('identifierTypes[0].name');
    }
  });
});

describe('ADR-0017 schema rules', () => {
  const doc = (over: Record<string, unknown>) => ({
    schemaVersion: '1.0',
    assetTypes: [{ name: 't', label: 't' }],
    identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
    fields: [],
    ...over,
  });

  it('refuses a correlation rule below the confidence threshold: every rule matches automatically', () => {
    const problems = validateSchema(
      doc({
        correlation: {
          threshold: 0.9,
          rules: [{ name: 'r', identifiers: ['k'], confidence: 0.5 }],
        },
      }),
    );
    expect(problems).toContainEqual({
      path: 'correlation.rules[0].confidence',
      message: expect.stringMatching(/must meet the threshold/),
    });
  });

  it('caps schemaVersion at 64 bytes', () => {
    expect(
      validateSchema(doc({ schemaVersion: `1.${'0'.repeat(70)}` })).map((p) => p.path),
    ).toContain('schemaVersion');
  });
});

describe('schema admission: every number must be stored exactly', () => {
  // The document as PUT /v1/schema receives it: JSON text, one number replaced by a literal.
  const BASE = {
    default: '0',
    minimum: '-9007199254740991',
    maximum: '9007199254740991',
    freshnessHours: '24',
    defaultHours: '24',
    fraction: '0.75',
    byType: '48',
    threshold: '0',
    confidence: '1',
  };
  type Place = keyof typeof BASE;
  const text = (n: Record<Place, string>) => `{
    "schemaVersion": "1.0",
    "assetTypes": [{ "name": "server", "label": "Server" }],
    "identifierTypes": [{ "name": "k", "label": "k", "strength": "strong", "namespace": { "kind": "global" } }],
    "fields": [
      { "name": "d", "label": "d", "type": "number", "default": ${n.default} },
      { "name": "b", "label": "b", "type": "number", "freshnessHours": ${n.freshnessHours},
        "validation": { "minimum": ${n.minimum}, "maximum": ${n.maximum} } }
    ],
    "freshness": { "defaultHours": ${n.defaultHours}, "expiringAfterFraction": ${n.fraction},
      "byAssetType": { "server": ${n.byType} } },
    "correlation": { "threshold": ${n.threshold},
      "rules": [{ "name": "r", "identifiers": ["k"], "confidence": ${n.confidence} }] }
  }`;
  const docWith = (place: Place, literal: string) =>
    JSON.parse(text({ ...BASE, [place]: literal })) as unknown;
  const PATHS: Record<Place, string> = {
    default: 'fields[0].default',
    minimum: 'fields[1].validation.minimum',
    maximum: 'fields[1].validation.maximum',
    freshnessHours: 'fields[1].freshnessHours',
    defaultHours: 'freshness.defaultHours',
    fraction: 'freshness.expiringAfterFraction',
    byType: 'freshness.byAssetType.server',
    threshold: 'correlation.threshold',
    confidence: 'correlation.rules[0].confidence',
  };
  const places = Object.keys(BASE) as Place[];
  type Outcome = 'ok' | 'unstorable' | 'rule';
  // In the order of `places`. 'rule': refused by the setting's own bounds, never as unstorable
  // (hours are positive and at most 8,784; the fraction 0.1 to 0.99; confidence 0 to 1).
  const cases: [string, Outcome[]][] = [
    ['9007199254740991', ['ok', 'ok', 'ok', 'rule', 'rule', 'rule', 'rule', 'rule', 'rule']],
    ['-9007199254740991', ['ok', 'ok', 'ok', 'rule', 'rule', 'rule', 'rule', 'rule', 'rule']],
    ['9007199254740990', ['ok', 'ok', 'ok', 'rule', 'rule', 'rule', 'rule', 'rule', 'rule']],
    ['-9007199254740990', ['ok', 'ok', 'ok', 'rule', 'rule', 'rule', 'rule', 'rule', 'rule']],
    ['9007199254740992', Array(9).fill('unstorable')],
    ['-9007199254740992', Array(9).fill('unstorable')],
    ['1e-130', ['ok', 'ok', 'ok', 'ok', 'ok', 'rule', 'ok', 'ok', 'ok']],
    ['-1e-130', ['ok', 'ok', 'ok', 'rule', 'rule', 'rule', 'rule', 'rule', 'rule']],
    ['1e-131', Array(9).fill('unstorable')],
    ['-1e-131', Array(9).fill('unstorable')],
    // Parses as zero.
    ['1e-400', ['ok', 'ok', 'ok', 'rule', 'rule', 'rule', 'rule', 'ok', 'ok']],
    // Parses as Infinity.
    ['1e400', Array(9).fill('unstorable')],
    ['-1e400', Array(9).fill('unstorable')],
  ];

  it('refuses a number that cannot be stored exactly, wherever it is in the document', () => {
    expect(validateSchema(JSON.parse(text(BASE)))).toEqual([]);
    for (const [literal, outcomes] of cases) {
      places.forEach((place, i) => {
        const label = `${literal} as ${place}`;
        const problems = validateSchema(docWith(place, literal));
        if (outcomes[i] === 'ok') {
          expect(problems, label).toEqual([]);
          return;
        }
        const here = problems.filter((p) => p.path === PATHS[place]);
        expect(here, label).not.toEqual([]);
        if (outcomes[i] === 'unstorable') {
          // Once, and with the common message only: never the library's "received Infinity".
          expect(
            here.filter((p) => p.message === UNSTORABLE_NUMBER_MESSAGE),
            label,
          ).toHaveLength(1);
          expect(JSON.stringify(here), label).not.toMatch(/Infinity/);
        } else
          expect(
            here.map((p) => p.message),
            label,
          ).not.toContain(UNSTORABLE_NUMBER_MESSAGE);
      });
    }
  });

  it('compiler compatibility: compileSchema stays apart from the admission rule', () => {
    // Proves compileSchema (stored revisions) does not apply the number rule, not what DynamoDB can hold.
    const stored = docWith('default', String(2 ** 60)) as { fields: { default?: unknown }[] };
    const more = JSON.parse(
      text({ ...BASE, default: String(2 ** 60), maximum: '1e20', threshold: '1e-131' }),
    );
    for (const doc of [stored, more]) {
      expect(validateSchema(doc).map((p) => p.message)).toContain(UNSTORABLE_NUMBER_MESSAGE);
      expect(() => compileSchemaForAdmission(doc)).toThrow(SchemaError);
      const compiled = compileSchema(doc);
      expect(compiled.fields.get('d')?.default).toBe(2 ** 60);
    }
    expect(compileSchema(more).document.correlation.threshold).toBe(1e-131);
  });

  it('is what the admission paths share: problems from the document shape, its rules and its numbers together', () => {
    // 1e-131 is below the fraction's own minimum too: both problems, though the shape fails.
    const shape = admissionProblems(docWith('fraction', '1e-131'));
    expect(shape.document).toBeUndefined();
    expect(shape.problems.map((p) => p.path)).toEqual([
      'freshness.expiringAfterFraction',
      'freshness.expiringAfterFraction',
    ]);
    const rules = admissionProblems(docWith('confidence', '1e-131'));
    expect(rules.document).toBeDefined();
    expect(rules.problems).toEqual([
      { path: 'correlation.rules[0].confidence', message: UNSTORABLE_NUMBER_MESSAGE },
    ]);
  });

  it('lists at most 100 problems, the shape problems first, and says when more were left out', () => {
    // About 2 MiB, what PUT /v1/schema reads at most: a bad field, then 290,000 numbers it
    // cannot store. Listed whole, the problems would not fit a response.
    const good = JSON.parse(text(BASE)) as { fields: unknown[] };
    const body = `{"bad":[${Array(290_000).fill('1e-131').join(',')}]}`;
    expect(body.length).toBeGreaterThan(2_000_000);
    const doc = {
      ...good,
      fields: [...good.fields, { name: 'Not A Name', label: 'n', type: 'nope' }],
      ...(JSON.parse(body) as object),
    };
    for (const problems of [admissionProblems(doc).problems, validateSchema(doc)]) {
      expect(problems).toHaveLength(MAX_ADMISSION_PROBLEMS + 1);
      expect(problems.at(-1)).toEqual(MORE_PROBLEMS_LEFT_OUT);
      // The field's own problems lead; then the numbers, in document order.
      expect(problems.slice(0, 2).map((p) => p.path)).toEqual(['fields[2].name', 'fields[2].type']);
      expect(problems[3]).toEqual({ path: 'bad[0]', message: UNSTORABLE_NUMBER_MESSAGE });
      expect(JSON.stringify(problems).length).toBeLessThan(64 * 1024);
    }
    // Exactly 100 (the unknown member `bad`, and 99 numbers): nothing left out, nor said to be.
    const fewer = { ...good, bad: Array(99).fill(1e-131) };
    expect(admissionProblems(fewer).problems).toHaveLength(100);
    expect(admissionProblems(fewer).problems).not.toContainEqual(MORE_PROBLEMS_LEFT_OUT);
  });

  it('cuts a long path or message, so each problem stays small', () => {
    const good = JSON.parse(text(BASE)) as object;
    const name = 'k'.repeat(20_000);
    const [problem] = admissionProblems({ ...good, bad: { [name]: 1e-131 } }).problems.filter(
      (p) => p.message === UNSTORABLE_NUMBER_MESSAGE,
    );
    expect(problem!.path).toHaveLength(MAX_ADMISSION_PROBLEM_TEXT);
    expect(problem!.path).toBe(`bad.${name}`.slice(0, MAX_ADMISSION_PROBLEM_TEXT - 3) + '...');
  });

  it('gives a key with a dot, and a key nested under its first part, different paths', () => {
    const good = JSON.parse(text(BASE)) as object;
    const { problems } = admissionProblems({
      ...good,
      bad: { 'a.b': 1e-131, a: { b: 1e-131 }, 'say "x"': 1e-131 },
    });
    expect(
      problems.filter((p) => p.message === UNSTORABLE_NUMBER_MESSAGE).map((p) => p.path),
    ).toEqual(['bad["a.b"]', 'bad.a.b', 'bad["say \\"x\\""]']);
  });

  it('counts distinct problems: places that would once have shared a path all count toward the cap', () => {
    // 60 keys with a dot and 60 nested keys, pairwise alike but for the dot: 120 numbers at 120
    // places, and the unknown member `bad`. More than can be listed, and said so.
    const good = JSON.parse(text(BASE)) as object;
    const bad: Record<string, unknown> = {};
    for (let i = 0; i < 60; i++) {
      bad[`k${i}.v`] = 1e-131;
      bad[`k${i}`] = { v: 1e-131 };
    }
    const { problems } = admissionProblems({ ...good, bad });
    expect(problems).toHaveLength(MAX_ADMISSION_PROBLEMS + 1);
    expect(problems.at(-1)).toEqual(MORE_PROBLEMS_LEFT_OUT);
    expect(problems).toContainEqual({ path: 'bad["k0.v"]', message: UNSTORABLE_NUMBER_MESSAGE });
    expect(problems).toContainEqual({ path: 'bad.k0.v', message: UNSTORABLE_NUMBER_MESSAGE });
    expect(new Set(problems.map((p) => `${p.path}\n${p.message}`)).size).toBe(problems.length);
  });

  it('counts a problem found twice at one place once, at the cap as below it', () => {
    // An infinite hour count is refused by the document's shape and by the number rule, at the
    // same path: one problem.
    const hours = (n: number) =>
      admissionProblems(
        minimal({
          freshness: {
            byAssetType: Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${i}`, 1 / 0])),
          },
        }),
      ).problems;
    expect(hours(100)).toHaveLength(100);
    expect(hours(100)).not.toContainEqual(MORE_PROBLEMS_LEFT_OUT);
    expect(hours(100)[0]).toEqual({
      path: 'freshness.byAssetType.t0',
      message: UNSTORABLE_NUMBER_MESSAGE,
    });
    expect(hours(101)).toHaveLength(MAX_ADMISSION_PROBLEMS + 1);
    expect(hours(101).at(-1)).toEqual(MORE_PROBLEMS_LEFT_OUT);
  });

  it('keeps the wrong-type message for an infinite number where no number would do', () => {
    const doc = minimal({
      assetTypes: [{ name: 'virtual-system', label: JSON.parse('1e400') as number }],
    });
    const at = admissionProblems(doc).problems.filter((p) => p.path === 'assetTypes[0].label');
    // The shape's own message stands; the number rule, which every number in the document
    // meets or not, adds its own beside it.
    expect(at.map((p) => p.message)).toEqual([
      'Invalid input: expected string, received Infinity',
      UNSTORABLE_NUMBER_MESSAGE,
    ]);
  });
});
