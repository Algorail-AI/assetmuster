import { Template } from 'aws-cdk-lib/assertions';
import type { Stack } from 'aws-cdk-lib';
import type { AwsSolutionsChecks } from 'cdk-nag';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

/** The evidence restore's configuration, tables and runner grants (ADR-0018 sections 5 and 7). */

function nagFindings(nag: AwsSolutionsChecks, stack: Stack): string[] {
  return nag
    .validateScope(stack)
    .violations.map(
      (v) =>
        `${v.ruleName}: ${v.violatingResources.map((r) => r.resourceLogicalId ?? r.locations.join('/')).join(', ')}`,
    );
}

const base = {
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
  processing: { enabled: true, paused: true },
};

/** Step 2 of the procedure: everything frozen, fresh generations 2 of all three tables. */
const observationsStage = {
  ...base,
  maintenance: { ingestion: true, configuration: true },
  rebuild: {
    enabled: true,
    targetGeneration: 2,
    mode: 'restore',
    restore: {
      stage: 'observations',
      observationsGeneration: 2,
      controlGeneration: 2,
      originalObservationsGeneration: 1,
      originalControlGeneration: 1,
    },
  },
};

/** Step 4: the fresh observations and control generations live, the originals retained. */
const inventoryStage = {
  ...observationsStage,
  maintenance: { ingestion: false, configuration: true },
  observations: { tableGeneration: 2, retainedGenerations: [1] },
  control: { tableGeneration: 2, retainedGenerations: [1] },
  rebuild: {
    ...observationsStage.rebuild,
    restore: { ...observationsStage.rebuild.restore, stage: 'inventory' },
  },
};

interface Statement {
  Sid?: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, unknown>;
}
const acts = (s: Statement) => (Array.isArray(s.Action) ? s.Action : [s.Action]);

function runner(config: unknown) {
  const built = buildApp(parseConfig(config));
  const template = Template.fromStack(built.processing!);
  const policy = Object.values(template.findResources('AWS::IAM::Policy')).find((p) =>
    String(p.Properties.PolicyName).startsWith('RebuildRoleDefaultPolicy'),
  )!;
  const statements = policy.Properties.PolicyDocument.Statement as Statement[];
  const fn = Object.values(template.findResources('AWS::Lambda::Function')).find(
    (f) => f.Properties.FunctionName === 'muster-dev-rebuild',
  )!;
  const storageTables = Object.values(
    Template.fromStack(built.storage).findResources('AWS::DynamoDB::Table'),
  ).map((t) => String(t.Properties.TableName));
  return {
    built,
    template,
    statements,
    sid: (id: string) => statements.find((s) => s.Sid === id)!,
    env: fn.Properties.Environment.Variables as Record<string, string>,
    storageTables,
  };
}

const keys = (p: string[]) => ({
  'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': p },
  Null: { 'dynamodb:LeadingKeys': 'false' },
});
const noReturn = { StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } };

describe('the decision-archive sweep in an evidence restore (ADR-0018; ADR-0017 section 13)', () => {
  it('is stopped in both restore stages, and runs again once restore mode is left', () => {
    for (const stage of [observationsStage, inventoryStage]) {
      const t = Template.fromStack(buildApp(parseConfig(stage)).processing!);
      t.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'muster-dev-decisionarchive',
        ReservedConcurrentExecutions: 0,
      });
      t.hasResourceProperties('AWS::Events::Rule', {
        Name: 'muster-dev-decision-archive',
        State: 'DISABLED',
      });
    }
    // The switch: restore mode left, the pipeline still paused. It runs again.
    const after = Template.fromStack(
      buildApp(
        parseConfig({
          ...base,
          observations: inventoryStage.observations,
          control: inventoryStage.control,
        }),
      ).processing!,
    );
    after.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-dev-decisionarchive',
      ReservedConcurrentExecutions: 1,
    });
    after.hasResourceProperties('AWS::Events::Rule', {
      Name: 'muster-dev-decision-archive',
      State: 'ENABLED',
    });
  }, 240_000);
});

