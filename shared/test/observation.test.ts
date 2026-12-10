import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { observationEnvelopeJsonSchema } from '../src/observation/envelope.js';
import {
  identifierKey,
  MAX_KEY_BYTES,
  MAX_OBSERVATION_BYTES,
  storedIdentifierFault,
  storedIdentifierProblem,
  validateObservation,
  type IngestionContext,
  type SourceRegistration,
} from '../src/observation/validate.js';
import { UNSTORABLE_NUMBER_MESSAGE } from '../src/observation/numbers.js';
import { FORBIDDEN_KEY_MESSAGE } from '../src/observation/values.js';
import { compileSchema, validateSchema, type CompiledSchema } from '../src/schema/compile.js';
import { loadSchemaFile } from '../src/schema/load.js';

const EXAMPLE = new URL('../../config/example-schema.yaml', import.meta.url).pathname;
const OBS = (name: string) =>
  new URL(`../../config/example-observations/${name}`, import.meta.url).pathname;
const schema = loadSchemaFile(EXAMPLE);

const cmdb: SourceRegistration = {
  sourceId: 'example-cmdb',
  enabled: true,
  defaultObservationMode: 'snapshot',
  allowedAssetTypes: [],
  allowedFields: [],
  registryVersion: 'test-registry-1',
};
const CTX = { receivedAt: '2026-09-07T16:00:00Z', schemaRevision: 'rev-1' };
const v = (
  sch: CompiledSchema,
  src: SourceRegistration,
  raw: unknown,
  ctx: IngestionContext = CTX,
) => validateObservation(sch, src, raw, ctx);
const load = (name: string) => JSON.parse(readFileSync(OBS(name), 'utf8')) as unknown;

function base(overrides: Record<string, unknown> = {}) {
  return {
    sourceId: 'example-cmdb',
    observationId: 'obs-1',
    observedAt: '2026-09-07T15:31:20Z',
    assetType: 'virtual-system',
    identifiers: { hostname: 'Host-A' },
    attributes: { deviceName: 'host-a', subsystem: 'x' },
    ...overrides,
  };
}

describe('validateObservation', () => {
  it('accepts the shipped valid example and normalizes identifiers', () => {
    const r = v(schema, cmdb, load('valid/virtual-system-snapshot.json'));
    expect(r.problems).toEqual([]);
    const o = r.observation!;
    const byType = Object.fromEntries(o.identifiers.map((i) => [i.type, i]));
    expect(byType.fqdn?.normalized).toBe('synthetic-host-01.example.com');
    expect(byType.ipv4?.normalized).toBe('10.12.8.41');
    expect(byType['vm-id']?.namespace).toBe('attr:hypervisor#example-hypervisor');
    expect(byType['source-native-id']?.namespace).toBe('src:example-cmdb');
    expect(byType['vm-id']?.strength).toBe('strong');
    expect(o.observationMode).toBe('snapshot');
    expect(o.schemaVersion).toBe('1.0');
    expect(o.schemaRevision).toBe('rev-1');
    expect(o.scope).toContain('cpuCount');
    expect(o.scope).not.toContain('physicalLocation');
  });

  it('accepts a patch and a scoped snapshot with an explicit null', () => {
    const crawler = {
      ...cmdb,
      sourceId: 'example-cloud-crawler',
      defaultObservationMode: 'patch' as const,
    };
    const r1 = v(schema, crawler, load('valid/cloud-resource-patch.json'));
    expect(r1.problems).toEqual([]);
    expect(r1.observation?.scope.sort()).toEqual([
      'cloud.region',
      'cloud.tags',
      'deviceName',
      'managementUrl',
      'subsystem',
    ]);

    const snmp = { ...cmdb, sourceId: 'example-snmp-poller' };
    const r2 = v(schema, snmp, load('valid/network-device-with-scope.json'));
    expect(r2.problems).toEqual([]);
    expect(r2.observation?.attributes.physicalLocation).toBeNull();
    const mac = r2.observation?.identifiers.find((i) => i.type === 'mac');
    expect(mac?.normalized).toBe('00:1a:2b:3c:4d:5e');
    const serial = r2.observation?.identifiers.find((i) => i.type === 'serial-number');
    expect(serial?.namespace).toBe('attr:vendor#example-networks');
    expect(serial?.normalized).toBe('fdo2345x1yz');
  });

  it('reports every problem in a bad observation', () => {
    const r = v(schema, cmdb, load('invalid/bad-values.json'));
    expect(r.ok).toBe(false);
    const paths = r.problems.map((p) => p.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'observedAt',
        'identifiers.cloud-resource-id',
        'identifiers.unknown-type',
        'attributes.subsystem',
        'attributes.environment',
        'attributes.pointOfContactEmail',
        'attributes.cpuCount',
        'attributes.lastPatched',
        'attributes.physicalLocation',
        'attributes.nonexistentField',
        'attributes.cloud.region',
        'attributes.network.interfaces',
      ]),
    );
    expect(paths).not.toContain('attributes.deviceName');
    expect(paths).not.toContain('attributes.os.family');
  });

  it('rejects a malformed envelope with paths', () => {
    const r = v(schema, cmdb, load('invalid/wrong-shape.json'));
    expect(r.ok).toBe(false);
    expect(r.problems.map((p) => p.path)).toEqual(
      expect.arrayContaining(['sourceId', 'observationId', 'observedAt', 'attributes']),
    );
  });

  it('enforces source registration: identity, enabled, asset types, fields', () => {
    expect(v(schema, { ...cmdb, sourceId: 'other' }, base()).problems[0]?.message).toBe(
      'observation names another source than the one it was submitted for',
    );
    expect(v(schema, { ...cmdb, enabled: false }, base()).problems[0]?.message).toMatch(/disabled/);
    expect(
      v(schema, { ...cmdb, allowedAssetTypes: ['cloud-resource'] }, base()).problems[0]?.path,
    ).toBe('assetType');
    const r = v(schema, { ...cmdb, allowedFields: ['deviceName'] }, base());
    expect(r.problems.map((p) => p.path)).toEqual(['attributes.subsystem']);
  });

  it('scope must be consistent with reported attributes', () => {
    const r = v(schema, cmdb, base({ scope: ['deviceName'] }));
    // At the attribute that is not in scope; the message itself names nothing.
    expect(r.problems).toEqual([
      {
        path: 'attributes.subsystem',
        message: 'is reported but not in scope; add it to scope or drop it',
      },
    ]);
  });

  it('freezes scope from the source allowed fields in snapshot mode', () => {
    const r = v(
      schema,
      { ...cmdb, allowedFields: ['deviceName', 'subsystem', 'cloud.region'] },
      base(),
    );
    expect(r.ok).toBe(true);
    expect(r.observation?.scope.sort()).toEqual(['deviceName', 'subsystem']);
  });

  it('enforces value and identifier size limits', () => {
    const big = 'x'.repeat(1100);
    expect(v(schema, cmdb, base({ attributes: { deviceName: big } })).problems[0]?.message).toMatch(
      /1024/,
    );
    const longIndexed = 'y'.repeat(300);
    expect(
      v(schema, cmdb, base({ attributes: { subsystem: longIndexed } })).problems[0]?.message,
    ).toMatch(/256 bytes/);
    expect(
      v(schema, cmdb, base({ identifiers: { hostname: 'h'.repeat(300) } })).problems[0]?.message,
    ).toMatch(/256 bytes/);
  });

  it('requires namespacing fields to be present for field-namespaced identifiers', () => {
    const r = v(schema, cmdb, base({ identifiers: { 'vm-id': 'abc' } }));
    expect(r.problems[0]).toEqual({
      path: 'identifiers.vm-id',
      message: 'is namespaced by a field or identifier this observation does not supply',
    });
  });

  it('checks artifact references and datetime normalization', () => {
    const r = v(
      schema,
      cmdb,
      base({
        observedAt: '2026-09-07T15:31:20+02:00',
        attributes: {
          deviceName: 'a',
          subsystem: 'b',
          scannerReport: { sha256: 'a'.repeat(64), mediaType: 'application/json', bytes: 10 },
        },
      }),
    );
    expect(r.problems).toEqual([]);
    expect(r.observation?.observedAt).toBe('2026-09-07T13:31:20.000000000Z');
    const bad = v(
      schema,
      cmdb,
      base({ attributes: { deviceName: 'a', subsystem: 'b', scannerReport: { sha256: 'nope' } } }),
    );
    expect(bad.problems[0]?.message).toMatch(/sha256/);
  });

  it('publishes an envelope JSON Schema that matches the committed copy', () => {
    const js = observationEnvelopeJsonSchema();
    expect([...(js.required as string[])].sort()).toEqual([
      'assetType',
      'observationId',
      'observedAt',
      'sourceId',
    ]);
    const committed = new URL('../../docs/schema/observation-envelope.schema.json', import.meta.url)
      .pathname;
    expect(JSON.parse(readFileSync(committed, 'utf8'))).toEqual(js);
  });
});

