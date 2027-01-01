import { readFileSync } from 'node:fs';
import { Template } from 'aws-cdk-lib/assertions';
import type { Stack } from 'aws-cdk-lib';
import type { AwsSolutionsChecks } from 'cdk-nag';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { configWarnings, parseConfig } from '../lib/config.js';
import { CURRENT_RECORD_ATTRIBUTES } from '../lib/ingestion-stack.js';
import { REBUILD_PROTOCOL } from '../lib/processing-stack.js';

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
      // The field index: replaced only inside the merge's transaction.
      InvFieldIndex: [['dynamodb:DeleteItem', 'dynamodb:PutItem'], { ...keys(['IDX#*']), ...tx }],
      // The change log: appended inside the merge's transaction; never updated or deleted.
      InvChangeLog: [['dynamodb:PutItem'], { ...keys(['CHANGE#*']), ...tx }],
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
    // S3: decision archives written once; occurrence archives only read, and listed only under
    // observations/ (ADR-0018 section 6).
    const s3 = statements.filter((s) => acts(s).some((a) => a.startsWith('s3:')));
    expect(s3.map((s) => s.Sid).sort()).toEqual([
      'DecisionArchiveRead',
      'DecisionArchiveWrite',
      'OccurrenceArchiveList',
      'OccurrenceArchiveRead',
    ]);
    expect(acts(sid('OccurrenceArchiveRead'))).toEqual(['s3:GetObject']);
    expect(JSON.stringify(sid('OccurrenceArchiveRead').Resource)).toContain('/observations/*');
    expect(sid('OccurrenceArchiveList').Condition).toEqual({
      StringLike: { 's3:prefix': ['observations/*'] },
      StringEquals: { 'aws:ResourceAccount': { Ref: 'AWS::AccountId' } },
    });
    const put = sid('DecisionArchiveWrite');
    expect(JSON.stringify(put.Resource)).toContain('/decisions/auto/*');
    expect(put.Condition).toEqual({
      StringEquals: { 's3:if-none-match': '*', 'aws:ResourceAccount': { Ref: 'AWS::AccountId' } },
    });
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

  describe('the re-merge pass (ADR-0017 section 7)', () => {
    let remerge: Statement[];
    const rsid = (id: string) => remerge.find((s) => s.Sid === id)!;
    beforeAll(() => {
      const policy = Object.values(template.findResources('AWS::IAM::Policy')).find((p) =>
        String(p.Properties.PolicyName).startsWith('RemergeRoleDefaultPolicy'),
      )!;
      remerge = policy.Properties.PolicyDocument.Statement as Statement[];
    });

    it("holds exactly section 11's projection grants, writing only inside transactions", () => {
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
        ObsReads: [['dynamodb:GetItem'], keys(['SRC#*', 'DECAUTO#*', 'TODO#*'])],
        InvReads: [['dynamodb:GetItem', 'dynamodb:Query'], keys(['ASSET#*', 'PENDING#*'])],
        InvHeadIndex: [['dynamodb:Query'], keys(['H*'])],
        InvProjectionWrites: [
          ['dynamodb:PutItem', 'dynamodb:UpdateItem'],
          { ...keys(['ASSET#*']), ...tx },
        ],
        InvPendingDelete: [['dynamodb:DeleteItem'], { ...keys(['PENDING#*']), ...tx }],
        InvFieldIndex: [['dynamodb:DeleteItem', 'dynamodb:PutItem'], { ...keys(['IDX#*']), ...tx }],
        InvChangeLog: [['dynamodb:PutItem'], { ...keys(['CHANGE#*']), ...tx }],
        InvChecks: [['dynamodb:ConditionCheckItem'], { ...keys(['ASSET#*']), ...noReturn }],
        CtlReads: [['dynamodb:GetItem'], keys(['SCHEMA', 'SOURCEREGISTRY'])],
        CtlRegistrations: [['dynamodb:GetItem', 'dynamodb:Query'], keys(['SOURCE#*'])],
        CtlChecks: [
          ['dynamodb:ConditionCheckItem'],
          { ...keys(['SCHEMA', 'SOURCEREGISTRY']), ...noReturn },
        ],
        CtlCheckpoint: [
          ['dynamodb:GetItem', 'dynamodb:PutItem'],
          { ...keys(['SWEEP#process-remerge']), ...noReturn },
        ],
      };
      const dynamo = remerge.filter((s) => acts(s).some((a) => a.startsWith('dynamodb:')));
      expect(dynamo.map((s) => s.Sid).sort()).toEqual(Object.keys(expected).sort());
      for (const [id, [actions, condition]] of Object.entries(expected)) {
        expect([...acts(rsid(id))].sort(), id).toEqual([...actions].sort());
        expect(rsid(id).Condition, id).toEqual(condition);
      }
      expect(JSON.stringify(rsid('InvHeadIndex').Resource)).toMatch(/\/index\/byHead"/);
    });

    it('cannot decide, park, claim, list types, write evidence or read the stream', () => {
      const json = JSON.stringify(remerge);
      for (const forbidden of ['ID#', 'TYPE#', 'REVIEW#', 'MANUAL#', 'DECSTEWARD#', 'MERGEENGINE'])
        expect(json, forbidden).not.toContain(forbidden);
      for (const s of remerge) {
        expect(
          acts(s).filter((a) => /^s3:(Put|Delete)|dynamodb:(Scan|.*Stream)/.test(a)),
          s.Sid,
        ).toEqual([]);
        // Every write is transactional: the merge and fold commits are its only writes.
        if (
          acts(s).some((a) => /dynamodb:(Put|Update|Delete)Item/.test(a)) &&
          s.Sid !== 'CtlCheckpoint'
        )
          expect(s.Condition!.StringEquals, s.Sid).toEqual({
            'dynamodb:EnclosingOperation': 'TransactWriteItems',
          });
      }
      template.resourceCountIs('AWS::Lambda::EventSourceMapping', 1); // the worker's only
    });

    it('runs hourly, one run at a time, with retries left to the next run', () => {
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'muster-dev-remerge',
        ReservedConcurrentExecutions: 1,
        Timeout: 900,
      });
      template.hasResourceProperties('AWS::Events::Rule', {
        Name: 'muster-dev-remerge',
        ScheduleExpression: 'rate(1 hour)',
        State: 'ENABLED',
      });
      template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
        MaximumRetryAttempts: 0,
      });
      template.hasOutput('RemergeFunctionName', {});
      template.hasOutput('RemergeRoleName', {});
    });

    it('alarms when no run completes for three hours, and when a pass stays incomplete a day', () => {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: 'muster-dev-processing-remerge-heartbeat',
        MetricName: 'RemergeRuns',
        Statistic: 'SampleCount',
        EvaluationPeriods: 3,
        DatapointsToAlarm: 3,
        TreatMissingData: 'breaching',
      });
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: 'muster-dev-processing-remerge-incomplete',
        MetricName: 'RemergeBacklogAgeSeconds',
        Threshold: 86400,
        ComparisonOperator: 'GreaterThanThreshold',
      });
    });
  });
});