describe('restore configuration', () => {
  const variant = (over: Record<string, unknown>, restore: Record<string, unknown> = {}) => ({
    ...observationsStage,
    ...over,
    rebuild: {
      ...observationsStage.rebuild,
      ...(over.rebuild as object),
      restore: { ...observationsStage.rebuild.restore, ...restore },
    },
  });

  it('accepts both stages, and defaults to a repair rebuild', () => {
    expect(parseConfig(observationsStage).rebuild).toMatchObject({ mode: 'restore' });
    expect(parseConfig(inventoryStage).rebuild.restore?.stage).toBe('inventory');
    expect(
      parseConfig({ ...base, rebuild: { enabled: true, targetGeneration: 2 } }).rebuild.mode,
    ).toBe('repair');
  });

  it('refuses a malformed restore section', () => {
    expect(() => parseConfig(variant({ rebuild: { mode: 'other' } }))).toThrow(
      /rebuild.mode must be/,
    );
    expect(() =>
      parseConfig({ ...observationsStage, rebuild: { ...observationsStage.rebuild, restore: [] } }),
    ).toThrow(/rebuild.restore must be an object/);
    expect(() => parseConfig(variant({}, { stage: 'switch' }))).toThrow(/restore.stage must be/);
    expect(() => parseConfig(variant({}, { controlGeneration: 0 }))).toThrow(
      /restore.controlGeneration/,
    );
    expect(() =>
      parseConfig({
        ...base,
        rebuild: { enabled: true, targetGeneration: 2, restore: observationsStage.rebuild.restore },
      }),
    ).toThrow(/rebuild.restore is set but rebuild.mode is not 'restore'/);
    expect(() =>
      parseConfig({
        ...observationsStage,
        rebuild: { ...observationsStage.rebuild, restore: undefined },
      }),
    ).toThrow(/needs rebuild.restore/);
    expect(() =>
      parseConfig({
        ...observationsStage,
        rebuild: { mode: 'restore', restore: observationsStage.rebuild.restore },
      }),
    ).toThrow(/needs rebuild.enabled/);
  });

  it('keeps configuration frozen throughout, and ingestion paused in the observations stage', () => {
    expect(() =>
      parseConfig({ ...observationsStage, maintenance: { ingestion: true, configuration: false } }),
    ).toThrow(/needs maintenance.configuration/);
    expect(() =>
      parseConfig({ ...inventoryStage, maintenance: { ingestion: false, configuration: false } }),
    ).toThrow(/needs maintenance.configuration/);
    expect(() =>
      parseConfig({ ...observationsStage, maintenance: { ingestion: false, configuration: true } }),
    ).toThrow(/observations stage needs maintenance.ingestion/);
  });

  it('refuses a live or retained generation in the observations stage', () => {
    for (const [restore, table] of [
      [{ observationsGeneration: 1 }, 'observations'],
      [{ controlGeneration: 1 }, 'control'],
    ] as const)
      expect(() => parseConfig(variant({}, restore))).toThrow(
        new RegExp(`${table}Generation must be a fresh generation`),
      );
    expect(() =>
      parseConfig(
        variant(
          { control: { tableGeneration: 3, retainedGenerations: [2] } },
          { controlGeneration: 2 },
        ),
      ),
    ).toThrow(/controlGeneration must be a fresh generation/);
  });

  it('requires the fresh generations live and the originals retained in the inventory stage', () => {
    expect(() => parseConfig({ ...inventoryStage, observations: { tableGeneration: 1 } })).toThrow(
      /observationsGeneration must be the live observations.tableGeneration/,
    );
    for (const retained of [[], [3]])
      expect(() =>
        parseConfig({
          ...inventoryStage,
          control: { tableGeneration: 2, retainedGenerations: retained },
        }),
      ).toThrow(/needs control.retainedGenerations to include the original generation 1/);
  });

  it('keeps exactly the replaced generations, also when an earlier one is already retained', () => {
    // Generation 2 live after an earlier restore, generation 1 still retained; restoring into 3.
    const restore = {
      observationsGeneration: 3,
      controlGeneration: 3,
      originalObservationsGeneration: 2,
      originalControlGeneration: 2,
    };
    const before = { tableGeneration: 2, retainedGenerations: [1] };
    const obs = {
      ...observationsStage,
      observations: before,
      control: before,
      rebuild: { ...observationsStage.rebuild, restore: { stage: 'observations', ...restore } },
    };
    expect(parseConfig(obs).rebuild.restore?.originalControlGeneration).toBe(2);
    const switched = (retainedGenerations: number[]) => ({
      ...inventoryStage,
      observations: { tableGeneration: 3, retainedGenerations },
      control: { tableGeneration: 3, retainedGenerations },
      rebuild: { ...inventoryStage.rebuild, restore: { stage: 'inventory', ...restore } },
    });
    expect(() => parseConfig(switched([1]))).toThrow(/include the original generation 2/);
    expect(parseConfig(switched([1, 2])).rebuild.restore?.stage).toBe('inventory');
    // The originals must be the live generations when the restore begins.
    expect(() =>
      parseConfig({
        ...obs,
        observations: { tableGeneration: 1 },
        control: { tableGeneration: 1 },
      }),
    ).toThrow(/originalObservationsGeneration must be the live observations.tableGeneration/);
  });
});