describe('validateObservation: scopes, namespaces, normalization and limits', () => {
  it('explicit scope entries must be permitted for the source', () => {
    const r = v(
      schema,
      { ...cmdb, allowedFields: ['deviceName'] },
      base({ scope: ['deviceName', 'subsystem'], attributes: { deviceName: 'a' } }),
    );
    expect(r.problems.map((p) => p.path)).toEqual(['scope[1]']);
    expect(r.problems[0]?.message).toBe('this source is not registered to report this field');
  });

  it("identifier-backed namespaces carry the referenced identifier's full identity", () => {
    const s = compileSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'virtual-system', label: 'VM' }],
      identifierTypes: [
        { name: 'native', label: 'n', strength: 'strong', namespace: { kind: 'source' } },
        {
          name: 'serial',
          label: 's',
          strength: 'strong',
          namespace: { kind: 'field', field: 'native' },
        },
      ],
      fields: [],
    });
    const obs = (sourceId: string) =>
      v(
        s,
        { ...cmdb, sourceId },
        {
          sourceId,
          observationId: 'o',
          observedAt: '2026-09-07T00:00:00Z',
          assetType: 'virtual-system',
          identifiers: { native: '123', serial: '456' },
        },
      );
    const a = obs('source-a').observation!.identifiers.find((i) => i.type === 'serial')!;
    const b = obs('source-b').observation!.identifiers.find((i) => i.type === 'serial')!;
    expect(a.namespace).toBe('id:native#src:source-a#123');
    expect(b.namespace).toBe('id:native#src:source-b#123');
    expect(a.namespace).not.toBe(b.namespace);
  });

  it('attribute-backed namespaces use the normalized attribute and refuse blanks', () => {
    const s = compileSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'physical-system', label: 'P' }],
      identifierTypes: [
        {
          name: 'serial',
          label: 's',
          strength: 'strong',
          namespace: { kind: 'field', field: 'vendor' },
        },
      ],
      fields: [{ name: 'vendor', label: 'v', type: 'string', normalization: 'lowercase' }],
    });
    const run = (vendor: string) =>
      v(s, cmdb, {
        sourceId: 'example-cmdb',
        observationId: 'o',
        observedAt: '2026-09-07T00:00:00Z',
        assetType: 'physical-system',
        identifiers: { serial: 'X1' },
        attributes: { vendor },
      });
    expect(run(' ACME ').observation?.identifiers[0]?.namespace).toBe('attr:vendor#acme');
    expect(run('acme').observation?.identifiers[0]?.namespace).toBe('attr:vendor#acme');
    expect(run('   ').problems[0]?.message).toMatch(/does not supply/);
  });

  it('rejects identifiers that are malformed after normalization', () => {
    for (const [type, value, message] of [
      ['ipv4', '999.1.1.1', /not an IPv4/],
      ['mac', 'garbage', /not a MAC/],
      ['hostname', 'bad name', /not a valid hostname/],
    ] as const) {
      const r = v(schema, cmdb, base({ identifiers: { [type]: value } }));
      expect(r.problems[0]?.path, type).toBe(`identifiers.${type}`);
      expect(r.problems[0]?.message, type).toMatch(message);
    }
  });

  it('rejects impossible calendar dates and preserves timestamp precision', () => {
    expect(v(schema, cmdb, base({ observedAt: '2026-02-30T12:00:00Z' })).problems[0]?.path).toBe(
      'observedAt',
    );
    const r = v(schema, cmdb, base({ observedAt: '2026-09-07T15:31:20.0001+02:00' }));
    expect(r.observation?.observedAt).toBe('2026-09-07T13:31:20.000100000Z');
    const r2 = v(schema, cmdb, base({ observedAt: '2026-09-07T15:31:20.0002Z' }));
    expect(r2.observation?.observedAt).toBe('2026-09-07T15:31:20.000200000Z');
    expect(r.observation!.observedAt < r2.observation!.observedAt).toBe(true);
  });

  it('stores normalized attribute values', () => {
    const r = v(
      schema,
      cmdb,
      base({
        attributes: {
          deviceName: '  host-a ',
          subsystem: 'x',
          'os.release': ' RHEL-8.9 ',
          firstSeenBySource: '2026-01-01T10:00:00+05:00',
          'network.interfaces': ['eth0', ' eth1 '],
        },
      }),
    );
    expect(r.problems).toEqual([]);
    expect(r.observation?.attributes['os.release']).toBe('rhel-8.9');
    expect(r.observation?.attributes.deviceName).toBe('host-a');
    expect(r.observation?.attributes.firstSeenBySource).toBe('2026-01-01T05:00:00.000000000Z');
    expect(r.observation?.attributes['network.interfaces']).toEqual(['eth0', 'eth1']);
  });

  it('measures sizes as stored: serialized strings, indexed objects, normalized identifiers', () => {
    const quotes = '"'.repeat(700);
    expect(
      v(schema, cmdb, base({ attributes: { deviceName: quotes } })).problems[0]?.message,
    ).toMatch(/serialized/);
    const bigTags = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`k${i}`, 'v'.repeat(15)]),
    );
    const s = compileSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'cloud-resource', label: 'c' }],
      identifierTypes: [{ name: 'h', label: 'h', strength: 'weak', namespace: { kind: 'global' } }],
      fields: [{ name: 'tags', label: 't', type: 'object', searchable: true }],
    });
    const r = v(s, cmdb, {
      sourceId: 'example-cmdb',
      observationId: 'o',
      observedAt: '2026-09-07T00:00:00Z',
      assetType: 'cloud-resource',
      attributes: { tags: bigTags },
    });
    expect(r.problems[0]?.message).toMatch(/256 bytes/);
    const dotted = 'İ'.repeat(120);
    const r2 = v(schema, cmdb, base({ identifiers: { hostname: dotted } }));
    expect(r2.problems[0]?.message).toMatch(/after normalization|not a valid hostname/);
  });

  it('refuses more than 24 identifiers on one observation', () => {
    const types = Array.from({ length: 25 }, (_, i) => ({
      name: `id-${i}`,
      label: `id ${i}`,
      strength: 'weak',
      namespace: { kind: 'global' },
    }));
    const s = compileSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'cloud-resource', label: 'c' }],
      identifierTypes: types,
      fields: [],
    });
    const obs = (n: number) => ({
      sourceId: 'example-cmdb',
      observationId: 'o',
      observedAt: '2026-09-07T00:00:00Z',
      assetType: 'cloud-resource',
      identifiers: Object.fromEntries(types.slice(0, n).map((t, i) => [t.name, `v${i}`])),
    });
    expect(v(s, cmdb, obs(24)).problems).toEqual([]);
    const r = v(s, cmdb, obs(25));
    expect(r.ok).toBe(false);
    expect(r.problems).toContainEqual({
      path: 'identifiers',
      message: '25 identifiers; an observation may carry at most 24',
    });
  });

  it('refuses deep nesting and cycles without throwing', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 50; i++) deep = { a: deep };
    const r = v(schema, cmdb, base({ attributes: { 'cloud.tags': deep } }));
    expect(r.ok).toBe(false);
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => v(schema, cmdb, base({ attributes: { 'cloud.tags': cyc } }))).not.toThrow();
  });

  it('refuses text that is not well-formed Unicode, in values and in keys', () => {
    const lone = 'host-\ud800.example.com';
    const inValue = v(schema, cmdb, base({ attributes: { deviceName: lone } }));
    expect(inValue.ok).toBe(false);
    expect(inValue.problems[0]?.message).toMatch(/unpaired UTF-16 surrogate/);
    const inKey = v(schema, cmdb, base({ attributes: { 'cloud.tags': { ['k\udc00']: 'v' } } }));
    expect(inKey.problems[0]?.message).toMatch(/object key: text contains an unpaired/);
    const inEnvelope = v(schema, cmdb, base({ observationId: 'o\ud800' }));
    expect(inEnvelope.ok).toBe(false);
    // A properly paired surrogate (an emoji) is ordinary text.
    const paired = v(schema, cmdb, base({ attributes: { deviceName: 'host-\u{1F600}' } }));
    expect(paired.problems.some((p) => /surrogate/.test(p.message))).toBe(false);
  });

  it('uses one strict artifact contract in both places', () => {
    const bad = v(
      schema,
      cmdb,
      base({
        attributes: {
          deviceName: 'a',
          subsystem: 'b',
          scannerReport: {
            sha256: 'a'.repeat(64),
            mediaType: 'application/json',
            bytes: 1,
            uri: 42,
          },
        },
      }),
    );
    expect(bad.problems[0]?.message).toMatch(/artifact\.uri/);
    const badTop = v(
      schema,
      cmdb,
      base({ artifacts: [{ sha256: 'a'.repeat(64), mediaType: '', bytes: 1 }] }),
    );
    expect(badTop.problems[0]?.path).toBe('artifacts[0].mediaType');
  });

  it('records receivedAt and the registry version', () => {
    // Received after it was observed (15:31:20Z): 16:40+01:00 is 15:40Z.
    const r = v(schema, { ...cmdb, registryVersion: 'v7' }, base(), {
      receivedAt: '2026-09-07T16:40:00+01:00',
      schemaRevision: 'rev-9',
    });
    expect(r.observation?.receivedAt).toBe('2026-09-07T15:40:00.000000000Z');
    expect(r.observation?.sourceRegistryVersion).toBe('v7');
    expect(
      v(schema, cmdb, base(), { receivedAt: 'nope', schemaRevision: 'x' }).problems[0]?.path,
    ).toBe('(context)');
  });

  it('accepts a full-width observation under the whole-observation cap', () => {
    const s = compileSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'x', label: 'x' }],
      identifierTypes: [{ name: 'h', label: 'h', strength: 'weak', namespace: { kind: 'global' } }],
      fields: Array.from({ length: 250 }, (_, i) => ({
        name: `f${i}`,
        label: `f${i}`,
        type: 'string',
      })),
    });
    const attributes = Object.fromEntries(
      Array.from({ length: 250 }, (_, i) => [`f${i}`, 'v'.repeat(1000)]),
    );
    const r = v(s, cmdb, {
      sourceId: 'example-cmdb',
      observationId: 'o',
      observedAt: '2026-09-07T00:00:00Z',
      assetType: 'x',
      attributes,
    });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r.observation).length).toBeLessThan(MAX_OBSERVATION_BYTES);
  });
});