describe('the to-do sweep (ADR-0017 sections 2 and 12)', () => {
  let template: Template;
  let worker: Statement[];
  let sweep: Statement[];
  const policyOf = (prefix: string) =>
    Object.values(template.findResources('AWS::IAM::Policy')).find((p) =>
      String(p.Properties.PolicyName).startsWith(prefix),
    )!.Properties.PolicyDocument.Statement as Statement[];
  const keys = (p: string[]) => ({
    'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': p },
    Null: { 'dynamodb:LeadingKeys': 'false' },
  });
  const noReturn = { StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } };

  beforeAll(() => {
    const built = buildApp(parseConfig({ ...base, processing: { enabled: true } }));
    template = Template.fromStack(built.processing!);
    worker = policyOf('ProcessWorkerRoleDefaultPolicy');
    sweep = policyOf('TodoSweepRoleDefaultPolicy');
  }, 120_000);

  it("holds the stream consumer's resolver grants plus exactly its index shards and checkpoint", () => {
    const named = (ss: Statement[]) =>
      ss.filter((s) => s.Sid).sort((a, b) => (a.Sid! < b.Sid! ? -1 : 1));
    const own = ['CtlCheckpoint', 'ObsTodoIndex'];
    expect(named(sweep).filter((s) => !own.includes(s.Sid!))).toEqual(named(worker));
    // The stream consumer's named grants, exactly as before the sweep existed.
    expect(named(worker).map((s) => s.Sid)).toEqual(
      [
        'CtlChecks',
        'CtlReads',
        'CtlRegistrations',
        'CtlReviewPut',
        'DecisionArchiveRead',
        'DecisionArchiveWrite',
        'InvChangeLog',
        'InvChecks',
        'InvFieldIndex',
        'InvIdentityWrites',
        'InvPendingMarkers',
        'InvReads',
        'InvTypeListing',
        'ObsDecisionCheck',
        'ObsDecisionHousekeeping',
        'ObsDecisionPut',
        'ObsReads',
        'ObsTodoDelete',
        'OccurrenceArchiveList',
        'OccurrenceArchiveRead',
      ].sort(),
    );
    const index = sweep.find((s) => s.Sid === 'ObsTodoIndex')!;
    expect(acts(index)).toEqual(['dynamodb:Query']);
    expect(index.Condition).toEqual(keys(['T*']));
    expect(JSON.stringify(index.Resource)).toMatch(/\/index\/byArchivePending"/);
    const checkpoint = sweep.find((s) => s.Sid === 'CtlCheckpoint')!;
    expect([...acts(checkpoint)].sort()).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem']);
    expect(checkpoint.Condition).toEqual({ ...keys(['SWEEP#process-todo']), ...noReturn });
  });

  it('cannot read the stream, and the stream consumer cannot query to-do shards or write the checkpoint', () => {
    for (const s of sweep)
      expect(
        acts(s).filter((a) => /Stream/.test(a)),
        s.Sid,
      ).toEqual([]);
    const json = JSON.stringify(worker);
    expect(json).not.toContain('byArchivePending');
    expect(json).not.toContain('SWEEP#');
    expect(JSON.stringify(sweep)).not.toMatch(
      /byHead|byProjectPending|SWEEP#process-remerge|SWEEP#archive/,
    );
  });

  it('runs every 15 minutes, one run at a time, retried twice within one interval', () => {
    const fn = template.findResources('AWS::Lambda::Function', {
      Properties: { FunctionName: 'muster-dev-todosweep' },
    });
    const [logicalId, resource] = Object.entries(fn)[0]!;
    expect(resource.Properties).toMatchObject({ ReservedConcurrentExecutions: 1, Timeout: 900 });
    expect(resource.Properties.Environment.Variables).toMatchObject({
      MUSTER_OBSERVATION_HOT_DAYS: '400',
    });
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'muster-dev-todo-sweep',
      ScheduleExpression: 'rate(15 minutes)',
      State: 'ENABLED',
      Targets: [
        {
          Input: JSON.stringify({ kind: 'todo-sweep' }),
          RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 900 },
        },
      ],
    });
    template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      FunctionName: { Ref: logicalId },
      MaximumRetryAttempts: 2,
      MaximumEventAgeInSeconds: 900,
    });
    template.hasOutput('TodoSweepFunctionName', {});
    template.hasOutput('TodoSweepRoleName', {});
  });

  it('alarms after three 15-minute intervals without a completed run, and on a to-do over an hour old', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-dev-processing-todo-heartbeat',
      Namespace: 'Muster/Processing',
      MetricName: 'TodoSweepRuns',
      Dimensions: [
        { Name: 'Environment', Value: 'dev' },
        { Name: 'Prefix', Value: 'muster' },
      ],
      Statistic: 'SampleCount',
      Period: 900,
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
      TreatMissingData: 'breaching',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-dev-processing-todo-age',
      MetricName: 'OldestTodoAgeSeconds',
      Statistic: 'Maximum',
      Period: 900,
      Threshold: 3600,
      ComparisonOperator: 'GreaterThanThreshold',
      EvaluationPeriods: 1,
      TreatMissingData: 'notBreaching',
    });
  });
});

