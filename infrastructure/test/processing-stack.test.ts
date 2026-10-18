import { Template } from 'aws-cdk-lib/assertions';
import type { Stack } from 'aws-cdk-lib';
import type { AwsSolutionsChecks } from 'cdk-nag';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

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
};

interface Statement {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, unknown>;
}
const acts = (s: Statement) => (Array.isArray(s.Action) ? s.Action : [s.Action]);

describe('processing stack', () => {
  let template: Template;
  let findings: string[];
  let statements: Statement[];
  const sid = (id: string) => statements.find((s) => s.Sid === id)!;

  beforeAll(() => {
    const built = buildApp(parseConfig({ ...base, processing: { enabled: true } }));
    template = Template.fromStack(built.processing!);
    findings = nagFindings(built.nag, built.processing!);
    const policy = Object.values(template.findResources('AWS::IAM::Policy')).find((p) =>
      String(p.Properties.PolicyName).startsWith('ProcessWorkerRoleDefaultPolicy'),
    )!;
    statements = policy.Properties.PolicyDocument.Statement as Statement[];
  }, 120_000);

  it('passes every cdk-nag AwsSolutions rule', () => {
    expect(findings).toEqual([]);
  });

  it('consumes only to-do inserts from the observations stream, with partial-batch retries', () => {
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      BisectBatchOnFunctionError: true,
      FilterCriteria: {
        Filters: [
          {
            Pattern: JSON.stringify({
              eventName: ['INSERT'],
              dynamodb: { Keys: { pk: { S: [{ prefix: 'TODO#' }] } } },
            }),
          },
        ],
      },
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-dev-processworker',
      ReservedConcurrentExecutions: 2,
    });
  });

  it('holds exactly the worker grants of ADR-0017 section 11, transactional where it says so', () => {
    const tx = {
      StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    };
    const noReturn = { StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } };
    const keys = (p: string[]) => ({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': p },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    const expected: Record<string, [string[], Record<string, unknown>]> = {
      ObsReads: [['dynamodb:GetItem'], keys(['SRC#*', 'TODO#*', 'DECAUTO#*'])],
      ObsDecisionPut: [['dynamodb:PutItem'], { ...keys(['DECAUTO#*']), ...tx }],
      ObsTodoDelete: [['dynamodb:DeleteItem'], { ...keys(['TODO#*']), ...tx }],
      ObsDecisionCheck: [['dynamodb:ConditionCheckItem'], { ...keys(['DECAUTO#*']), ...noReturn }],
      InvReads: [['dynamodb:GetItem', 'dynamodb:Query'], keys(['ASSET#*', 'ID#*', 'PENDING#*'])],
      InvIdentityWrites: [
        ['dynamodb:PutItem', 'dynamodb:UpdateItem'],
        { ...keys(['ASSET#*', 'ID#*']), ...tx },
      ],
      InvTypeListing: [['dynamodb:PutItem'], { ...keys(['TYPE#*']), ...tx }],
      InvPendingMarkers: [
        ['dynamodb:DeleteItem', 'dynamodb:PutItem'],
        { ...keys(['PENDING#*']), ...tx },
      ],
      InvChecks: [['dynamodb:ConditionCheckItem'], { ...keys(['ASSET#*', 'ID#*']), ...noReturn }],
      CtlReads: [['dynamodb:GetItem'], keys(['SCHEMA', 'SOURCEREGISTRY', 'REVIEW#*'])],
      CtlRegistrations: [['dynamodb:GetItem', 'dynamodb:Query'], keys(['SOURCE#*'])],
      CtlReviewPut: [['dynamodb:PutItem'], { ...keys(['REVIEW#*']), ...tx }],
      CtlChecks: [
        ['dynamodb:ConditionCheckItem'],
        { ...keys(['SCHEMA', 'SOURCEREGISTRY']), ...noReturn },
      ],
    };
    for (const [id, [actions, condition]] of Object.entries(expected)) {
      expect([...acts(sid(id))].sort(), id).toEqual([...actions].sort());
      expect(sid(id).Condition, id).toEqual(condition);
    }
    expect(sid('ObsDecisionHousekeeping').Condition).toEqual({
      ...keys(['DECAUTO#*']),
      'ForAllValues:StringEquals': {
        'dynamodb:Attributes': ['pk', 'sk', 'archivePending', 'archivedAt', 'ttl'],
      },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    });
  });

  it('can never touch evidence, steward decisions, manual values or the archiver bookkeeping', () => {
    const dynamo = statements.filter((s) =>
      acts(s).some((a) => a.startsWith('dynamodb:') && a !== 'dynamodb:ListStreams'),
    );
    const json = JSON.stringify(dynamo);
    // No write or delete of an observation (SRC#) anywhere: INV-D1.
    for (const s of dynamo) {
      const writes = acts(s).filter((a) => /Put|Update|Delete/.test(a));
      if (writes.length) expect(JSON.stringify(s.Condition)).not.toContain('SRC#');
    }
    // MERGEENGINE arrives with the re-merge pass; nothing reads or checks it yet.
    for (const forbidden of ['DECSTEWARD', 'MANUAL#', 'SWEEP#', 'REBUILD#', 'MERGEENGINE'])
      expect(json).not.toContain(forbidden);
    expect(statements.flatMap(acts)).not.toContain('dynamodb:Scan');
    expect(statements.flatMap(acts)).not.toContain('s3:ListBucket');
    const put = sid('DecisionArchiveWrite');
    expect(JSON.stringify(put.Resource)).toContain('/decisions/auto/*');
    expect(put.Condition).toEqual({ StringEquals: { 's3:if-none-match': '*' } });
  });

  it('alarms on corruption, missing markers, validation failures, archive mismatches and failures', () => {
    for (const name of [
      'corruption',
      'missing-markers',
      'validation-failures',
      'archive-mismatches',
      'failures',
    ])
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: `muster-dev-processing-${name}`,
      });
  });
});

describe('processing gate', () => {
  it('is off by default, so no processing stack exists', () => {
    expect(parseConfig(base).processing.enabled).toBe(false);
    expect(buildApp(parseConfig(base)).processing).toBeUndefined();
  });

  it('is refused outside dev until the sweep, change log and rebuild land', () => {
    for (const environment of ['test', 'staging', 'prod'])
      expect(() => parseConfig({ ...base, environment, processing: { enabled: true } })).toThrow(
        /processing.enabled may be true only when environment is 'dev'/,
      );
    expect(() => parseConfig({ ...base, processing: { enabled: 'yes' } })).toThrow(
      /processing.enabled/,
    );
  });
});