describe('validateObservation: namespace order, stored forms and nesting', () => {
  const mini = (identifierTypes: unknown[], fields: unknown[] = []) =>
    compileSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'x', label: 'x' }],
      identifierTypes,
      fields,
    });
  const envelope = (extra: Record<string, unknown>) => ({
    sourceId: 'example-cmdb',
    observationId: 'o',
    observedAt: '2026-09-07T00:00:00Z',
    assetType: 'x',
    ...extra,
  });

  it('resolves namespaces in dependency order, not collector order', () => {
    const s = mini([
      { name: 'native', label: 'n', strength: 'strong', namespace: { kind: 'source' } },
      {
        name: 'serial',
        label: 's',
        strength: 'strong',
        namespace: { kind: 'field', field: 'native' },
      },
    ]);
    const first = v(s, cmdb, envelope({ identifiers: { serial: 'abc', native: '123' } }));
    const second = v(s, cmdb, envelope({ identifiers: { native: '123', serial: 'abc' } }));
    const ns = (r: typeof first) =>
      r.observation!.identifiers.find((i) => i.type === 'serial')!.namespace;
    expect(ns(first)).toBe('id:native#src:example-cmdb#123');
    expect(ns(second)).toBe(ns(first));
  });

  it('identifier-backed and attribute-backed namespaces cannot collide', () => {
    const byIdent = mini([
      { name: 'native', label: 'n', strength: 'strong', namespace: { kind: 'source' } },
      {
        name: 'serial',
        label: 's',
        strength: 'strong',
        namespace: { kind: 'field', field: 'native' },
      },
    ]);
    const byAttr = mini(
      [
        {
          name: 'serial',
          label: 's',
          strength: 'strong',
          namespace: { kind: 'field', field: 'native' },
        },
      ],
      [{ name: 'native', label: 'n', type: 'string' }],
    );
    const a = v(
      byIdent,
      cmdb,
      envelope({ identifiers: { native: '123', serial: 'z' } }),
    ).observation!;
    const b = v(
      byAttr,
      cmdb,
      envelope({ identifiers: { serial: 'z' }, attributes: { native: 'src:example-cmdb#123' } }),
    ).observation!;
    expect(a.identifiers.find((i) => i.type === 'serial')!.namespace).not.toBe(
      b.identifiers.find((i) => i.type === 'serial')!.namespace,
    );
  });

  it('stores timestamps fixed-width so they sort as bytes', () => {
    const at = (t: string) => v(schema, cmdb, base({ observedAt: t })).observation!.observedAt;
    const list = [
      at('2026-09-07T00:00:00.11Z'),
      at('2026-09-07T00:00:00.1Z'),
      at('2026-09-07T00:00:00Z'),
      at('2026-09-07T00:00:01Z'),
    ];
    expect([...list].sort()).toEqual([list[2], list[1], list[0], list[3]]);
    expect(list.every((t) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/.test(t))).toBe(true);
  });

  it('normalizes list entries by their item type', () => {
    const s = mini(
      [{ name: 'h', label: 'h', strength: 'weak', namespace: { kind: 'global' } }],
      [
        { name: 'when', label: 'w', type: 'list', items: 'datetime' },
        { name: 'hosts', label: 'h', type: 'list', items: 'hostname' },
      ],
    );
    const r = v(
      s,
      cmdb,
      envelope({
        attributes: { when: ['2026-01-01T10:00:00+02:00'], hosts: ['Host.Example.COM.'] },
      }),
    );
    expect(r.problems).toEqual([]);
    expect(r.observation?.attributes.when).toEqual(['2026-01-01T08:00:00.000000000Z']);
    expect(r.observation?.attributes.hosts).toEqual(['host.example.com']);
  });

  it('re-measures values after normalization', () => {
    const s = mini(
      [{ name: 'h', label: 'h', strength: 'weak', namespace: { kind: 'global' } }],
      [{ name: 'note', label: 'n', type: 'string', normalization: 'lowercase' }],
    );
    // 'İ' is 2 bytes; lowercased it becomes 'i̇' (3 bytes). 400 of them: 802 raw, 1202 stored.
    const r = v(s, cmdb, envelope({ attributes: { note: 'İ'.repeat(400) } }));
    expect(r.problems[0]?.message).toMatch(/after normalization/);
  });

  it('bounds attribute-derived namespaces', () => {
    const s = mini(
      [
        {
          name: 'serial',
          label: 's',
          strength: 'strong',
          namespace: { kind: 'field', field: 'vendor' },
        },
      ],
      [{ name: 'vendor', label: 'v', type: 'string' }],
    );
    const r = v(
      s,
      cmdb,
      envelope({ identifiers: { serial: 'x' }, attributes: { vendor: 'v'.repeat(300) } }),
    );
    expect(r.problems[0]?.message).toMatch(/too long to serve as a namespace/);
  });

  it('requires a registry version on the registration', () => {
    const r = v(schema, { ...cmdb, registryVersion: '' }, base());
    expect(r.problems.map((p) => p.path)).toContain('(context)');
  });

  it('applies the documented nesting limit to values, with the envelope on top', () => {
    let seven: unknown = 'leaf';
    for (let i = 0; i < 7; i++) seven = { a: seven };
    const ok = v(
      schema,
      cmdb,
      base({ attributes: { deviceName: 'a', subsystem: 'b', 'cloud.tags': seven } }),
    );
    // cloud.tags does not apply to virtual-system; use a cloud-resource instead.
    expect(ok.problems.map((p) => p.path)).toEqual(['attributes.cloud.tags']);
    const cloud = v(
      schema,
      { ...cmdb, sourceId: 'example-cloud-crawler' },
      {
        sourceId: 'example-cloud-crawler',
        observationId: 'o',
        observedAt: '2026-09-07T00:00:00Z',
        assetType: 'cloud-resource',
        attributes: { 'cloud.tags': seven },
      },
    );
    expect(cloud.problems).toEqual([]);
    let nine: unknown = 'leaf';
    for (let i = 0; i < 9; i++) nine = { a: nine };
    const tooDeep = v(
      schema,
      { ...cmdb, sourceId: 'example-cloud-crawler' },
      {
        sourceId: 'example-cloud-crawler',
        observationId: 'o',
        observedAt: '2026-09-07T00:00:00Z',
        assetType: 'cloud-resource',
        attributes: { 'cloud.tags': nine },
      },
    );
    expect(tooDeep.problems[0]?.message).toMatch(/nested deeper than 8/);
  });
});