describe('the decision-archive and projection sweeps (ADR-0017 sections 10 to 12)', () => {
  let template: Template;
  let findings: string[];
  const policyOf = (t: Template, prefix: string) =>
    Object.values(t.findResources('AWS::IAM::Policy')).find((p) =>
      String(p.Properties.PolicyName).startsWith(prefix),
    )!.Properties.PolicyDocument.Statement as Statement[];
  const keys = (p: string[]) => ({
    'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': p },
    Null: { 'dynamodb:LeadingKeys': 'false' },
  });
  const noReturn = { StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } };
  const fnProps = (t: Template, name: string) =>
    Object.entries(
      t.findResources('AWS::Lambda::Function', { Properties: { FunctionName: name } }),
    )[0]!;

  beforeAll(() => {
    const built = buildApp(parseConfig({ ...base, processing: { enabled: true } }));
    template = Template.fromStack(built.processing!);
    findings = nagFindings(built.nag, built.processing!);
  }, 120_000);

  it('passes every cdk-nag AwsSolutions rule', () => {
    expect(findings).toEqual([]);
  });

  it("gives the decision-archive sweep exactly section 11's list, and nothing more", () => {
    const archive = policyOf(template, 'DecisionArchiveRoleDefaultPolicy');
    const bySid = Object.fromEntries(archive.map((s) => [s.Sid, s]));
    expect(Object.keys(bySid).sort()).toEqual(
      [
        'CtlCheckpoint',
        'DecisionArchiveRead',
        'DecisionArchiveWrite',
        'ObsDecisionHousekeeping',
        'ObsDecisionIndex',
        'ObsDecisionReads',
      ].sort(),
    );
    expect(acts(bySid.ObsDecisionIndex!)).toEqual(['dynamodb:Query']);
    expect(bySid.ObsDecisionIndex!.Condition).toEqual(keys(['D*']));
    expect(JSON.stringify(bySid.ObsDecisionIndex!.Resource)).toMatch(/\/index\/byArchivePending"/);
    expect(acts(bySid.ObsDecisionReads!)).toEqual(['dynamodb:GetItem']);
    expect(bySid.ObsDecisionReads!.Condition).toEqual(keys(['DECAUTO#*']));
    // The very same housekeeping statement the resolver roles hold.
    const worker = policyOf(template, 'ProcessWorkerRoleDefaultPolicy');
    expect(bySid.ObsDecisionHousekeeping).toEqual(
      worker.find((s) => s.Sid === 'ObsDecisionHousekeeping'),
    );
    expect(bySid.ObsDecisionHousekeeping!.Condition).toMatchObject({
      'ForAllValues:StringEquals': {
        'dynamodb:Attributes': ['pk', 'sk', 'archivePending', 'archivedAt', 'ttl'],
      },
      ...noReturn,
    });
    expect([...acts(bySid.CtlCheckpoint!)].sort()).toEqual([
      'dynamodb:GetItem',
      'dynamodb:PutItem',
    ]);
    expect(bySid.CtlCheckpoint!.Condition).toEqual({
      ...keys(['SWEEP#process-archive']),
      ...noReturn,
    });
    expect(acts(bySid.DecisionArchiveWrite!)).toEqual(['s3:PutObject']);
    expect(bySid.DecisionArchiveWrite!.Condition).toEqual({
      StringEquals: { 's3:if-none-match': '*', 'aws:ResourceAccount': { Ref: 'AWS::AccountId' } },
    });
    expect(acts(bySid.DecisionArchiveRead!)).toEqual(['s3:GetObject']);
    for (const s of [bySid.DecisionArchiveWrite!, bySid.DecisionArchiveRead!])
      expect(JSON.stringify(s.Resource)).toMatch(/\/decisions\/auto\/\*"/);
    const json = JSON.stringify(archive);
    for (const forbidden of [
      'inventory',
      'ListBucket',
      'Stream',
      'SRC#',
      'TODO#',
      'SCHEMA',
      'observations/*',
    ])
      expect(json, forbidden).not.toContain(forbidden);
  });

  it('runs the decision-archive sweep every 5 minutes, one run at a time', () => {
    const [logicalId, fn] = fnProps(template, 'muster-dev-decisionarchive');
    expect(fn.Properties).toMatchObject({ ReservedConcurrentExecutions: 1, Timeout: 300 });
    expect(Object.keys(fn.Properties.Environment.Variables)).not.toContain(
      'MUSTER_INVENTORY_TABLE',
    );
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'muster-dev-decision-archive',
      ScheduleExpression: 'rate(5 minutes)',
      State: 'ENABLED',
      Targets: [
        {
          Input: JSON.stringify({ kind: 'decision-archive' }),
          RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 300 },
        },
      ],
    });
    template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      FunctionName: { Ref: logicalId },
      MaximumRetryAttempts: 2,
      MaximumEventAgeInSeconds: 300,
    });
    template.hasOutput('DecisionArchiveFunctionName', {});
    template.hasOutput('DecisionArchiveRoleName', {});
  });

  it('alarms on no completed decision-archive run in three 5-minute intervals, and on a decision uncopied for 10 minutes', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-dev-processing-decision-archive-heartbeat',
      MetricName: 'DecisionArchiveSweepRuns',
      Dimensions: [
        { Name: 'Environment', Value: 'dev' },
        { Name: 'Prefix', Value: 'muster' },
      ],
      Statistic: 'SampleCount',
      Period: 300,
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
      TreatMissingData: 'breaching',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-dev-processing-decision-archive-age',
      MetricName: 'OldestUnarchivedDecisionAgeSeconds',
      Statistic: 'Maximum',
      Period: 300,
      Threshold: 600,
      ComparisonOperator: 'GreaterThanThreshold',
      EvaluationPeriods: 1,
      TreatMissingData: 'notBreaching',
    });
  });

  it("gives the projection sweep the re-merge pass's projection grants, with its own index shards and checkpoint", () => {
    const named = (ss: Statement[]) =>
      ss.filter((s) => s.Sid).sort((a, b) => (a.Sid! < b.Sid! ? -1 : 1));
    const sweep = policyOf(template, 'ProjectionSweepRoleDefaultPolicy');
    const remerge = policyOf(template, 'RemergeRoleDefaultPolicy');
    const shared = (ss: Statement[]) =>
      named(ss).filter(
        (s) => !['CtlCheckpoint', 'InvHeadIndex', 'InvProjectPendingIndex'].includes(s.Sid!),
      );
    expect(shared(sweep)).toEqual(shared(remerge));
    const index = sweep.find((s) => s.Sid === 'InvProjectPendingIndex')!;
    expect(acts(index)).toEqual(['dynamodb:Query']);
    expect(index.Condition).toEqual(keys(['Q*']));
    expect(JSON.stringify(index.Resource)).toMatch(/\/index\/byProjectPending"/);
    const checkpoint = sweep.find((s) => s.Sid === 'CtlCheckpoint')!;
    expect(checkpoint.Condition).toEqual({ ...keys(['SWEEP#process-project']), ...noReturn });
    expect(JSON.stringify(sweep)).not.toMatch(
      /byHead|byArchivePending|SWEEP#process-remerge|Stream/,
    );
    expect(JSON.stringify(remerge)).not.toMatch(/byProjectPending|SWEEP#process-project/);
    // Nothing else can query the new index.
    for (const prefix of ['ProcessWorkerRole', 'TodoSweepRole', 'DecisionArchiveRole'])
      expect(JSON.stringify(policyOf(template, prefix)), prefix).not.toContain('byProjectPending');
  });

  it('runs the projection sweep every 15 minutes, one run at a time', () => {
    const [logicalId, fn] = fnProps(template, 'muster-dev-projectionsweep');
    expect(fn.Properties).toMatchObject({ ReservedConcurrentExecutions: 1, Timeout: 900 });
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'muster-dev-projection-sweep',
      ScheduleExpression: 'rate(15 minutes)',
      State: 'ENABLED',
      Targets: [
        {
          Input: JSON.stringify({ kind: 'projection-sweep' }),
          RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 900 },
        },
      ],
    });
    template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      FunctionName: { Ref: logicalId },
      MaximumRetryAttempts: 2,
      MaximumEventAgeInSeconds: 900,
    });
    template.hasOutput('ProjectionSweepFunctionName', {});
    template.hasOutput('ProjectionSweepRoleName', {});
  });

  it('alarms on no completed projection run in three 15-minute intervals, and on an asset out of date for an hour', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-dev-processing-projection-heartbeat',
      MetricName: 'ProjectionSweepRuns',
      Statistic: 'SampleCount',
      Period: 900,
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
      TreatMissingData: 'breaching',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-dev-processing-projection-age',
      MetricName: 'OldestProjectPendingAgeSeconds',
      Statistic: 'Maximum',
      Period: 900,
      Threshold: 3600,
      ComparisonOperator: 'GreaterThanThreshold',
      TreatMissingData: 'notBreaching',
    });
  });

  it('keeps the decision-archive sweep running while paused, and pauses the projection sweep', () => {
    const paused = Template.fromStack(
      buildApp(parseConfig({ ...base, processing: { enabled: true, paused: true } })).processing!,
    );
    expect(
      fnProps(paused, 'muster-dev-decisionarchive')[1].Properties.ReservedConcurrentExecutions,
    ).toBe(1);
    paused.hasResourceProperties('AWS::Events::Rule', {
      Name: 'muster-dev-decision-archive',
      State: 'ENABLED',
    });
    expect(
      fnProps(paused, 'muster-dev-projectionsweep')[1].Properties.ReservedConcurrentExecutions,
    ).toBe(0);
    paused.hasResourceProperties('AWS::Events::Rule', {
      Name: 'muster-dev-projection-sweep',
      State: 'DISABLED',
    });
  });
});

