import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { observationEnvelopeJsonSchema } from '../src/observation/envelope.js';
import {
  MAX_OBSERVATION_BYTES,
  validateObservation,
  type SourceRegistration,
} from '../src/observation/validate.js';
import { compileSchema } from '../src/schema/compile.js';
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
};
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
    const r = validateObservation(schema, cmdb, load('valid/virtual-system-snapshot.json'));
    expect(r.problems).toEqual([]);
    const o = r.observation!;
    const byType = Object.fromEntries(o.identifiers.map((i) => [i.type, i]));
    expect(byType.fqdn?.normalized).toBe('synthetic-host-01.example.com');
    expect(byType.ipv4?.normalized).toBe('10.12.8.41');
    expect(byType['vm-id']?.namespace).toBe('hypervisor#example-hypervisor');
    expect(byType['source-native-id']?.namespace).toBe('example-cmdb');
    expect(byType['vm-id']?.strength).toBe('strong');
    expect(o.observationMode).toBe('snapshot');
    expect(o.schemaVersion).toBe('1.0');
    expect(o.scope).toContain('cpuCount');
    expect(o.scope).not.toContain('physicalLocation');
  });

  it('accepts a patch and a scoped snapshot with an explicit null', () => {
    const crawler = {
      ...cmdb,
      sourceId: 'example-cloud-crawler',
      defaultObservationMode: 'patch' as const,
    };
    const r1 = validateObservation(schema, crawler, load('valid/cloud-resource-patch.json'));
    expect(r1.problems).toEqual([]);
    expect(r1.observation?.scope.sort()).toEqual([
      'cloud.region',
      'cloud.tags',
      'deviceName',
      'managementUrl',
      'subsystem',
    ]);

    const snmp = { ...cmdb, sourceId: 'example-snmp-poller' };
    const r2 = validateObservation(schema, snmp, load('valid/network-device-with-scope.json'));
    expect(r2.problems).toEqual([]);
    expect(r2.observation?.attributes.physicalLocation).toBeNull();
    const mac = r2.observation?.identifiers.find((i) => i.type === 'mac');
    expect(mac?.normalized).toBe('00:1a:2b:3c:4d:5e');
    const serial = r2.observation?.identifiers.find((i) => i.type === 'serial-number');
    expect(serial?.namespace).toBe('vendor#example-networks');
    expect(serial?.normalized).toBe('fdo2345x1yz');
  });

  it('reports every problem in a bad observation', () => {
    const r = validateObservation(schema, cmdb, load('invalid/bad-values.json'));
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
    const r = validateObservation(schema, cmdb, load('invalid/wrong-shape.json'));
    expect(r.ok).toBe(false);
    expect(r.problems.map((p) => p.path)).toEqual(
      expect.arrayContaining(['sourceId', 'observationId', 'observedAt', 'attributes']),
    );
  });

  it('enforces source registration: identity, enabled, asset types, fields', () => {
    expect(
      validateObservation(schema, { ...cmdb, sourceId: 'other' }, base()).problems[0]?.message,
    ).toMatch(/submitted as 'other'/);
    expect(
      validateObservation(schema, { ...cmdb, enabled: false }, base()).problems[0]?.message,
    ).toMatch(/disabled/);
    expect(
      validateObservation(schema, { ...cmdb, allowedAssetTypes: ['cloud-resource'] }, base())
        .problems[0]?.path,
    ).toBe('assetType');
    const r = validateObservation(schema, { ...cmdb, allowedFields: ['deviceName'] }, base());
    expect(r.problems.map((p) => p.path)).toEqual(['attributes.subsystem']);
  });

  it('scope must be consistent with reported attributes', () => {
    const r = validateObservation(schema, cmdb, base({ scope: ['deviceName'] }));
    expect(r.problems[0]?.path).toBe('scope');
    expect(r.problems[0]?.message).toMatch(/subsystem/);
  });

  it('freezes scope from the source allowed fields in snapshot mode', () => {
    const r = validateObservation(
      schema,
      { ...cmdb, allowedFields: ['deviceName', 'subsystem', 'cloud.region'] },
      base(),
    );
    expect(r.ok).toBe(true);
    expect(r.observation?.scope.sort()).toEqual(['deviceName', 'subsystem']);
  });

  it('enforces value and identifier size limits', () => {
    const big = 'x'.repeat(1100);
    expect(
      validateObservation(schema, cmdb, base({ attributes: { deviceName: big } })).problems[0]
        ?.message,
    ).toMatch(/1024/);
    const longIndexed = 'y'.repeat(300);
    expect(
      validateObservation(schema, cmdb, base({ attributes: { subsystem: longIndexed } }))
        .problems[0]?.message,
    ).toMatch(/256 bytes/);
    expect(
      validateObservation(schema, cmdb, base({ identifiers: { hostname: 'h'.repeat(300) } }))
        .problems[0]?.message,
    ).toMatch(/256 bytes/);
  });

  it('requires namespacing fields to be present for field-namespaced identifiers', () => {
    const r = validateObservation(schema, cmdb, base({ identifiers: { 'vm-id': 'abc' } }));
    expect(r.problems[0]?.message).toMatch(/namespaced by 'hypervisor'/);
  });

  it('checks artifact references and datetime normalization', () => {
    const r = validateObservation(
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
    expect(r.observation?.observedAt).toBe('2026-09-07T13:31:20Z');
    const bad = validateObservation(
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

describe('validateObservation (review round)', () => {
  it('explicit scope entries must be permitted for the source', () => {
    const r = validateObservation(
      schema,
      { ...cmdb, allowedFields: ['deviceName'] },
      base({ scope: ['deviceName', 'subsystem'], attributes: { deviceName: 'a' } }),
    );
    expect(r.problems.map((p) => p.path)).toEqual(['scope[1]']);
    expect(r.problems[0]?.message).toMatch(/not registered to report field 'subsystem'/);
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
      validateObservation(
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
    expect(a.namespace).toBe('native#source-a#123');
    expect(b.namespace).toBe('native#source-b#123');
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
      validateObservation(s, cmdb, {
        sourceId: 'example-cmdb',
        observationId: 'o',
        observedAt: '2026-09-07T00:00:00Z',
        assetType: 'physical-system',
        identifiers: { serial: 'X1' },
        attributes: { vendor },
      });
    expect(run(' ACME ').observation?.identifiers[0]?.namespace).toBe('vendor#acme');
    expect(run('acme').observation?.identifiers[0]?.namespace).toBe('vendor#acme');
    expect(run('   ').problems[0]?.message).toMatch(/does not supply/);
  });

  it('rejects identifiers that are malformed after normalization', () => {
    for (const [type, value, message] of [
      ['ipv4', '999.1.1.1', /not an IPv4/],
      ['mac', 'garbage', /not a MAC/],
      ['hostname', 'bad name', /not a valid hostname/],
    ] as const) {
      const r = validateObservation(schema, cmdb, base({ identifiers: { [type]: value } }));
      expect(r.problems[0]?.path, type).toBe(`identifiers.${type}`);
      expect(r.problems[0]?.message, type).toMatch(message);
    }
  });

  it('rejects impossible calendar dates and preserves timestamp precision', () => {
    expect(
      validateObservation(schema, cmdb, base({ observedAt: '2026-02-30T12:00:00Z' })).problems[0]
        ?.path,
    ).toBe('observedAt');
    const r = validateObservation(
      schema,
      cmdb,
      base({ observedAt: '2026-09-07T15:31:20.0001+02:00' }),
    );
    expect(r.observation?.observedAt).toBe('2026-09-07T13:31:20.0001Z');
    const r2 = validateObservation(schema, cmdb, base({ observedAt: '2026-09-07T15:31:20.0002Z' }));
    expect(r2.observation?.observedAt).toBe('2026-09-07T15:31:20.0002Z');
    expect(r.observation!.observedAt < r2.observation!.observedAt).toBe(true);
  });

  it('stores normalized attribute values', () => {
    const r = validateObservation(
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
    expect(r.observation?.attributes.firstSeenBySource).toBe('2026-01-01T05:00:00Z');
    expect(r.observation?.attributes['network.interfaces']).toEqual(['eth0', 'eth1']);
  });

  it('measures sizes as stored: serialized strings, indexed objects, normalized identifiers', () => {
    const quotes = '"'.repeat(700);
    expect(
      validateObservation(schema, cmdb, base({ attributes: { deviceName: quotes } })).problems[0]
        ?.message,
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
    const r = validateObservation(s, cmdb, {
      sourceId: 'example-cmdb',
      observationId: 'o',
      observedAt: '2026-09-07T00:00:00Z',
      assetType: 'cloud-resource',
      attributes: { tags: bigTags },
    });
    expect(r.problems[0]?.message).toMatch(/256 bytes/);
    const dotted = 'İ'.repeat(120);
    const r2 = validateObservation(schema, cmdb, base({ identifiers: { hostname: dotted } }));
    expect(r2.problems[0]?.message).toMatch(/after normalization|not a valid hostname/);
  });

  it('refuses deep nesting and cycles without throwing', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 50; i++) deep = { a: deep };
    const r = validateObservation(schema, cmdb, base({ attributes: { 'cloud.tags': deep } }));
    expect(r.ok).toBe(false);
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() =>
      validateObservation(schema, cmdb, base({ attributes: { 'cloud.tags': cyc } })),
    ).not.toThrow();
  });

  it('uses one strict artifact contract in both places', () => {
    const bad = validateObservation(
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
    const badTop = validateObservation(
      schema,
      cmdb,
      base({ artifacts: [{ sha256: 'a'.repeat(64), mediaType: '', bytes: 1 }] }),
    );
    expect(badTop.problems[0]?.path).toBe('artifacts[0].mediaType');
  });

  it('records receivedAt and the registry version', () => {
    const r = validateObservation(schema, { ...cmdb, registryVersion: 'v7' }, base(), {
      receivedAt: '2026-09-07T15:40:00+01:00',
    });
    expect(r.observation?.receivedAt).toBe('2026-09-07T14:40:00Z');
    expect(r.observation?.sourceRegistryVersion).toBe('v7');
    expect(
      validateObservation(schema, cmdb, base(), { receivedAt: 'nope' }).problems[0]?.path,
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
    const r = validateObservation(s, cmdb, {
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