describe('validateObservation: timestamps and calendar dates', () => {
  it('rejects timestamps whose UTC year leaves four digits', () => {
    expect(
      v(schema, cmdb, base({ observedAt: '9999-12-31T23:59:59-01:00' })).problems[0]?.path,
    ).toBe('observedAt');
    expect(
      v(schema, cmdb, base({ observedAt: '0001-01-01T00:00:00+01:00' })).problems[0]?.path,
    ).toBe('observedAt');
    // The last valid instant, received at that same instant: the 5-minute limit falls past
    // year 9999, where no valid timestamp reaches it.
    expect(
      v(schema, cmdb, base({ observedAt: '9999-12-31T22:59:59-01:00' }), {
        receivedAt: '9999-12-31T23:59:59Z',
        schemaRevision: 'rev-1',
      }).ok,
    ).toBe(true);
  });
  it('rejects impossible calendar dates in datetime attributes instead of correcting them', () => {
    const r = v(
      schema,
      cmdb,
      base({
        attributes: { deviceName: 'a', subsystem: 'b', firstSeenBySource: '2026-02-30T12:00:00Z' },
      }),
    );
    expect(r.problems[0]?.path).toBe('attributes.firstSeenBySource');
    const r2 = v(
      schema,
      cmdb,
      base({ attributes: { deviceName: 'a', subsystem: 'b', lastPatched: '2026-02-30' } }),
    );
    expect(r2.problems[0]?.path).toBe('attributes.lastPatched');
  });
  it('rejects impossible datetime defaults at schema compile', () => {
    const problems = validateSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'x', label: 'x' }],
      identifierTypes: [{ name: 'h', label: 'h', strength: 'weak', namespace: { kind: 'global' } }],
      fields: [{ name: 'f', label: 'f', type: 'datetime', default: '2026-02-30T12:00:00Z' }],
    });
    expect(problems[0]?.path).toBe('fields[0].default');
  });
});