describe('processing gate', () => {
  it('is off by default, so no processing stack exists', () => {
    expect(parseConfig(base).processing.enabled).toBe(false);
    expect(buildApp(parseConfig(base)).processing).toBeUndefined();
  });

  // One test per environment: each builds the whole app, and four builds in one test ran past the
  // time limit on a slow CI machine.
  it.each(['dev', 'test', 'staging', 'prod'])(
    'is allowed in the %s environment since the release checks landed (#87)',
    (environment) => {
      const config = parseConfig({ ...base, environment, processing: { enabled: true } });
      expect(config.processing.enabled).toBe(true);
      expect(buildApp(config).processing).toBeDefined();
    },
  );

  it('refuses a processing.enabled that is not true or false', () => {
    expect(() => parseConfig({ ...base, processing: { enabled: 'yes' } })).toThrow(
      /processing.enabled/,
    );
  });

  it('warns when a deployment that keeps its data processes with alarms that notify no one', () => {
    const kept = { ...base, environment: 'prod', removalPolicy: 'retain' };
    const warned = (c: Record<string, unknown>) =>
      configWarnings(parseConfig(c)).filter((w) => w.startsWith('processing is on'));
    expect(warned({ ...kept, processing: { enabled: true } })).toEqual([
      'processing is on, but its alarms notify no one: set alarms.topicArn (docs/operations/deployment.md, Alarm notifications)',
    ]);
    expect(warned(kept)).toEqual([]);
    expect(warned({ ...base, processing: { enabled: true } })).toEqual([]);
    expect(
      warned({
        ...kept,
        region: 'us-east-1',
        processing: { enabled: true },
        alarms: { topicArn: 'arn:aws:sns:us-east-1:123456789012:alarms' },
      }),
    ).toEqual([]);
  });
});

