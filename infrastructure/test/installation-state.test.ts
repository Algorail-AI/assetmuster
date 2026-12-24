import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Template } from 'aws-cdk-lib/assertions';
import type { Stack } from 'aws-cdk-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

/**
 * The recovery scripts refuse to deploy unless what is deployed is what a configuration gives
 * (scripts/installation.sh). They work that out in shell, so this holds them to the stacks the CDK
 * app itself makes from the same configuration, for every stage a rebuild or a restore goes through.
 */

const base = {
  environment: 'dev',
  namePrefix: 'muster',
  account: '123456789012',
  region: 'us-east-1',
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
  processing: { enabled: true },
};
const paused = { ...base, processing: { enabled: true, paused: true } };
const restore = (stage: string) => ({
  enabled: true,
  targetGeneration: 4,
  mode: 'restore',
  restore: {
    stage,
    observationsGeneration: 2,
    controlGeneration: 3,
    originalObservationsGeneration: 1,
    originalControlGeneration: 1,
  },
});
const freshLive = {
  observations: { tableGeneration: 2, retainedGenerations: [1] },
  control: { tableGeneration: 3, retainedGenerations: [1] },
};
const configurations: Record<string, object> = {
  'a new installation': base,
  'one without processing': { ...base, processing: { enabled: false } },
  'a freeze': paused,
  'a repair rebuild': { ...paused, rebuild: { enabled: true, targetGeneration: 2 } },
  'a rebuild switched off again': { ...base, rebuild: { enabled: false, shards: 8 } },
  "a restore's observations stage": {
    ...paused,
    maintenance: { ingestion: true, configuration: true },
    inventory: { tableGeneration: 1, retainedGenerations: [3] },
    rebuild: restore('observations'),
  },
  "a restore's inventory stage": {
    ...paused,
    ...freshLive,
    maintenance: { ingestion: false, configuration: true },
    inventory: { tableGeneration: 1, retainedGenerations: [3] },
    rebuild: restore('inventory'),
  },
  "a restore's switch": {
    ...base,
    ...freshLive,
    inventory: { tableGeneration: 4, retainedGenerations: [1, 3] },
  },
};

type Outputs = Record<string, string>;
/** A stack's outputs, with a reference to one of its own tables resolved to the table's name. */
function outputs(template: Template): Outputs {
  const tables = template.findResources('AWS::DynamoDB::Table');
  return Object.fromEntries(
    Object.entries(template.toJSON().Outputs as Record<string, { Value: unknown }>).map(
      ([key, { Value }]) => {
        const ref = (Value as { Ref?: string }).Ref;
        const name: unknown = ref === undefined ? Value : tables[ref]?.Properties.TableName;
        return [key, typeof name === 'string' ? name : ''];
      },
    ),
  );
}

/** What the stacks hold, in the form scripts/installation.sh works out from the configuration. */
function made(config: object) {
  const built = buildApp(parseConfig(config));
  const template = (stack: Stack) => Template.fromStack(stack);
  const storage = template(built.storage);
  const live = outputs(storage);
  const names = Object.values(storage.findResources('AWS::DynamoDB::Table')).map(
    (t) => t.Properties.TableName as string,
  );
  const generations = (family: string) =>
    names
      .filter((n) => n === `muster-dev-${family}` || n.startsWith(`muster-dev-${family}-g`))
      .map((n) => Number(/-g(\d+)$/.exec(n)?.[1] ?? 1))
      .sort((a, b) => a - b);
  const counted = ['observations', 'control', 'inventory'].map(generations);
  expect(counted.flat()).toHaveLength(names.length); // every table belongs to a family
  const p = built.processing && outputs(template(built.processing));
  const functions = Object.values(template(built.ingestion).findResources('AWS::Lambda::Function'));
  const paused = (name: string, setting: string) => {
    const [fn, ...others] = functions.filter((f) => f.Properties.FunctionName === name);
    const settings = fn?.Properties.Environment.Variables as Record<string, unknown>;
    expect(others).toHaveLength(0);
    expect(settings.MUSTER_ENVIRONMENT).toBe('dev'); // what installation_pause looks for
    return settings[setting] === 'true';
  };
  return {
    storage: {
      live: {
        observations: live.ObservationsTableName,
        control: live.ControlTableName,
        inventory: live.InventoryTableName,
      },
      tables: {
        observations: counted[0],
        control: counted[1],
        inventory: counted[2],
        unknown: [],
      },
    },
    ingestion: {
      ingestion: paused('muster-dev-ingest', 'MUSTER_MAINTENANCE_INGESTION'),
      configuration: paused('muster-dev-admin', 'MUSTER_MAINTENANCE_CONFIGURATION'),
    },
    processing: p
      ? {
          paused: p.Paused,
          runner: 'RebuildFunctionName' in p,
          target: p.RebuildTargetTable ?? null,
          mode: p.RebuildMode ?? null,
          stage: p.RestoreStage ?? null,
          control: p.RestoreControlTable ?? null,
        }
      : null,
  };
}

describe("the recovery scripts' picture of a configuration", () => {
  const library = fileURLToPath(new URL('../../scripts/installation.sh', import.meta.url));
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'muster-installation-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(Object.entries(configurations))('is what the stacks hold: %s', (_, config) => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify(config));
    const wanted = execFileSync(
      'bash',
      ['-c', 'source "$1" && installation_wanted "$2"', '_', library, file],
      { env: { PATH: process.env.PATH, PREFIX: 'muster', ENVIRONMENT: 'dev' }, encoding: 'utf8' },
    );
    expect(JSON.parse(wanted)).toEqual(made(config));
  });
});