describe('validateObservation: numbers must be stored exactly', () => {
  const s = compileSchema({
    schemaVersion: '1.0',
    assetTypes: [{ name: 'x', label: 'x' }],
    identifierTypes: [{ name: 'h', label: 'h', strength: 'weak', namespace: { kind: 'global' } }],
    fields: [
      { name: 'n', label: 'n', type: 'number' },
      { name: 'i', label: 'i', type: 'integer' },
      { name: 'ns', label: 'ns', type: 'list', items: 'number' },
      { name: 'o', label: 'o', type: 'object' },
      { name: 'report', label: 'r', type: 'artifact' },
      { name: 'atLeastOne', label: 'a', type: 'number', validation: { minimum: 1 } },
    ],
  });
  const ref = (bytes: string) =>
    `{"sha256":"${'a'.repeat(64)}","mediaType":"application/json","bytes":${bytes}}`;
  // Literal JSON, parsed exactly as the API parses a request body.
  const run = (part: string) =>
    v(
      s,
      cmdb,
      JSON.parse(
        `{"sourceId":"example-cmdb","observationId":"o","observedAt":"2026-09-07T00:00:00Z","assetType":"x",${part}}`,
      ),
    );
  const places = [
    { at: 'attributes.n', part: (l: string) => `"attributes":{"n":${l}}` },
    { at: 'attributes.i', part: (l: string) => `"attributes":{"i":${l}}` },
    { at: 'attributes.ns', part: (l: string) => `"attributes":{"ns":[1,${l}]}` },
    { at: 'attributes.o', part: (l: string) => `"attributes":{"o":{"a":[{"b":${l}}]}}` },
    { at: 'attributes.report', part: (l: string) => `"attributes":{"report":${ref(l)}}` },
    { at: 'artifacts[0].bytes', part: (l: string) => `"artifacts":[${ref(l)}]` },
  ];
  type Outcome = 'ok' | 'unstorable' | 'rule';
  // [literal, outcome at each place, in the order above]. 'rule': refused by the place's own
  // rule (an integer, a byte count of at least zero), never as unstorable.
  const cases: [string, Outcome[]][] = [
    ['9007199254740991', ['ok', 'ok', 'ok', 'ok', 'ok', 'ok']],
    ['-9007199254740991', ['ok', 'ok', 'ok', 'ok', 'rule', 'rule']],
    ['9007199254740990', ['ok', 'ok', 'ok', 'ok', 'ok', 'ok']],
    ['-9007199254740990', ['ok', 'ok', 'ok', 'ok', 'rule', 'rule']],
    ['9007199254740992', Array(6).fill('unstorable')],
    ['-9007199254740992', Array(6).fill('unstorable')],
    ['1e-130', ['ok', 'rule', 'ok', 'ok', 'rule', 'rule']],
    ['-1e-130', ['ok', 'rule', 'ok', 'ok', 'rule', 'rule']],
    ['1e-131', Array(6).fill('unstorable')],
    ['-1e-131', Array(6).fill('unstorable')],
    // Parses as zero, and is stored as zero.
    ['1e-400', ['ok', 'ok', 'ok', 'ok', 'ok', 'ok']],
    // Parses as Infinity: the same message as any other unstorable number, everywhere.
    ['1e400', Array(6).fill('unstorable')],
    ['-1e400', Array(6).fill('unstorable')],
  ];

  it('refuses a number that cannot be stored exactly where it is, at every place a number can be', () => {
    for (const [literal, outcomes] of cases) {
      places.forEach(({ at, part }, i) => {
        const label = `${literal} at ${at}`;
        const r = run(part(literal));
        if (outcomes[i] === 'ok') {
          expect(r.problems, label).toEqual([]);
          return;
        }
        expect(
          r.problems.map((p) => p.path),
          label,
        ).toEqual([at]);
        if (outcomes[i] === 'unstorable')
          expect(r.problems[0]?.message, label).toBe(UNSTORABLE_NUMBER_MESSAGE);
        else expect(r.problems[0]?.message, label).not.toBe(UNSTORABLE_NUMBER_MESSAGE);
      });
    }
    // Stored as given: the largest exact integer, and the smallest magnitude.
    expect(run(places[0]!.part('9007199254740991')).observation?.attributes.n).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(run(places[0]!.part('1e-130')).observation?.attributes.n).toBe(1e-130);
    expect(run(places[0]!.part('1e-400')).observation?.attributes.n).toBe(0);
    // 1e-130 is storable, and refused by the field's own minimum.
    expect(run('"attributes":{"atLeastOne":1e-130}').problems).toEqual([
      { path: 'attributes.atLeastOne', message: "is below the field's minimum" },
    ]);
  });

  it('reports an unstorable number at its field, beside the other problems, never as the whole envelope', () => {
    const r = run('"attributes":{"n":1e-131,"i":"many","o":{"deep":[9007199254740993]}}');
    expect(r.problems).toEqual([
      { path: 'attributes.n', message: UNSTORABLE_NUMBER_MESSAGE },
      { path: 'attributes.i', message: 'expected an integer' },
      { path: 'attributes.o', message: UNSTORABLE_NUMBER_MESSAGE },
    ]);
    // What JSON.parse makes of a literal too large for a double: refused the same way.
    expect(run('"attributes":{"n":1e400}').problems).toEqual([
      { path: 'attributes.n', message: UNSTORABLE_NUMBER_MESSAGE },
    ]);
  });

  it('keeps the wrong-type message for an infinite number where no number would do', () => {
    // A member that holds text: no advice to send a number that can be stored.
    const at = JSON.parse(
      '{"sourceId":"example-cmdb","observationId":"o","observedAt":1e400,"assetType":"x"}',
    ) as unknown;
    expect(v(s, cmdb, at).problems).toEqual([{ path: 'observedAt', message: 'expected a string' }]);
    expect(run('"collectorId":-1e400').problems).toEqual([
      { path: 'collectorId', message: 'expected a string' },
    ]);
    expect(run('"identifiers":{"h":1e400}').problems).toEqual([
      { path: 'identifiers.h', message: 'expected a string' },
    ]);
  });
});