describe('processing paused and the temporary rebuild runner (ADR-0017 section 13)', () => {
  let template: Template;
  let findings: string[];
  let statements: Statement[];
  let built: ReturnType<typeof buildApp>;
  const sid = (id: string) => statements.find((s) => s.Sid === id)!;
  const config = {
    ...base,
    processing: { enabled: true, paused: true },
    rebuild: { enabled: true, targetGeneration: 2 },
  };

  beforeAll(() => {
    built = buildApp(parseConfig(config));
    template = Template.fromStack(built.processing!);
    findings = nagFindings(built.nag, built.processing!);
    const policy = Object.values(template.findResources('AWS::IAM::Policy')).find((p) =>
      String(p.Properties.PolicyName).startsWith('RebuildRoleDefaultPolicy'),
    )!;
    statements = policy.Properties.PolicyDocument.Statement as Statement[];
  }, 120_000);

  it('passes every cdk-nag AwsSolutions rule', () => {
    expect(findings).toEqual([]);
  });

  it('quiesces the worker: stream mapping disabled, reserved concurrency zero', () => {
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', { Enabled: false });
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-dev-processworker',
      ReservedConcurrentExecutions: 0,
    });
    template.hasOutput('Paused', { Value: 'true' });
  });

  it('quiesces the re-merge pass too: schedule disabled, reserved concurrency zero', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-dev-remerge',
      ReservedConcurrentExecutions: 0,
    });
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'muster-dev-remerge',
      State: 'DISABLED',
    });
  });

  it('quiesces the to-do sweep too: schedule disabled, reserved concurrency zero', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-dev-todosweep',
      ReservedConcurrentExecutions: 0,
    });
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'muster-dev-todo-sweep',
      State: 'DISABLED',
    });
  });

  it('runs one invocation per shard at a time, for up to 15 minutes, into the target generation', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-dev-rebuild',
      Timeout: 900,
      ReservedConcurrentExecutions: 32,
      Environment: {
        Variables: {
          MUSTER_REBUILD_TARGET_TABLE: 'muster-dev-inventory-g2',
          MUSTER_REBUILD_LIVE_TABLE: 'muster-dev-inventory-g1',
          MUSTER_REBUILD_SHARDS: '32',
        },
      },
    });
    const four = buildApp(parseConfig({ ...config, rebuild: { ...config.rebuild, shards: 4 } }));
    Template.fromStack(four.processing!).hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-dev-rebuild',
      ReservedConcurrentExecutions: 4,
    });
    for (const bad of [0, 257, 1.5])
      expect(() => parseConfig({ ...config, rebuild: { ...config.rebuild, shards: bad } })).toThrow(
        /rebuild.shards/,
      );
    template.hasOutput('RebuildTargetTable', { Value: 'muster-dev-inventory-g2' });
    // The storage stack holds both generations while the rebuild runs.
    const tables = Object.values(
      Template.fromStack(built.storage).findResources('AWS::DynamoDB::Table'),
    ).map((t) => t.Properties.TableName);
    expect(tables).toEqual(
      expect.arrayContaining(['muster-dev-inventory-g1', 'muster-dev-inventory-g2']),
    );
    // Only the target carries the leftover proof: its generation and this stack's id.
    const byName = Object.values(
      Template.fromStack(built.storage).findResources('AWS::DynamoDB::Table'),
    );
    const tagsOf = (name: string) =>
      Object.fromEntries(
        (byName.find((t) => t.Properties.TableName === name)!.Properties.Tags ?? []).map(
          (tag: { Key: string; Value: unknown }) => [tag.Key, tag.Value],
        ),
      );
    expect(tagsOf('muster-dev-inventory-g2')).toMatchObject({
      'muster:rebuild-target': 'g2',
      'muster:stack-id': { Ref: 'AWS::StackId' },
    });
    expect(tagsOf('muster-dev-inventory-g1')).not.toHaveProperty('muster:rebuild-target');
    expect(tagsOf('muster-dev-inventory-g1')).not.toHaveProperty('muster:stack-id');
  });

  it('keeps one log group for every rebuild, whether or not the runner is deployed', () => {
    const groups = (t: Template) =>
      Object.entries(t.findResources('AWS::Logs::LogGroup')).filter(([, r]) =>
        String(r.Properties.LogGroupName).includes('rebuild'),
      );
    const withRunner = groups(template);
    expect(withRunner).toHaveLength(1);
    expect(withRunner[0]![1].Properties.LogGroupName).toBe('/muster/dev/rebuildruns');
    const without: Partial<typeof config> = { ...config };
    delete without.rebuild;
    const plain = Template.fromStack(buildApp(parseConfig(without)).processing!);
    expect(Object.keys(plain.findResources('AWS::Lambda::Function')).join()).not.toMatch(/Rebuild/);
    // The very same resource, so a deploy that adds or removes the runner never touches it.
    expect(groups(plain)).toEqual(withRunner);
    // The runner writes there, and may write to no other group.
    const [id] = withRunner[0]!;
    const fn = Object.values(template.findResources('AWS::Lambda::Function')).find(
      (f) => f.Properties.FunctionName === 'muster-dev-rebuild',
    )!;
    expect(fn.Properties.LoggingConfig.LogGroup).toEqual({ Ref: id });
    const role = Object.values(template.findResources('AWS::IAM::Role')).find((r) =>
      String(r.Properties.Description).includes('Rebuild'),
    )!;
    expect(role.Properties.Policies[0].PolicyDocument.Statement[0].Resource).toEqual({
      'Fn::GetAtt': [id, 'Arn'],
    });
  });

  it('its role trusts only the Lambda service acting for this one function', () => {
    const role = Object.values(template.findResources('AWS::IAM::Role')).find((r) =>
      String(r.Properties.Description).includes('Rebuild'),
    )!;
    const trust = role.Properties.AssumeRolePolicyDocument.Statement;
    expect(trust).toHaveLength(1);
    expect(trust[0].Principal).toEqual({ Service: 'lambda.amazonaws.com' });
    expect(trust[0].Condition.StringEquals['aws:SourceAccount']).toEqual({ Ref: 'AWS::AccountId' });
    expect(JSON.stringify(trust[0].Condition.ArnEquals['aws:SourceArn'])).toContain(
      ':function:muster-dev-rebuild',
    );
  });

  it('holds exactly the rebuild grants: reads everywhere, writes only to the target and its run', () => {
    const keys = (p: string[]) => ({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': p },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    const noReturn = { StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } };
    const expected: Record<string, [string[], Record<string, unknown>]> = {
      TargetReads: [
        ['dynamodb:GetItem', 'dynamodb:Query'],
        keys(['ASSET#*', 'ID#*', 'TYPE#*', 'CHANGE#*']),
      ],
      // Whose table it is: that one key, read, and put only in the claim's transaction.
      TargetOwnerRead: [['dynamodb:GetItem'], keys(['REBUILD#OWNER'])],
      TargetOwnerPut: [
        ['dynamodb:PutItem'],
        {
          ...keys(['REBUILD#OWNER']),
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
          ...noReturn,
        },
      ],
      TargetWrites: [
        ['dynamodb:PutItem', 'dynamodb:UpdateItem'],
        { ...keys(['ASSET#*', 'ID#*', 'TYPE#*']), ...noReturn },
      ],
      TargetIndexPuts: [
        ['dynamodb:PutItem'],
        {
          ...keys(['IDX#*']),
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
          ...noReturn,
        },
      ],
      TargetChecks: [['dynamodb:ConditionCheckItem'], { ...keys(['ASSET#*']), ...noReturn }],
      // Belief history: copied and appended, never updated or deleted.
      TargetChangeLog: [['dynamodb:PutItem'], { ...keys(['CHANGE#*']), ...noReturn }],
      // The live table, read-only: its change log, and current records' own attributes.
      LiveHistoryReads: [['dynamodb:Query'], keys(['CHANGE#*'])],
      LiveCurrentReads: [
        ['dynamodb:GetItem'],
        {
          ...keys(['ASSET#*']),
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': CURRENT_RECORD_ATTRIBUTES },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      ],
      ObsScan: [
        ['dynamodb:Scan'],
        {
          'ForAllValues:StringEquals': {
            'dynamodb:Attributes': ['pk', 'sk', 'instance', 'receivedAt', 'decision'],
          },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      ],
      ObsReads: [['dynamodb:GetItem'], keys(['SRC#*', 'DECAUTO#*'])],
      CtlReads: [['dynamodb:GetItem'], keys(['SCHEMA', 'SOURCEREGISTRY', 'REVIEW#*', 'REBUILD#*'])],
      CtlQueries: [['dynamodb:Query'], keys(['SOURCE#*', 'REVIEW#*'])],
      CtlChecks: [
        ['dynamodb:ConditionCheckItem'],
        { ...keys(['SCHEMA', 'SOURCEREGISTRY']), ...noReturn },
      ],
      CtlRunWrite: [['dynamodb:PutItem'], { ...keys(['REBUILD#*']), ...noReturn }],
    };
    for (const [id, [actions, condition]] of Object.entries(expected)) {
      expect([...acts(sid(id))].sort(), id).toEqual([...actions].sort());
      expect(sid(id).Condition, id).toEqual(condition);
    }
    // The target's description, for its table id, which a table made again does not have. That action
    // has no key to limit it by; it returns no item, and no other table may be described.
    expect(sid('TargetIdentity')).toMatchObject({ Action: 'dynamodb:DescribeTable' });
    expect(JSON.stringify(sid('TargetIdentity').Resource)).toMatch(
      /table\/muster-dev-inventory-g2"[^/]*$/,
    );
    expect(statements.filter((s) => acts(s).includes('dynamodb:DescribeTable'))).toHaveLength(1);
    // Every DynamoDB write lands on the target table, or the run's own item in control.
    for (const s of statements.filter((x) => acts(x).some((a) => /Put|Update|Delete/.test(a)))) {
      const resource = JSON.stringify(s.Resource);
      if (s.Sid === 'CtlRunWrite') expect(resource).not.toContain('inventory');
      else expect(resource, s.Sid).toContain('table/muster-dev-inventory-g2');
    }
    const all = statements.flatMap(acts);
    for (const a of [
      'dynamodb:DeleteItem',
      's3:PutObject',
      's3:DeleteObject',
      'dynamodb:BatchWriteItem',
    ])
      expect(all).not.toContain(a);
    // The live table: only the two read-only history grants name it.
    expect(
      statements.filter((s) => JSON.stringify(s).includes('inventory-g1')).map((s) => s.Sid),
    ).toEqual(['LiveHistoryReads', 'LiveCurrentReads']);
    for (const name of ['LiveHistoryReads', 'LiveCurrentReads']) {
      expect(JSON.stringify(sid(name).Resource), name).toContain('table/muster-dev-inventory-g1"');
      expect(JSON.stringify(sid(name).Resource), name).not.toContain('inventory-g2');
    }
    expect(CURRENT_RECORD_ATTRIBUTES).not.toContain('values');
    expect(CURRENT_RECORD_ATTRIBUTES).not.toContain('origins');
    expect(sid('EvidenceList').Condition).toEqual({
      StringLike: { 's3:prefix': ['decisions/auto/*', 'observations/*'] },
      StringEquals: { 'aws:ResourceAccount': { Ref: 'AWS::AccountId' } },
    });
    expect(JSON.stringify(sid('EvidenceRead').Resource)).toContain('/observations/*');
  });

  it('nothing in Muster may invoke the rebuild function or pass its role', () => {
    for (const stack of [built.storage, built.ingestion, built.archive, built.processing!]) {
      const t = Template.fromStack(stack);
      // No identity policy anywhere grants invoking a function or passing a role.
      const policies = JSON.stringify([
        t.findResources('AWS::IAM::Policy'),
        t.findResources('AWS::IAM::ManagedPolicy'),
        Object.values(t.findResources('AWS::IAM::Role')).map((r) => r.Properties.Policies ?? []),
      ]);
      expect(policies, stack.stackName).not.toMatch(/lambda:Invoke|lambda:\*|iam:PassRole|iam:\*/);
      // Resource permissions exist only for the API's own functions, never for the rebuild.
      for (const perm of Object.values(t.findResources('AWS::Lambda::Permission')))
        expect(JSON.stringify(perm.Properties.FunctionName), stack.stackName).not.toMatch(
          /Rebuild/,
        );
    }
    // The processing stack's only invoke permissions: the schedules of the re-merge pass and the
    // three sweeps.
    const perms = Object.values(template.findResources('AWS::Lambda::Permission'));
    expect(perms).toHaveLength(4);
    for (const p of perms) expect(p.Properties.Principal).toBe('events.amazonaws.com');
    expect(perms.map((p) => JSON.stringify(p.Properties.FunctionName)).sort()).toEqual([
      expect.stringMatching(/DecisionArchive/),
      expect.stringMatching(/ProjectionSweep/),
      expect.stringMatching(/Remerge/),
      expect.stringMatching(/TodoSweep/),
    ]);
  });

  it('exists only while rebuild.enabled is set', () => {
    const off = buildApp(parseConfig({ ...config, rebuild: { enabled: false } }));
    const t = Template.fromStack(off.processing!);
    expect(JSON.stringify(t.toJSON())).not.toContain('muster-dev-rebuild');
    expect(off.processing!.rebuildFunction).toBeUndefined();
  });
});

describe('inventory tables are found by name, never through an export', () => {
  it('lets the live generation change without a stuck CloudFormation export', () => {
    const built = buildApp(
      parseConfig({
        ...base,
        processing: { enabled: true },
        inventory: { tableGeneration: 3, retainedGenerations: [2] },
      }),
    );
    const storage = Template.fromStack(built.storage).toJSON();
    const exports = Object.values(storage.Outputs ?? {})
      .map((o) => JSON.stringify((o as { Export?: unknown }).Export ?? ''))
      .join(' ');
    expect(exports).not.toMatch(/Inventory/);
    const tables = Object.values(
      Template.fromStack(built.storage).findResources('AWS::DynamoDB::Table'),
    ).map((t) => t.Properties.TableName);
    expect(tables).toEqual(
      expect.arrayContaining(['muster-dev-inventory-g3', 'muster-dev-inventory-g2']),
    );
    expect(tables).not.toContain('muster-dev-inventory-g1');
    for (const stack of [built.ingestion, built.processing!]) {
      const json = JSON.stringify(Template.fromStack(stack).toJSON());
      expect(json).toContain('muster-dev-inventory-g3');
      expect(json).not.toMatch(/ImportValue[^}]*Inventory/);
    }
  });
});

it('names one version of the rebuild in the runner, its stack and the script that drives it', () => {
  const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  expect(
    /^export const RUN_VERSION = (\d+);$/m.exec(read('backend/src/rebuild/claim.ts'))?.[1],
  ).toBe(REBUILD_PROTOCOL);
  expect(/^PROTOCOL=(\d+)$/m.exec(read('scripts/rebuild.sh'))?.[1]).toBe(REBUILD_PROTOCOL);
});
