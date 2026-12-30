import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Template } from 'aws-cdk-lib/assertions';
import { App, type Stack } from 'aws-cdk-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp as buildWith } from '../lib/app.js';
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
  'one whose account is written as a number': { ...base, account: 123456789012 },
  'one with a copy of its evidence in the same account': {
    ...base,
    evidenceCopy: { enabled: true, region: 'us-west-2', account: '123456789012' },
  },
  'one with a copy in the same account, written as a number here and as text there': {
    ...base,
    account: 123456789012,
    evidenceCopy: { enabled: true, region: 'us-west-2', account: '123456789012' },
  },
  'one with a copy of its evidence in another account': {
    ...base,
    evidenceCopy: { enabled: true, region: 'us-west-2', account: '210987654321' },
  },
  'one with a copy in a bucket it names, in its own region': {
    ...base,
    evidenceCopy: { enabled: true, bucketName: 'a-bucket-of-ours' },
  },
  'one with a copy in a bucket it names, in another account': {
    ...base,
    evidenceCopy: { enabled: true, bucketName: 'a-bucket-of-ours', account: '210987654321' },
  },
  'one whose copy is switched off': {
    ...base,
    evidenceCopy: { enabled: false, region: 'us-west-2' },
  },
  'one with a web interface': { ...base, web: { hosting: true } },
  'a freeze': paused,
  'a repair rebuild': { ...paused, rebuild: { enabled: true, targetGeneration: 2 } },
  'a repair rebuild with its shards set': {
    ...paused,
    rebuild: { enabled: true, targetGeneration: 2, shards: 5, mode: 'repair' },
  },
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

/**
 * The app without the functions' code, which this does not look at (building it takes seconds), and
 * with a page of the tests' own: the built interface may not be there.
 */
const webAssetsPath = fileURLToPath(new URL('./fixtures/web', import.meta.url));
const buildApp = (config: ReturnType<typeof parseConfig>) =>
  buildWith(config, new App({ context: { 'aws:cdk:bundling-stacks': [] } }), { webAssetsPath });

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

/** Run one of the library's functions, as the scripts do. */
const library = fileURLToPath(new URL('../../scripts/installation.sh', import.meta.url));
const run = (call: string, args: string[], input = '') =>
  execFileSync('bash', ['-c', `source "$1" && shift && ${call}`, '_', library, ...args], {
    env: { PATH: process.env.PATH, PREFIX: 'muster', ENVIRONMENT: 'dev' },
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
  });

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
  // The tables each stack's functions use, read from its template by the script itself.
  const uses = (stack: Stack) =>
    JSON.parse(run('installation_bound', [], JSON.stringify(template(stack).toJSON()))) as object;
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
      copy:
        'EvidenceCopyRegion' in live
          ? {
              bucket: live.EvidenceCopyBucketName,
              region: live.EvidenceCopyRegion,
              // Read from the copying role's permission, by the script itself.
              account: JSON.parse(
                run('installation_copied', [], JSON.stringify(storage.toJSON())),
              ) as string,
            }
          : null,
      tables: {
        observations: counted[0],
        control: counted[1],
        inventory: counted[2],
        unknown: [],
      },
    },
    ingestion: {
      uses: uses(built.ingestion),
      maintenance: {
        ingestion: paused('muster-dev-ingest', 'MUSTER_MAINTENANCE_INGESTION'),
        configuration: paused('muster-dev-admin', 'MUSTER_MAINTENANCE_CONFIGURATION'),
      },
    },
    archive: { uses: uses(built.archive) },
    web: built.web ? {} : null,
    'evidence-copy': built.evidenceCopy ? {} : null,
    processing:
      built.processing && p
        ? {
            uses: uses(built.processing),
            paused: p.Paused,
            runner:
              'RebuildFunctionName' in p
                ? {
                    function: functionName(template(built.processing), p.RebuildFunctionName),
                    target: p.RebuildTargetTable ?? null,
                    shards: p.RebuildShards ?? null,
                    mode: p.RebuildMode ?? null,
                    stage: p.RestoreStage ?? null,
                    observations: p.RestoreObservationsTable ?? null,
                    control: p.RestoreControlTable ?? null,
                  }
                : null,
          }
        : null,
  };
}
/** The runner's name: its output is a reference, which this checks is to the one such function. */
function functionName(template: Template, output: string | undefined): string {
  const runners = Object.entries(template.findResources('AWS::Lambda::Function'))
    .map(([id, f]) => ({ id, name: f.Properties.FunctionName as string }))
    .filter((f) => f.name === 'muster-dev-rebuild');
  expect(output).toBe(''); // see outputs(): not a table, so not resolved
  expect(template.toJSON().Outputs.RebuildFunctionName.Value).toEqual({ Ref: runners[0]?.id });
  return runners[0]?.name ?? '';
}

describe("the recovery scripts' picture of a configuration", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'muster-installation-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const wanted = (text: string): unknown => {
    const file = join(dir, 'config.json');
    writeFileSync(file, text);
    return JSON.parse(run('installation_wanted "$1"', [file]));
  };

  it.each(Object.entries(configurations))('is what the stacks hold: %s', (_, config) => {
    expect(wanted(JSON.stringify(config))).toEqual(made(config));
  });

  it('does not depend on how a number is spelled', () => {
    const spelled = JSON.stringify(base).replace(
      /}$/,
      ',"observations":{"tableGeneration":1.0},"control":{"tableGeneration":1e0},"inventory":{"tableGeneration":2.0,"retainedGenerations":[1.0]}}',
    );
    expect(spelled).toContain('1.0');
    expect(wanted(spelled)).toEqual(made(JSON.parse(spelled) as object));
  });

  it('tells apart the runner and every other function by its name', () => {
    const { archive, ingestion, processing } = buildApp(
      parseConfig(configurations["a restore's observations stage"]!),
    );
    const live = { observations: ['muster-dev-observations'], control: ['muster-dev-control'] };
    for (const stack of [archive, ingestion, processing!]) {
      const template = JSON.stringify(Template.fromStack(stack).toJSON());
      // The runner alone works on the fresh tables in this stage.
      expect(template.includes('muster-dev-observations-g2')).toBe(stack === processing);
      expect(JSON.parse(run('installation_bound', [], template))).toMatchObject(live);
    }
  });

  it('finds every function a restore waits for among the outputs', () => {
    const { processing } = buildApp(parseConfig(base));
    // scripts/restore.sh reads these names, and stops when one is missing.
    for (const key of ['Remerge', 'TodoSweep', 'ProjectionSweep', 'DecisionArchive'])
      expect(Template.fromStack(processing!).toJSON().Outputs).toHaveProperty(`${key}FunctionName`);
  });
});