describe('validateObservation: messages name the rule, never its settings or the value', () => {
  // Every setting and every reported value carries a canary; none may come back in a message.
  const s = compileSchema({
    schemaVersion: '1.0',
    assetTypes: [{ name: 'x', label: 'x' }],
    identifierTypes: [
      {
        name: 'tagged',
        label: 't',
        strength: 'weak',
        namespace: { kind: 'global' },
        pattern: '^SETCANARYPATTERN[0-9]+$',
      },
      {
        name: 'host',
        label: 'h',
        strength: 'weak',
        namespace: { kind: 'global' },
        normalization: 'hostname',
      },
      {
        name: 'addr',
        label: 'a',
        strength: 'weak',
        namespace: { kind: 'global' },
        normalization: 'ip',
      },
      {
        name: 'scoped',
        label: 's',
        strength: 'weak',
        namespace: { kind: 'field', field: 'setcanaryVendor' },
      },
    ],
    fields: [
      { name: 'setcanaryVendor', label: 'v', type: 'string' },
      {
        name: 'kind',
        label: 'k',
        type: 'enum',
        allowedValues: ['setcanary-allowed-one', 'setcanary-allowed-two'],
      },
      {
        name: 'kinds',
        label: 'k',
        type: 'list',
        items: 'enum',
        allowedValues: ['setcanary-allowed-one'],
      },
      {
        name: 'code',
        label: 'c',
        type: 'string',
        normalization: 'lowercase',
        validation: { pattern: '^SETCANARYPATTERN$', minLength: 13, maxLength: 17 },
      },
      { name: 'short', label: 's', type: 'string', validation: { maxLength: 3 } },
      { name: 'long', label: 'l', type: 'string', validation: { minLength: 977 } },
      {
        name: 'size',
        label: 's',
        type: 'number',
        validation: { minimum: 7777.25, maximum: 8888.75 },
      },
      { name: 'count', label: 'c', type: 'integer', validation: { minimum: 7777 } },
      { name: 'day', label: 'd', type: 'date' },
      { name: 'when', label: 'w', type: 'datetime' },
      { name: 'mail', label: 'm', type: 'email' },
      { name: 'site', label: 's', type: 'uri' },
      { name: 'ip', label: 'i', type: 'ipAddress' },
      { name: 'machine', label: 'm', type: 'hostname' },
    ],
  });
  const CANARY = 'Value-Canary-7Qx';
  const lower = CANARY.toLowerCase();

  it('for attributes, identifiers (raw and normalized) and scope', () => {
    const r = v(s, cmdb, {
      sourceId: 'example-cmdb',
      observationId: 'o',
      observedAt: '2026-09-07T00:00:00Z',
      assetType: 'x',
      identifiers: {
        tagged: CANARY,
        host: ` ${CANARY} Bad! `,
        addr: ` ${CANARY} `,
        scoped: CANARY,
        [`unknown-${lower}`]: CANARY,
      },
      attributes: {
        kind: CANARY,
        kinds: [CANARY],
        code: `${CANARY}-AAAA`,
        short: `${CANARY}`,
        long: CANARY,
        size: 9999.5,
        count: 3,
        day: `${CANARY}-02-30`,
        when: CANARY,
        mail: CANARY,
        site: CANARY,
        ip: CANARY,
        machine: `${CANARY} Bad!`,
      },
      scope: [`canary${CANARY.replace(/-/g, '')}`, 'kind'],
    });
    expect(r.problems).toEqual([
      { path: 'attributes.kind', message: 'is not one of the allowed values' },
      { path: 'attributes.kinds', message: 'entry 0: is not one of the allowed values' },
      { path: 'attributes.code', message: "is longer than the field's maximum length" },
      { path: 'attributes.short', message: "is longer than the field's maximum length" },
      { path: 'attributes.long', message: "is shorter than the field's minimum length" },
      { path: 'attributes.size', message: "is above the field's maximum" },
      { path: 'attributes.count', message: "is below the field's minimum" },
      { path: 'attributes.day', message: 'is not a valid date (YYYY-MM-DD)' },
      { path: 'attributes.when', message: 'is not a valid RFC 3339 timestamp' },
      { path: 'attributes.mail', message: 'is not an email address' },
      { path: 'attributes.site', message: 'is not a URI' },
      { path: 'attributes.ip', message: 'is not an IPv4 or IPv6 address' },
      { path: 'attributes.machine', message: 'is not a valid hostname' },
      { path: 'identifiers.tagged', message: "does not match the identifier type's pattern" },
      { path: 'identifiers.host', message: 'is not a valid hostname' },
      { path: 'identifiers.addr', message: 'is not an IPv4 or IPv6 address' },
      { path: `identifiers.unknown-${lower}`, message: 'unknown identifier type' },
      {
        path: 'identifiers.scoped',
        message: 'is namespaced by a field or identifier this observation does not supply',
      },
      { path: 'scope[0]', message: 'unknown field' },
    ]);
    // A pattern refusal after normalization (lowercase), on its own.
    const pattern = v(s, cmdb, {
      sourceId: 'example-cmdb',
      observationId: 'o',
      observedAt: '2026-09-07T00:00:00Z',
      assetType: 'x',
      attributes: { code: 'SETCANARYPATTERN' },
    });
    expect(pattern.problems).toEqual([
      { path: 'attributes.code', message: "does not match the field's pattern" },
    ]);
    const messages = [...r.problems, ...pattern.problems].map((p) => p.message).join('\n');
    // No value, raw or normalized; no allowed value, pattern or bound.
    expect(messages.toLowerCase()).not.toContain(lower);
    expect(messages.toLowerCase()).not.toContain('setcanary');
    for (const bound of ['7777', '8888', '9999', '13', '17', '977'])
      expect(messages, bound).not.toContain(bound);
  });

  it('for the asset type, the source and the envelope', () => {
    const r = v(
      s,
      { ...cmdb, sourceId: 'other', allowedAssetTypes: ['x'] },
      {
        sourceId: 'example-cmdb',
        observationId: 'o',
        observedAt: `${CANARY}T00:00:00Z`,
        assetType: `unknown-${lower}`,
      },
    );
    expect(r.problems).toEqual([
      {
        path: 'sourceId',
        message: 'observation names another source than the one it was submitted for',
      },
      { path: 'observedAt', message: 'is not an RFC 3339 timestamp with a real calendar date' },
      { path: 'assetType', message: 'unknown asset type' },
    ]);
    expect(JSON.stringify(r.problems).toLowerCase()).not.toContain(lower);
  });

  // Member and key names are the caller's text too: none may come back, in a message or a path.
  const KEY = 'MemberCanary9Zq';
  const ref = { sha256: 'a'.repeat(64), mediaType: 'application/json', bytes: 1 };
  const obs = (more: Record<string, unknown>) =>
    v(s, cmdb, {
      sourceId: 'example-cmdb',
      observationId: 'o',
      observedAt: '2026-09-07T00:00:00Z',
      assetType: 'x',
      ...more,
    });
  const S2 = compileSchema({
    ...s.document,
    fields: [...s.document.fields, { name: 'report', label: 'r', type: 'artifact' }],
  });
  const noCanary = (problems: unknown) =>
    expect(JSON.stringify(problems).toLowerCase()).not.toContain(KEY.toLowerCase());

  it('for an unknown member of an artifact-typed attribute: at the attribute, unnamed', () => {
    const r = v(S2, cmdb, {
      sourceId: 'example-cmdb',
      observationId: 'o',
      observedAt: '2026-09-07T00:00:00Z',
      assetType: 'x',
      attributes: { report: { ...ref, [KEY]: 'x' } },
    });
    expect(r.problems).toEqual([
      {
        path: 'attributes.report',
        message: 'artifact: has a member that is not part of the format',
      },
    ]);
    noCanary(r.problems);
  });

  it("for an unknown member of the envelope's artifacts: at the artifact, unnamed", () => {
    const r = obs({ artifacts: [ref, { ...ref, [KEY]: 'x' }] });
    expect(r.problems).toEqual([
      { path: 'artifacts[1]', message: 'has a member that is not part of the format' },
    ]);
    noCanary(r.problems);
  });

  it('for an unknown member of the envelope: at the envelope, unnamed', () => {
    const r = obs({ [KEY]: 1, [`${KEY}Two`]: 2 });
    expect(r.problems).toEqual([
      { path: '(envelope)', message: 'has a member that is not part of the format' },
    ]);
    noCanary(r.problems);
  });

  it('for a key of attributes or identifiers that is not a well-formed name: at its parent, unnamed', () => {
    const r = obs({
      attributes: { [`Bad ${KEY}`]: 1, [`${KEY}!`]: 2 },
      identifiers: { [`Bad ${KEY}`]: 'x' },
    });
    expect(r.problems).toEqual([
      { path: 'identifiers', message: 'has a key that is not a well-formed name' },
      { path: 'attributes', message: 'has a key that is not a well-formed name' },
    ]);
    noCanary(r.problems);
    // A well-formed key keeps its place: it names a field or identifier type.
    expect(obs({ identifiers: { tagged: 5 } }).problems).toEqual([
      { path: 'identifiers.tagged', message: 'expected a string' },
    ]);
  });

  it('for a key past the 64-character limit, or a reserved name: at its parent, unnamed', () => {
    // Each fits the name pattern; only the whole naming rule tells it from a field or type name.
    const field = `a${KEY}`.padEnd(65, 'x');
    const type = `a${KEY.toLowerCase()}`.padEnd(65, 'x');
    const r = obs({
      attributes: { [field]: 1, toString: 2, [`a${KEY}.valueOf`]: 3 },
      identifiers: { [type]: 'x' },
    });
    expect(r.problems).toEqual([
      { path: 'attributes', message: 'has a key that is not a well-formed name' },
      { path: 'identifiers', message: 'has a key that is not a well-formed name' },
    ]);
    noCanary(r.problems);
    // Where the envelope's own format refuses the member's value, the same: the key is what is
    // reported, since a problem with the value would describe a value the path does not name.
    const empty = obs({ identifiers: { [type]: '' } });
    expect(empty.problems).toEqual([
      { path: 'identifiers', message: 'has a key that is not a well-formed name' },
    ]);
    noCanary(empty.problems);
    // At 64 characters a name is well-formed, and names the place.
    const at64 = `a${KEY}`.padEnd(64, 'x');
    expect(obs({ attributes: { [at64]: 1 } }).problems).toEqual([
      { path: `attributes.${at64}`, message: 'unknown field' },
    ]);
  });

  it('for an attribute reported but not in scope: at the attribute, and the message names nothing', () => {
    const r = obs({ attributes: { setcanaryVendor: 'acme' }, scope: ['kind'] });
    expect(r.problems).toEqual([
      {
        path: 'attributes.setcanaryVendor',
        message: 'is reported but not in scope; add it to scope or drop it',
      },
    ]);
  });

  it("for the envelope's own rules: fixed text, never a pattern or a value", () => {
    const r = obs({
      sourceId: `Not An Id ${KEY}`,
      observationMode: KEY,
      artifacts: [{ ...ref, sha256: KEY, bytes: -1, kind: '' }],
    });
    expect(r.problems).toEqual([
      { path: 'sourceId', message: 'is not in the required format' },
      { path: 'observationMode', message: 'is not one of the allowed values' },
      { path: 'artifacts[0].kind', message: 'is empty' },
      { path: 'artifacts[0].sha256', message: 'sha256 must be 64 lowercase hex characters' },
      { path: 'artifacts[0].bytes', message: 'must be at least 0' },
    ]);
    noCanary(r.problems);
    expect(JSON.stringify(r.problems)).not.toContain('^[a-z]');
  });
});

