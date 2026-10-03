import { describe, expect, it } from 'vitest';
import { loadConfig, parseConfig } from '../lib/config.js';

const valid = {
  environment: 'dev',
  namePrefix: 'muster',
  removalPolicy: 'destroy',
  encryption: { customerManagedKey: false },
  retention: {
    observationHotDays: 400,
    rawArchiveAfterDays: 90,
    auditHotDays: 400,
    exportExpiryDays: 7,
  },
  backups: { pointInTimeRecovery: true },
  logging: { retentionDays: 90 },
};

describe('deployment config', () => {
  it('accepts the example file', () => {
    const c = loadConfig('config/dev.example.json');
    expect(c.namePrefix).toBe('muster');
    expect(c.account).toBe('123456789012');
  });

  it('accepts a minimal config without account or region', () => {
    const c = parseConfig(valid);
    expect(c.account).toBeUndefined();
    expect(c.region).toBeUndefined();
  });

  it('rejects a bad name prefix', () => {
    expect(() => parseConfig({ ...valid, namePrefix: 'Bad Prefix' })).toThrow(/namePrefix/);
  });

  it('rejects an unknown removal policy', () => {
    expect(() => parseConfig({ ...valid, removalPolicy: 'keep' })).toThrow(/removalPolicy/);
  });

  it('rejects a non-integer retention', () => {
    expect(() =>
      parseConfig({ ...valid, retention: { ...valid.retention, observationHotDays: 0 } }),
    ).toThrow(/observationHotDays/);
  });

  it('accepts GovCloud region names', () => {
    expect(parseConfig({ ...valid, region: 'us-gov-west-1' }).region).toBe('us-gov-west-1');
  });

  it('validates the collector auth domain prefix', () => {
    expect(
      parseConfig({ ...valid, collectorAuthDomainPrefix: 'my-org-muster-auth' })
        .collectorAuthDomainPrefix,
    ).toBe('my-org-muster-auth');
    expect(() => parseConfig({ ...valid, collectorAuthDomainPrefix: 'Has_Caps' })).toThrow(
      /collectorAuthDomainPrefix/,
    );
    expect(() => parseConfig({ ...valid, collectorAuthDomainPrefix: 'my-aws-auth' })).toThrow(
      /collectorAuthDomainPrefix/,
    );
  });

  it('rejects a malformed account id', () => {
    expect(() => parseConfig({ ...valid, account: '12345' })).toThrow(/account/);
  });

  it('defaults the archive settings and validates them', () => {
    expect(parseConfig(valid).archive).toEqual({
      sweepIntervalMinutes: 60,
      sweepMaxItems: 5000,
      sweepTimeBudgetMinutes: 10,
      legacyConversion: false,
    });
    expect(() => parseConfig({ ...valid, archive: { sweepIntervalMinutes: 90 } })).toThrow(
      /sweepIntervalMinutes must be an integer from 5 to 60/,
    );
    expect(() => parseConfig({ ...valid, archive: { sweepTimeBudgetMinutes: 13 } })).toThrow(
      /sweepTimeBudgetMinutes/,
    );
    expect(() => parseConfig({ ...valid, archive: { legacyConversion: 'yes' } })).toThrow(
      /legacyConversion/,
    );
    // A run (budget plus measurement) must fit inside the interval.
    expect(() =>
      parseConfig({ ...valid, archive: { sweepIntervalMinutes: 5, sweepTimeBudgetMinutes: 4 } }),
    ).toThrow(/plus 3 minutes/);
    expect(
      parseConfig({ ...valid, archive: { sweepIntervalMinutes: 5, sweepTimeBudgetMinutes: 2 } })
        .archive.sweepTimeBudgetMinutes,
    ).toBe(2);
  });
});