describe('restore observations stage: the fresh generations only', () => {
  let r: ReturnType<typeof runner>;
  let findings: string[];
  beforeAll(() => {
    r = runner(observationsStage);
    findings = nagFindings(r.built.nag, r.built.processing!);
  }, 120_000);

  it('passes every cdk-nag AwsSolutions rule', () => {
    expect(findings).toEqual([]);
  });

  it('creates the fresh generations beside the live ones', () => {
    expect(r.storageTables).toEqual(
      expect.arrayContaining([
        'muster-dev-observations',
        'muster-dev-observations-g2',
        'muster-dev-control',
        'muster-dev-control-g2',
        'muster-dev-inventory-g1',
        'muster-dev-inventory-g2',
      ]),
    );
  });

  it('gives the runner the fresh tables, and the live names so it can refuse them', () => {
    expect(r.env).toMatchObject({
      MUSTER_OBSERVATIONS_TABLE: 'muster-dev-observations-g2',
      MUSTER_CONTROL_TABLE: 'muster-dev-control-g2',
      MUSTER_REBUILD_MODE: 'restore',
      MUSTER_REBUILD_STAGE: 'observations',
      MUSTER_RESTORE_LIVE_OBSERVATIONS_TABLE: 'muster-dev-observations',
      MUSTER_RESTORE_LIVE_CONTROL_TABLE: 'muster-dev-control',
    });
    r.template.hasOutput('RestoreStage', { Value: 'observations' });
    r.template.hasOutput('RestoreObservationsTable', { Value: 'muster-dev-observations-g2' });
    r.template.hasOutput('RestoreControlTable', { Value: 'muster-dev-control-g2' });
    r.template.hasOutput('RebuildMode', { Value: 'restore' });
    r.template.hasOutput('RebuildProtocol', { Value: '2' });
  });

  it('holds exactly the restore grants, none of them on a live table or the target', () => {
    const restoreKeys = ['SRC#*', 'DECAUTO#*', 'TODO#*'];
    const expected: Record<string, [string[], Record<string, unknown>]> = {
      RestoreObsReads: [['dynamodb:GetItem'], keys(restoreKeys)],
      RestoreObsPuts: [
        ['dynamodb:PutItem'],
        {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': restoreKeys },
          Null: { 'dynamodb:LeadingKeys': 'false', 'dynamodb:EnclosingOperation': 'true' },
          ...noReturn,
        },
      ],
      RestoreCtlReads: [
        ['dynamodb:GetItem'],
        keys(['SCHEMA', 'SOURCEREGISTRY', 'REVIEW#*', 'REBUILD#*']),
      ],
      RestoreCtlQueries: [['dynamodb:Query'], keys(['SOURCE#*'])],
      RestoreCtlReviewPut: [
        ['dynamodb:PutItem'],
        {
          ...keys(['REVIEW#*']),
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
          ...noReturn,
        },
      ],
      RestoreCtlRunWrite: [['dynamodb:PutItem'], { ...keys(['REBUILD#*']), ...noReturn }],
    };
    const dynamo = r.statements.filter((s) => acts(s).some((a) => a.startsWith('dynamodb:')));
    expect(dynamo.map((s) => s.Sid).sort()).toEqual(Object.keys(expected).sort());
    for (const [id, [actions, condition]] of Object.entries(expected)) {
      expect([...acts(r.sid(id))].sort(), id).toEqual([...actions].sort());
      expect(r.sid(id).Condition, id).toEqual(condition);
    }
    for (const s of dynamo) {
      const resource = JSON.stringify(s.Resource);
      expect(resource, s.Sid).toMatch(/table\/muster-dev-(observations|control)-g2"/);
      expect(resource, s.Sid).not.toMatch(/table\/muster-dev-(observations|control)"/);
      expect(resource, s.Sid).not.toContain('inventory');
    }
    const all = r.statements.flatMap(acts);
    for (const a of [
      'dynamodb:Scan',
      'dynamodb:UpdateItem',
      'dynamodb:DeleteItem',
      'dynamodb:BatchWriteItem',
      'dynamodb:ConditionCheckItem',
      's3:PutObject',
      's3:DeleteObject',
    ])
      expect(all).not.toContain(a);
    expect(r.sid('EvidenceList').Condition).toEqual({
      StringLike: { 's3:prefix': ['decisions/auto/*', 'observations/*'] },
      StringEquals: { 'aws:ResourceAccount': { Ref: 'AWS::AccountId' } },
    });
  });

  it('leaves every other function on the live tables', () => {
    r.template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-dev-processworker',
      Environment: {
        Variables: {
          MUSTER_OBSERVATIONS_TABLE: 'muster-dev-observations',
          MUSTER_CONTROL_TABLE: 'muster-dev-control',
        },
      },
    });
  });
});