describe('validateObservation: a refused or unknown asset type stops validation', () => {
  // Invalid attributes, identifiers and scope, none of which may be reported beside the type.
  const rest = {
    identifiers: { hostname: 'bad name', 'unknown-type': 'x', 'vm-id': 'abc' },
    attributes: {
      cpuCount: 'many',
      nonexistentField: 1,
      environment: 'bogus',
      'cloud.tags': 1e-131,
    },
    scope: ['nonexistentField', 'cpuCount'],
  };

  it('reports only the asset type problem for an unknown and for a disallowed type', () => {
    expect(v(schema, cmdb, base({ ...rest, assetType: 'no-such-type' })).problems).toEqual([
      { path: 'assetType', message: 'unknown asset type' },
    ]);
    expect(
      v(schema, { ...cmdb, allowedAssetTypes: ['cloud-resource'] }, base(rest)).problems,
    ).toEqual([
      { path: 'assetType', message: 'this source is not registered to report this asset type' },
    ]);
    // The same observation for a type it may report has all of them.
    expect(v(schema, cmdb, base(rest)).problems.length).toBeGreaterThan(5);
  });

  it('reports only the asset type problem when attributes, identifiers and scope are malformed too', () => {
    // Not merely invalid for the schema: each member has the wrong shape, which the envelope's
    // own format refuses. The asset type is checked first, so none of it is reported.
    const malformed = {
      identifiers: { hostname: 5, 'Not A Type': 'x' },
      attributes: { 'Not A Field': 1 },
      scope: 'not-a-list',
    };
    expect(v(schema, cmdb, base({ ...malformed, assetType: 'no-such-type' })).problems).toEqual([
      { path: 'assetType', message: 'unknown asset type' },
    ]);
    expect(
      v(schema, { ...cmdb, allowedAssetTypes: ['cloud-resource'] }, base(malformed)).problems,
    ).toEqual([
      { path: 'assetType', message: 'this source is not registered to report this asset type' },
    ]);
    // A malformed member of the envelope itself is still reported, and still none of those.
    expect(
      v(schema, cmdb, base({ ...malformed, assetType: 'no-such-type', observationId: '' }))
        .problems,
    ).toEqual([{ path: 'observationId', message: 'is not in the required format' }]);
    // For a type the source may report, every member's shape is reported in one round.
    expect(
      v(schema, cmdb, base({ ...malformed, observationId: '' })).problems.map((p) => p.path),
    ).toEqual(['observationId', 'scope', 'identifiers.hostname', 'identifiers', 'attributes']);
  });

  it('reports only the asset type problem when attributes, identifiers or scope would fail the nesting walk', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 50; i++) deep = { a: deep };
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const members of [
      { attributes: { prototype: {} } },
      { attributes: JSON.parse('{"__proto__":{"polluted":true}}') as unknown },
      { attributes: { 'cloud.tags': deep } },
      { attributes: { ['k\udc00']: 1 } },
      { identifiers: { constructor: 'x' } },
      { scope: [cycle] },
    ]) {
      const label = Object.keys(members)[0];
      expect(
        v(schema, cmdb, base({ ...members, assetType: 'no-such-type' })).problems,
        label,
      ).toEqual([{ path: 'assetType', message: 'unknown asset type' }]);
      expect(
        v(schema, { ...cmdb, allowedAssetTypes: ['cloud-resource'] }, base(members)).problems,
        label,
      ).toEqual([
        { path: 'assetType', message: 'this source is not registered to report this asset type' },
      ]);
    }
  });

  it('walks those members once the type is allowed, and reports at the member in fixed text', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const attributes = JSON.parse(`{"cloud.tags":{"${key}":1}}`) as unknown;
      expect(v(schema, cmdb, base({ attributes })).problems, key).toEqual([
        { path: 'attributes', message: FORBIDDEN_KEY_MESSAGE },
      ]);
    }
    // With the envelope's other members malformed too, both, in one round.
    expect(
      v(schema, cmdb, base({ observationId: '', identifiers: { prototype: 'x' } })).problems,
    ).toEqual([
      { path: 'observationId', message: 'is not in the required format' },
      { path: 'identifiers', message: FORBIDDEN_KEY_MESSAGE },
    ]);
  });

  it('keeps only what was found before the asset type: source, times and context', () => {
    const r = v(
      schema,
      { ...cmdb, enabled: false },
      base({ ...rest, assetType: 'no-such-type', observedAt: '2026-02-30T00:00:00Z' }),
    );
    expect(r.problems.map((p) => p.path)).toEqual(['sourceId', 'observedAt', 'assetType']);
  });
});

describe('validateObservation: observedAt at most 5 minutes after receipt', () => {
  const at = (observedAt: string, receivedAt: string) =>
    v(schema, cmdb, base({ observedAt }), { receivedAt, schemaRevision: 'rev-1' });
  const AHEAD = {
    path: 'observedAt',
    message: "is more than 5 minutes after the request was received; check the collector's clock",
  };

  it('accepts exactly 5 minutes ahead, and refuses one nanosecond more, offsets included', () => {
    expect(at('2026-09-07T16:05:00Z', '2026-09-07T16:00:00Z').problems).toEqual([]);
    expect(at('2026-09-07T17:05:00+01:00', '2026-09-07T16:00:00Z').problems).toEqual([]);
    expect(at('2026-09-07T17:05:00.000000001+01:00', '2026-09-07T16:00:00Z').problems).toEqual([
      AHEAD,
    ]);
    // At the precision Muster keeps, with a receipt time that has a fraction of its own.
    expect(at('2026-09-07T16:05:00.123456789Z', '2026-09-07T15:00:00.123456789-01:00').ok).toBe(
      true,
    );
    expect(at('2026-09-07T16:05:00.12345679Z', '2026-09-07T16:00:00.123456789Z').problems).toEqual([
      AHEAD,
    ]);
    expect(at('2026-09-08T16:00:00Z', '2026-09-07T16:00:00Z').problems).toEqual([AHEAD]);
  });

  it('has no lower bound: a ten-year-old observation is accepted', () => {
    expect(at('2016-09-07T16:00:00Z', '2026-09-07T16:00:00Z').problems).toEqual([]);
  });

  it('runs from the window start when one is given, and still stores receivedAt', () => {
    // Received by the function 2 seconds after the gateway received the request.
    const ctx = {
      receivedAt: '2026-09-07T16:00:02Z',
      observedAtWindowStart: '2026-09-07T16:00:00.000Z',
      schemaRevision: 'rev-1',
    };
    const ok = v(schema, cmdb, base({ observedAt: '2026-09-07T17:05:00+01:00' }), ctx);
    expect(ok.observation?.receivedAt).toBe('2026-09-07T16:00:02.000000000Z');
    expect(
      v(schema, cmdb, base({ observedAt: '2026-09-07T17:05:00.000000001+01:00' }), ctx).problems,
    ).toEqual([AHEAD]);
    expect(
      v(schema, cmdb, base(), { ...ctx, observedAtWindowStart: 'not a time' }).problems,
    ).toEqual([
      { path: '(context)', message: 'observedAtWindowStart is not an RFC 3339 timestamp' },
    ]);
  });
});

