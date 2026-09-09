import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { observationEnvelopeJsonSchema } from '../src/observation/envelope.js';
import { validateObservation, type SourceRegistration } from '../src/observation/validate.js';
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
    expect(byType['vm-id']?.namespace).toBe('example-hypervisor');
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
    expect(serial?.namespace).toBe('example-networks');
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
    expect(r.observation?.observedAt).toBe('2026-09-07T13:31:20.000Z');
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
