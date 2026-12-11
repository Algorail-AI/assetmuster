import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  controlTableName,
  isLoopback,
  loadConfig,
  observationsStreamParameter,
  observationsTableName,
  parseConfig,
} from '../lib/config.js';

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

  it('accepts deployRepository as a git remote address and refuses anything else (INV-DEP1)', () => {
    for (const ok of [
      'https://github.com/example-org/muster.git',
      'ssh://git@git.example.com/example-org/muster.git',
      'git@github.com:example-org/muster.git',
      '/srv/git/muster.git',
      'file:///srv/git/muster.git',
      'https://[2001:db8::1]:8443/example-org/muster.git',
    ]) {
      expect(parseConfig({ ...valid, deployRepository: ok }).deployRepository).toBe(ok);
    }
    expect(parseConfig(valid).deployRepository).toBeUndefined();
    for (const bad of [
      '',
      'github.com/example-org/muster',
      'http://github.com/example-org/muster.git',
      'https://github.com/example org/muster.git',
      'https://github.com/example-org/muster.git\n',
      '-uhttps://github.com/example-org/muster.git',
      'ext::sh -c touch% /tmp/x',
      'https://git.example.com/example-org/muster.git?token=abc',
      'https://git.example.com/example-org/muster.git#main',
      'git@git.example.com?x:example-org/muster.git',
      'https://' + 'a'.repeat(512),
      42,
      ['https://github.com/example-org/muster.git'],
    ]) {
      expect(() => parseConfig({ ...valid, deployRepository: bad })).toThrow(/deployRepository/);
    }
  });

  it('rejects a malformed account id', () => {
    expect(() => parseConfig({ ...valid, account: '12345' })).toThrow(/account/);
  });

  it('defaults the inventory table generation to 1 and validates it', () => {
    expect(parseConfig(valid).inventory).toEqual({ tableGeneration: 1, retainedGenerations: [] });
    expect(
      parseConfig({ ...valid, inventory: { tableGeneration: 7 } }).inventory.tableGeneration,
    ).toBe(7);
    for (const bad of [0, -1, 1.5, 'two', 1_000_000])
      expect(() => parseConfig({ ...valid, inventory: { tableGeneration: bad } })).toThrow(
        /inventory.tableGeneration/,
      );
  });

  it('keeps retained generations distinct from the live one', () => {
    const inv = (inventory: unknown) => parseConfig({ ...valid, inventory });
    expect(
      inv({ tableGeneration: 2, retainedGenerations: [1] }).inventory.retainedGenerations,
    ).toEqual([1]);
    expect(() => inv({ tableGeneration: 2, retainedGenerations: [2] })).toThrow(
      /may not include the live/,
    );
    expect(() => inv({ retainedGenerations: [3, 3] })).toThrow(/twice/);
    expect(() => inv({ retainedGenerations: 3 })).toThrow(/at most 5/);
    expect(() => inv({ retainedGenerations: [1, 2, 3, 4, 5, 6] })).toThrow(/at most 5/);
    expect(() => inv({ retainedGenerations: [0] })).toThrow(/retainedGenerations\[0\]/);
  });

  it('gives observations and control generations, with the same rules, and keeps generation 1 names', () => {
    const c = parseConfig(valid);
    expect(c.observations).toEqual({ tableGeneration: 1, retainedGenerations: [] });
    expect(c.control).toEqual({ tableGeneration: 1, retainedGenerations: [] });
    for (const table of ['observations', 'control'] as const) {
      const p = (v: unknown) => parseConfig({ ...valid, [table]: v })[table];
      expect(p({ tableGeneration: 2, retainedGenerations: [1] })).toEqual({
        tableGeneration: 2,
        retainedGenerations: [1],
      });
      expect(() => p({ tableGeneration: 0 })).toThrow(new RegExp(`${table}.tableGeneration`));
      expect(() => p({ tableGeneration: 2, retainedGenerations: [2] })).toThrow(
        /may not include the live/,
      );
      expect(() => p({ retainedGenerations: [3, 3] })).toThrow(/twice/);
      expect(() => p(5)).toThrow(new RegExp(`${table} must be an object`));
    }
    expect(observationsTableName(c, 1)).toBe('muster-dev-observations');
    expect(observationsTableName(c, 4)).toBe('muster-dev-observations-g4');
    expect(controlTableName(c, 1)).toBe('muster-dev-control');
    expect(controlTableName(c, 2)).toBe('muster-dev-control-g2');
    expect(observationsStreamParameter(c, 3)).toBe('/muster/dev/observations/g3/stream-arn');
  });

  it('defaults both pause switches off and validates them', () => {
    expect(parseConfig(valid).maintenance).toEqual({ ingestion: false, configuration: false });
    expect(parseConfig({ ...valid, maintenance: { ingestion: true } }).maintenance).toEqual({
      ingestion: true,
      configuration: false,
    });
    expect(() => parseConfig({ ...valid, maintenance: { configuration: 'yes' } })).toThrow(
      /maintenance.configuration/,
    );
    // A malformed section fails rather than leaving both switches off.
    for (const bad of [null, true, 'on', [{ ingestion: true, configuration: true }]])
      expect(() => parseConfig({ ...valid, maintenance: bad })).toThrow(
        /maintenance must be an object/,
      );
  });

  it('pauses processing and enables a rebuild only in the order ADR-0017 section 13 requires', () => {
    const on = { enabled: true, paused: true };
    const c = parseConfig({
      ...valid,
      processing: on,
      rebuild: { enabled: true, targetGeneration: 2 },
    });
    expect(c.processing).toEqual(on);
    expect(c.rebuild).toEqual({
      enabled: true,
      targetGeneration: 2,
      confirmAboveUsd: 100,
      shards: 32,
      mode: 'repair',
    });
    expect(parseConfig(valid).rebuild).toEqual({
      enabled: false,
      confirmAboveUsd: 100,
      shards: 32,
      mode: 'repair',
    });
    expect(parseConfig(valid).processing.paused).toBe(false);
    const bad = (extra: Record<string, unknown>) => () => parseConfig({ ...valid, ...extra });
    expect(bad({ processing: { paused: true } })).toThrow(/nothing to pause/);
    expect(
      bad({ processing: { enabled: true }, rebuild: { enabled: true, targetGeneration: 2 } }),
    ).toThrow(/needs processing.enabled and processing.paused/);
    expect(bad({ processing: on, rebuild: { enabled: true } })).toThrow(
      /needs rebuild.targetGeneration/,
    );
    expect(bad({ processing: on, rebuild: { enabled: true, targetGeneration: 1 } })).toThrow(
      /fresh generation/,
    );
    expect(
      bad({
        processing: on,
        inventory: { retainedGenerations: [2] },
        rebuild: { enabled: true, targetGeneration: 2 },
      }),
    ).toThrow(/fresh generation/);
    expect(bad({ rebuild: { targetGeneration: 2 } })).toThrow(/rebuild.enabled is not/);
    expect(bad({ rebuild: { enabled: 'yes' } })).toThrow(/rebuild.enabled/);
    expect(bad({ processing: { enabled: true, paused: 1 } })).toThrow(/processing.paused/);
    expect(bad({ rebuild: { confirmAboveUsd: -1 } })).toThrow(/confirmAboveUsd/);
    expect(bad({ processing: on, rebuild: { enabled: true, targetGeneration: 0 } })).toThrow(
      /targetGeneration/,
    );
  });

  it('defaults the read-use alarm threshold and validates it', () => {
    const alarms = (v: unknown) => parseConfig({ ...valid, alarms: v });
    expect(parseConfig(valid).alarms).toEqual({ inventoryReadUnitsPerHour: 500_000 });
    expect(alarms({}).alarms.inventoryReadUnitsPerHour).toBe(500_000);
    expect(alarms({ inventoryReadUnitsPerHour: 10_000 }).alarms.inventoryReadUnitsPerHour).toBe(
      10_000,
    );
    expect(
      alarms({ inventoryReadUnitsPerHour: 1_000_000_000 }).alarms.inventoryReadUnitsPerHour,
    ).toBe(1_000_000_000);
    for (const bad of [0, 9_999, 1_000_000_001, 12_345.5, '500000', null])
      expect(() => alarms({ inventoryReadUnitsPerHour: bad }), String(bad)).toThrow(
        /alarms.inventoryReadUnitsPerHour must be an integer/,
      );
    // A misspelt setting or a malformed section fails rather than leaving the default.
    expect(() => alarms({ inventoryReadUnitsPerHr: 20_000 })).toThrow(
      /alarms.inventoryReadUnitsPerHr is not a setting/,
    );
    for (const bad of [[], 'x', null, 5])
      expect(() => alarms(bad), JSON.stringify(bad)).toThrow(/alarms must be an object/);
  });

  it('validates the alarm topic: an SNS topic in the deployment region and partition (#93)', () => {
    const topic = (arn: unknown, region: string | null = 'us-east-1') =>
      parseConfig({ ...valid, ...(region ? { region } : {}), alarms: { topicArn: arn } });
    const sns = (name: string, account = '123456789012') =>
      `arn:aws:sns:us-east-1:${account}:${name}`;
    expect(parseConfig(valid).alarms.topicArn).toBeUndefined();
    for (const ok of [
      sns('muster-alarms'),
      sns('Muster_Alarms-2.fifo'),
      sns('a'.repeat(256)),
      sns('b'.repeat(251) + '.fifo'),
      sns('ops-alarms', '210987654321'), // another account's topic, if its policy allows CloudWatch
    ])
      expect(topic(ok).alarms.topicArn, ok).toBe(ok);
    expect(
      topic('arn:aws-us-gov:sns:us-gov-west-1:123456789012:alarms', 'us-gov-west-1').alarms
        .topicArn,
    ).toBe('arn:aws-us-gov:sns:us-gov-west-1:123456789012:alarms');
    // A region CDK doesn't know yet has no partition to compare; the smoke's probe catches it.
    expect(topic('arn:aws:sns:zz-north-9:123456789012:alarms', 'zz-north-9').alarms.topicArn).toBe(
      'arn:aws:sns:zz-north-9:123456789012:alarms',
    );
    const shape = /alarms.topicArn must be an SNS topic ARN/;
    for (const bad of [
      'arn:aws:sqs:us-east-1:123456789012:alarms',
      'arn:aws:sns:us-east-1:12345678901:alarms',
      sns('a'.repeat(257)),
      sns('b'.repeat(252) + '.fifo'),
      sns('alarms.prod'),
      sns('ops alarms'),
      sns(''),
      `${sns('alarms')}:subscription-id`,
      '',
      5,
      null,
    ])
      expect(() => topic(bad), String(bad)).toThrow(shape);
    expect(() => topic('arn:aws:sns:us-west-2:123456789012:alarms')).toThrow(
      /alarms.topicArn must be in the deployment's region, us-east-1/,
    );
    expect(() => topic('arn:aws-cn:sns:us-east-1:123456789012:alarms')).toThrow(
      /alarms.topicArn must be in the region's partition, aws$/,
    );
    expect(() => topic(sns('alarms'), null)).toThrow(
      /alarms.topicArn needs region to be set in the configuration/,
    );
  });

  it('defaults the archive settings and validates them', () => {
    expect(parseConfig(valid).archive).toEqual({
      sweepIntervalMinutes: 60,
      sweepMaxItems: 5000,
      sweepTimeBudgetMinutes: 10,
    });
    expect(() => parseConfig({ ...valid, archive: { sweepIntervalMinutes: 90 } })).toThrow(
      /sweepIntervalMinutes must be an integer from 5 to 60/,
    );
    expect(() => parseConfig({ ...valid, archive: { sweepTimeBudgetMinutes: 13 } })).toThrow(
      /sweepTimeBudgetMinutes/,
    );
    // The ADR-0011 conversion was removed: asking for it fails loudly; false is harmless.
    expect(() => parseConfig({ ...valid, archive: { legacyConversion: true } })).toThrow(
      /legacyConversion was removed/,
    );
    expect(
      parseConfig({ ...valid, archive: { legacyConversion: false } }).archive,
    ).not.toHaveProperty('legacyConversion');
    // A run (budget plus measurement) must fit inside the interval.
    expect(() =>
      parseConfig({ ...valid, archive: { sweepIntervalMinutes: 5, sweepTimeBudgetMinutes: 4 } }),
    ).toThrow(/plus 3 minutes/);
    expect(
      parseConfig({ ...valid, archive: { sweepIntervalMinutes: 5, sweepTimeBudgetMinutes: 2 } })
        .archive.sweepTimeBudgetMinutes,
    ).toBe(2);
  });

  it('defaults each role’s clearance and validates overrides (ADR-0012)', () => {
    const defaults = {
      administrator: 'restricted',
      steward: 'confidential',
      operator: 'internal',
      auditor: 'restricted',
      reader: 'internal',
    };
    expect(parseConfig(valid).clearance).toEqual(defaults);
    expect(loadConfig('config/dev.example.json').clearance).toEqual(defaults);
    expect(parseConfig({ ...valid, clearance: { operator: 'confidential' } }).clearance).toEqual({
      ...defaults,
      operator: 'confidential',
    });
    expect(() => parseConfig({ ...valid, clearance: { robot: 'internal' } })).toThrow(
      /Muster deployment config: clearance.robot is not a role/,
    );
    expect(() => parseConfig({ ...valid, clearance: { reader: 'public' } })).toThrow(
      /Muster deployment config: clearance.reader must be one of internal, confidential, restricted/,
    );
    expect(() => parseConfig({ ...valid, clearance: ['reader'] })).toThrow(
      /clearance must be an object/,
    );
  });

  it('defaults the web and admin API settings safely', () => {
    const c = parseConfig(valid);
    expect(c.web).toEqual({
      allowedOrigins: [],
      callbackUrls: [],
      logoutUrls: [],
      hosting: false,
    });
    expect(c.adminApi).toEqual({ iamRoutes: true, testSignIn: false });
    expect(c.peopleAuthDomainPrefix).toBeUndefined();
  });

  it('accepts https origins and URLs, and plain http only to this machine', () => {
    const c = parseConfig({
      ...valid,
      web: {
        allowedOrigins: [
          'https://muster.example.com',
          'https://muster.example.com:8443',
          'http://localhost:5173',
        ],
        callbackUrls: ['https://muster.example.com/auth/callback', 'http://127.0.0.1:5173/cb'],
        logoutUrls: ['https://muster.example.com/'],
      },
    });
    expect(c.web.allowedOrigins).toHaveLength(3);
    for (const [field, value, message] of [
      ['allowedOrigins', 'http://muster.example.com', /https/],
      ['allowedOrigins', 'https://muster.example.com/', /origin only/],
      ['allowedOrigins', 'https://muster.example.com/app', /origin only/],
      ['allowedOrigins', 'https://*.example.com', /wildcards/],
      ['allowedOrigins', '*', /wildcards/],
      ['allowedOrigins', 'muster.example.com', /not a valid URL/],
      ['callbackUrls', 'http://muster.example.com/cb', /https/],
      ['callbackUrls', 'https://user:pw@muster.example.com/cb', /credentials/],
      ['callbackUrls', 'https://muster.example.com/cb#x', /fragment/],
      ['callbackUrls', 'javascript:alert(1)', /https/],
      ['logoutUrls', 42, /wildcards/],
    ] as const) {
      expect(
        () => parseConfig({ ...valid, web: { [field]: [value] } }),
        `${field} ${value}`,
      ).toThrow(message);
    }
    expect(() =>
      parseConfig({ ...valid, web: { allowedOrigins: 'https://muster.example.com' } }),
    ).toThrow(/list of URLs/);
  });

  it('recognizes every spelling of this machine', () => {
    for (const url of [
      'https://localhost',
      'https://localhost.',
      'https://app.localhost',
      'https://LOCALHOST',
      'https://127.0.0.1',
      'https://127.0.0.2',
      'http://127.1',
      'https://0.0.0.0',
      'https://[::1]',
      'https://[::]',
      'https://[::ffff:127.0.0.1]',
      'https://[::ffff:127.9.8.7]',
      'https://[::ffff:0.0.0.0]',
      'https://[::ffff:0:0]',
      'https://[::127.0.0.1]',
      'https://[::0.0.0.0]',
    ]) {
      expect(isLoopback(new URL(url).hostname), url).toBe(true);
      // Refused in production in every list: origins, callbacks and sign-out URLs.
      const prod = { ...valid, environment: 'prod', removalPolicy: 'retain' };
      for (const web of [
        { allowedOrigins: [new URL(url).origin] },
        { callbackUrls: [`${new URL(url).origin}/cb`] },
        { logoutUrls: [`${new URL(url).origin}/`] },
      ])
        expect(() => parseConfig({ ...prod, web }), `${url} ${JSON.stringify(web)}`).toThrow(
          /only when environment is 'dev' or 'test'/,
        );
    }
    for (const url of [
      'https://muster.example.com',
      'https://localhost.example.com',
      'https://128.0.0.1',
      'https://[::2]',
      'https://[::ffff:128.0.0.1]',
      'https://[::ffff:10.0.0.1]',
      'https://[2001:db8::7f00:1]',
    ])
      expect(isLoopback(new URL(url).hostname), url).toBe(false);
    // In dev, plain HTTP is accepted only for the names Cognito accepts; other spellings need https.
    for (const url of [
      'http://127.0.0.2/cb',
      'http://0.0.0.0/cb',
      'http://app.localhost/cb',
      'http://localhost./cb',
    ])
      expect(() => parseConfig({ ...valid, web: { callbackUrls: [url] } }), url).toThrow(
        /must use https/,
      );
    expect(
      parseConfig({ ...valid, web: { callbackUrls: ['https://127.0.0.2/cb'] } }).web.callbackUrls,
    ).toHaveLength(1);
  });

  it('allows loopback addresses only in dev or test', () => {
    for (const host of [
      'http://localhost:5173',
      'https://localhost:8443',
      'http://127.0.0.1:5173',
    ]) {
      expect(() =>
        parseConfig({
          ...valid,
          environment: 'prod',
          removalPolicy: 'retain',
          web: { allowedOrigins: [host] },
        }),
      ).toThrow(/only when environment is 'dev' or 'test'/);
      expect(() =>
        parseConfig({ ...valid, environment: 'staging', web: { callbackUrls: [`${host}/cb`] } }),
      ).toThrow(/only when environment is 'dev' or 'test'/);
      expect(
        parseConfig({ ...valid, environment: 'test', web: { logoutUrls: [`${host}/`] } }).web
          .logoutUrls,
      ).toHaveLength(1);
    }
  });

  it('allows the test sign-in client only in dev or test with removalPolicy destroy', () => {
    expect(parseConfig({ ...valid, adminApi: { testSignIn: true } }).adminApi.testSignIn).toBe(
      true,
    );
    expect(
      parseConfig({ ...valid, environment: 'test', adminApi: { testSignIn: true } }).adminApi
        .testSignIn,
    ).toBe(true);
    for (const over of [
      { environment: 'prod' },
      { environment: 'staging' },
      { environment: 'dev2' },
      { environment: 'testing' },
      { removalPolicy: 'retain' },
    ]) {
      expect(
        () => parseConfig({ ...valid, ...over, adminApi: { testSignIn: true } }),
        JSON.stringify(over),
      ).toThrow(/testSignIn/);
    }
    expect(() => parseConfig({ ...valid, adminApi: { iamRoutes: 'no' } })).toThrow(/iamRoutes/);
    expect(parseConfig({ ...valid, adminApi: { iamRoutes: false } }).adminApi.iamRoutes).toBe(
      false,
    );
  });

  it('refuses a setting it does not know, at every level, so a typo never leaves a default in force', () => {
    // Generation typos: each would otherwise leave generation 1 live (or no table retained).
    for (const family of ['inventory', 'observations', 'control'])
      for (const typo of [{ tableGenration: 2 }, { retainedGeneration: [1] }])
        expect(
          () => parseConfig({ ...valid, [family]: typo }),
          `${family} ${JSON.stringify(typo)}`,
        ).toThrow(`${family}.${Object.keys(typo)[0]} is not a setting`);
    // Top-level typos and non-object sections.
    expect(() => parseConfig({ ...valid, inventroy: { tableGeneration: 2 } })).toThrow(
      'inventroy is not a setting',
    );
    expect(() => parseConfig({ ...valid, adminapi: { iamRoutes: false } })).toThrow(
      'adminapi is not a setting',
    );
    for (const name of [
      'encryption',
      'retention',
      'backups',
      'logging',
      'inventory',
      'observations',
      'control',
      'maintenance',
      'processing',
      'rebuild',
      'archive',
      'web',
      'alarms',
      'evidenceCopy',
    ])
      for (const bad of [null, [], 'x', 1, true])
        expect(
          () => parseConfig({ ...valid, [name]: bad }),
          `${name}: ${JSON.stringify(bad)}`,
        ).toThrow(`${name} must be an object`);
    // A typo inside each section.
    const typos: [string, Record<string, unknown>, string][] = [
      ['encryption', { customerManagedKeys: true }, 'encryption.customerManagedKeys'],
      ['retention', { ...valid.retention, auditDays: 1 }, 'retention.auditDays'],
      ['backups', { pointInTimeRecovery: true, pitr: false }, 'backups.pitr'],
      ['logging', { retentionDays: 90, retention: 1 }, 'logging.retention'],
      ['processing', { enabled: true, pause: true }, 'processing.pause'],
      ['rebuild', { enable: true }, 'rebuild.enable'],
      ['archive', { sweepInterval: 30 }, 'archive.sweepInterval'],
      ['web', { host: true }, 'web.host'],
      ['maintenance', { ingest: true }, 'maintenance.ingest'],
      ['alarms', { topic: 'x' }, 'alarms.topic'],
    ];
    for (const [name, body, path] of typos)
      expect(() => parseConfig({ ...valid, [name]: body }), path).toThrow(
        `${path} is not a setting`,
      );
    expect(() =>
      parseConfig({
        ...valid,
        processing: { enabled: true, paused: true },
        rebuild: {
          enabled: true,
          targetGeneration: 2,
          mode: 'restore',
          restore: { stage: 'observations', observationGeneration: 2 },
        },
      }),
    ).toThrow('rebuild.restore.observationGeneration is not a setting');
  });

  it('allows $comment at the top level only', () => {
    expect(parseConfig({ ...valid, $comment: 'a note' }).environment).toBe('dev');
    expect(() => parseConfig({ ...valid, inventory: { $comment: 'x' } })).toThrow(
      'inventory.$comment is not a setting',
    );
    expect(() =>
      parseConfig({ ...valid, retention: { ...valid.retention, $comment: 'x' } }),
    ).toThrow('retention.$comment is not a setting');
  });

  it('keeps the retired archive.legacyConversion known: false is accepted, true refused', () => {
    expect(parseConfig({ ...valid, archive: { legacyConversion: false } }).archive).toBeDefined();
    expect(() => parseConfig({ ...valid, archive: { legacyConversion: true } })).toThrow(
      'archive.legacyConversion was removed',
    );
    for (const bad of [{ $comment: 'x' }, 'true', 1, null])
      expect(
        () => parseConfig({ ...valid, archive: { legacyConversion: bad } }),
        JSON.stringify(bad),
      ).toThrow('archive.legacyConversion');
  });

  it('checks the settings of a disabled evidence copy too', () => {
    expect(
      parseConfig({ ...valid, evidenceCopy: { enabled: false, region: 'us-west-2' } }).evidenceCopy,
    ).toBeUndefined();
    expect(
      parseConfig({
        ...valid,
        evidenceCopy: {
          enabled: false,
          restoreReaders: ['arn:aws:iam::123456789012:role/team/restore'],
        },
      }).evidenceCopy,
    ).toBeUndefined();
    // IAM allows any number of path segments, the path at most 512 characters with its slashes.
    for (const reader of [
      `arn:aws:iam::123456789012:role/${'a/'.repeat(51)}restore`,
      `arn:aws:iam::123456789012:role/${'a'.repeat(510)}/restore`,
    ])
      expect(
        parseConfig({ ...valid, evidenceCopy: { enabled: false, restoreReaders: [reader] } })
          .evidenceCopy,
        reader.length.toString(),
      ).toBeUndefined();
    const bad: [Record<string, unknown>, string][] = [
      [{ account: 'x' }, 'evidenceCopy.account must be a 12-digit string'],
      [{ account: ['123456789012'] }, 'evidenceCopy.account must be a 12-digit string'],
      [{ region: { name: 'us-west-2' } }, 'evidenceCopy.region does not look like'],
      [{ region: ['us-west-2'] }, 'evidenceCopy.region does not look like'],
      [{ bucketName: ['copy-bucket'] }, 'evidenceCopy.bucketName must be'],
      [
        { restoreReaders: ['not-an-arn'] },
        'evidenceCopy.restoreReaders[0] must be an IAM role ARN',
      ],
      [
        { restoreReaders: ['arn:aws:iam::123456789012:role/team/'] },
        'evidenceCopy.restoreReaders[0] must be an IAM role ARN',
      ],
      [
        { restoreReaders: [`arn:aws:iam::123456789012:role/${'a'.repeat(511)}/restore`] },
        'evidenceCopy.restoreReaders[0] must be an IAM role ARN',
      ],
      [
        { restoreReaders: ['arn:aws:iam::123456789012:role/te*m/restore'] },
        'evidenceCopy.restoreReaders[0] must be an IAM role ARN',
      ],
      [{ bucketName: 'Not A Bucket' }, 'evidenceCopy.bucketName must be'],
      [{ lockDays: 'forever' }, 'evidenceCopy.lockDays'],
      [{ lockMode: 'strict' }, 'evidenceCopy.lockMode must be'],
      [
        { restoreReaders: 'arn:aws:iam::123456789012:role/r' },
        'evidenceCopy.restoreReaders must be',
      ],
    ];
    for (const [setting, message] of bad)
      expect(
        () => parseConfig({ ...valid, evidenceCopy: { enabled: false, ...setting } }),
        message,
      ).toThrow(message);
  });

  it('refuses a configuration file that sets a key twice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'muster-config-'));
    try {
      const file = join(dir, 'twice.json');
      const body = JSON.stringify(valid).slice(1, -1);
      writeFileSync(file, `{"adminApi": {"iamRoutes": false}, ${body}, "adminApi": {}}`);
      expect(() => loadConfig(file)).toThrow('adminApi is set twice in');
      writeFileSync(
        file,
        `{${body}, "adminApi": {"iamRoutes": false, "testSignIn": false, "iamRoutes": true}}`,
      );
      expect(() => loadConfig(file)).toThrow('adminApi.iamRoutes is set twice in');
      // The same key in two different objects, and keys that only look alike, are fine.
      writeFileSync(
        file,
        `{${body}, "adminApi": {"iamRoutes": false}, "$comment": "adminApi \\"x\\" iamRoutes", "web": {"allowedOrigins": [], "callbackUrls": [], "logoutUrls": []}}`,
      );
      expect(loadConfig(file).adminApi.iamRoutes).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes adminApi only as an object; leaving it out keeps the defaults', () => {
    expect(parseConfig(valid).adminApi).toEqual({ iamRoutes: true, testSignIn: false });
    expect(parseConfig({ ...valid, adminApi: {} }).adminApi).toEqual({
      iamRoutes: true,
      testSignIn: false,
    });
    for (const bad of [false, null, [], 'off', 0])
      expect(() => parseConfig({ ...valid, adminApi: bad }), JSON.stringify(bad)).toThrow(
        'adminApi must be an object',
      );
    expect(() => parseConfig({ ...valid, adminApi: { iamRoute: false } })).toThrow(
      'adminApi.iamRoute is not a setting',
    );
  });

  it('refuses a name prefix SSM reserves', () => {
    for (const prefix of ['aws', 'awsmuster', 'aws-muster', 'ssm', 'ssmx', 'ssm-a'])
      expect(() => parseConfig({ ...valid, namePrefix: prefix }), prefix).toThrow(
        'namePrefix may not begin with',
      );
    for (const prefix of ['muster', 'muster-qa', 'saws', 'assm'])
      expect(parseConfig({ ...valid, namePrefix: prefix }).namePrefix).toBe(prefix);
  });

  it('validates the people sign-in domain prefix', () => {
    expect(
      parseConfig({ ...valid, peopleAuthDomainPrefix: 'example-muster-signin' })
        .peopleAuthDomainPrefix,
    ).toBe('example-muster-signin');
    expect(() => parseConfig({ ...valid, peopleAuthDomainPrefix: 'my-cognito-signin' })).toThrow(
      /peopleAuthDomainPrefix/,
    );
  });
});