describe('restore inventory stage: the repair grants, on the now-live generations', () => {
  let r: ReturnType<typeof runner>;
  beforeAll(() => {
    r = runner(inventoryStage);
  }, 120_000);

  it('keeps the originals retained beside the live fresh generations', () => {
    expect(r.storageTables).toEqual(
      expect.arrayContaining([
        'muster-dev-observations',
        'muster-dev-observations-g2',
        'muster-dev-control',
        'muster-dev-control-g2',
      ]),
    );
  });

  it('runs on the live tables, with no observations-stage grant left', () => {
    expect(r.env).toMatchObject({
      MUSTER_OBSERVATIONS_TABLE: 'muster-dev-observations-g2',
      MUSTER_CONTROL_TABLE: 'muster-dev-control-g2',
      MUSTER_REBUILD_MODE: 'restore',
      MUSTER_REBUILD_STAGE: 'inventory',
    });
    expect(r.env.MUSTER_RESTORE_LIVE_OBSERVATIONS_TABLE).toBeUndefined();
    expect(r.statements.some((s) => String(s.Sid).startsWith('Restore'))).toBe(false);
    // Every DynamoDB write lands on the target, or the run's own item in control.
    for (const s of r.statements.filter((x) => acts(x).some((a) => /Put|Update|Delete/.test(a)))) {
      const resource = JSON.stringify(s.Resource);
      if (s.Sid === 'CtlRunWrite') expect(resource).toContain('table/muster-dev-control-g2"');
      else expect(resource, s.Sid).toContain('table/muster-dev-inventory-g2');
    }
    expect(JSON.stringify(r.sid('ObsScan').Resource)).toContain(
      'table/muster-dev-observations-g2"',
    );
    expect(JSON.stringify(r.statements)).not.toMatch(/table\/muster-dev-(observations|control)"/);
  });

  it('reads no live inventory table: a restore does not carry belief history', () => {
    expect(r.statements.some((s) => String(s.Sid).startsWith('Live'))).toBe(false);
    expect(JSON.stringify(r.statements)).not.toContain('inventory-g1');
    // Its own history entries still go to the target.
    expect(JSON.stringify(r.sid('TargetChangeLog').Resource)).toContain('muster-dev-inventory-g2');
  });
});