describe('validateObservation: object shapes and key encoding', () => {
  it('refuses non-plain objects and prototype-shaped keys', () => {
    const cloud = { ...cmdb, sourceId: 'example-cloud-crawler' };
    const mk = (tags: unknown) => ({
      sourceId: 'example-cloud-crawler',
      observationId: 'o',
      observedAt: '2026-09-07T00:00:00Z',
      assetType: 'cloud-resource',
      attributes: { 'cloud.tags': tags },
    });
    expect(v(schema, cloud, mk(new Set(['x']))).problems[0]?.message).toMatch(/plain/);
    expect(
      v(schema, cloud, mk(JSON.parse('{"__proto__":{"polluted":true}}'))).problems[0]?.message,
    ).toMatch(/not allowed/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('percent-encodes key components so namespaces cannot be ambiguous', () => {
    const s = compileSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'physical-system', label: 'P' }],
      identifierTypes: [
        {
          name: 'serial',
          label: 's',
          strength: 'strong',
          namespace: { kind: 'field', field: 'vendor' },
        },
      ],
      fields: [{ name: 'vendor', label: 'v', type: 'string' }],
    });
    const run = (vendor: string, serial: string) =>
      v(s, cmdb, {
        sourceId: 'example-cmdb',
        observationId: 'o',
        observedAt: '2026-09-07T00:00:00Z',
        assetType: 'physical-system',
        identifiers: { serial },
        attributes: { vendor },
      }).observation!.identifiers[0]!;
    const a = run('a#b', 'c');
    const b = run('a', 'b#c');
    expect(a.namespace).toBe('attr:vendor#a%23b');
    expect(b.namespace).toBe('attr:vendor#a');
    expect(`${a.namespace}#${a.normalized}`).not.toBe(`${b.namespace}#${b.normalized}`);
    expect(run('50%', 'x').namespace).toBe('attr:vendor#50%25');
  });
});

describe('validateObservation: identifier key length', () => {
  it('rejects identifiers whose fully encoded key would exceed the DynamoDB limit', () => {
    const s = compileSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'physical-system', label: 'P' }],
      identifierTypes: [
        {
          name: 'serial',
          label: 's',
          strength: 'strong',
          namespace: { kind: 'field', field: 'vendor' },
        },
      ],
      fields: [{ name: 'vendor', label: 'v', type: 'string' }],
    });
    const run = (vendor: string, serial: string) =>
      v(s, cmdb, {
        sourceId: 'example-cmdb',
        observationId: 'o',
        observedAt: '2026-09-07T00:00:00Z',
        assetType: 'physical-system',
        identifiers: { serial },
        attributes: { vendor },
      });
    const bad = run('#'.repeat(150), '#'.repeat(256));
    expect(bad.problems[0]?.message).toBe(
      'identifier key would be longer than 1024 bytes once encoded',
    );
    const ok = run('acme', 'x'.repeat(256));
    expect(ok.problems).toEqual([]);
    const ident = ok.observation!.identifiers[0]!;
    expect(Buffer.byteLength(identifierKey(ident), 'utf8')).toBeLessThanOrEqual(MAX_KEY_BYTES);
    expect(identifierKey(ident)).toBe('IDENT#serial#attr:vendor%23acme#' + 'x'.repeat(256));
  });
});

describe('storedIdentifierProblem (ADR-0018 section 5)', () => {
  it('accepts every identifier ingestion produced, including an identifier namespaced by another', () => {
    for (const name of [
      'valid/virtual-system-snapshot.json',
      'valid/cloud-resource-patch.json',
      'valid/network-device-with-scope.json',
    ]) {
      const raw = load(name) as { sourceId: string };
      const r = v(schema, { ...cmdb, sourceId: raw.sourceId }, raw);
      expect(r.problems, name).toEqual([]);
      const o = r.observation!;
      expect(storedIdentifierProblem(schema, o.sourceId, o.attributes, o.identifiers), name).toBe(
        undefined,
      );
    }
    // An identifier namespaced by another identifier whose value needs encoding.
    const sch = compileSchema({
      schemaVersion: '1.0',
      assetTypes: [{ name: 'virtual-system', label: 'VM' }],
      identifierTypes: [
        { name: 'native', label: 'n', strength: 'strong', namespace: { kind: 'source' } },
        {
          name: 'serial',
          label: 's',
          strength: 'strong',
          namespace: { kind: 'field', field: 'native' },
        },
      ],
      fields: [],
    });
    const r = v(
      sch,
      { ...cmdb, sourceId: 'src-b' },
      {
        sourceId: 'src-b',
        observationId: 'o',
        observedAt: '2026-09-07T00:00:00Z',
        assetType: 'virtual-system',
        identifiers: { serial: '456', native: '1#23' },
      },
    );
    expect(r.problems).toEqual([]);
    const o = r.observation!;
    expect(storedIdentifierProblem(sch, o.sourceId, o.attributes, o.identifiers)).toBe(undefined);
    const serial = o.identifiers.find((i) => i.type === 'serial')!;
    expect(serial.namespace).toBe('id:native#src:src-b#1%2323');
  });

  it('names the first identifier ingestion would not have produced', () => {
    const r = v(schema, cmdb, load('valid/virtual-system-snapshot.json'));
    const o = r.observation!;
    const check = (edit: (ids: typeof o.identifiers) => void, attrs = o.attributes) => {
      const ids = structuredClone(o.identifiers);
      edit(ids);
      return storedIdentifierProblem(schema, o.sourceId, attrs, ids);
    };
    const at = (ids: typeof o.identifiers, type: string) => ids.find((i) => i.type === type)!;
    expect(check((ids) => (at(ids, 'vm-id').namespace = 'attr:hypervisor#other'))).toMatch(
      /vm-id has a namespace/,
    );
    expect(check(() => {}, { ...o.attributes, hypervisor: 'moved' })).toMatch(
      /vm-id has a namespace/,
    );
    expect(check((ids) => (at(ids, 'source-native-id').namespace = 'src:other'))).toMatch(
      /source-native-id has a namespace/,
    );
    expect(check((ids) => (at(ids, 'fqdn').normalized = 'other.example.com'))).toMatch(
      /fqdn is not stored as its value normalized/,
    );
    expect(
      check((ids) => {
        at(ids, 'ipv4').value = 'x';
        at(ids, 'ipv4').normalized = 'x';
      }),
    ).toBe('identifier ipv4 is not an IPv4 or IPv6 address');
    expect(check((ids) => (at(ids, 'vm-id').type = 'nope'))).toMatch(/nope is not in its schema/);
  });

  it('gives the same failure apart: the stored type, the check it failed, and the message', () => {
    const r = v(schema, cmdb, load('valid/virtual-system-snapshot.json'));
    const o = r.observation!;
    const fault = (edit: (ids: typeof o.identifiers) => void, attrs = o.attributes) => {
      const ids = structuredClone(o.identifiers);
      edit(ids);
      const f = storedIdentifierFault(schema, o.sourceId, attrs, ids);
      expect(f?.message).toBe(storedIdentifierProblem(schema, o.sourceId, attrs, ids));
      return f && { type: f.type, rule: f.rule };
    };
    const at = (ids: typeof o.identifiers, type: string) => ids.find((i) => i.type === type)!;
    expect(fault(() => {})).toBeUndefined();
    expect(fault((ids) => (at(ids, 'vm-id').type = 'nope'))).toEqual({
      type: 'nope',
      rule: 'type',
    });
    expect(fault((ids) => (at(ids, 'fqdn').normalized = 'other.example.com'))).toEqual({
      type: 'fqdn',
      rule: 'normalized',
    });
    expect(
      fault((ids) => {
        at(ids, 'ipv4').value = 'x';
        at(ids, 'ipv4').normalized = 'x';
      }),
    ).toEqual({ type: 'ipv4', rule: 'format' });
    expect(fault(() => {}, { ...o.attributes, hypervisor: 'moved' })).toEqual({
      type: 'vm-id',
      rule: 'namespace',
    });
  });
});
