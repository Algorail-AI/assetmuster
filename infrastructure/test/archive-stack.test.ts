import { Match, Template } from 'aws-cdk-lib/assertions';
import type { Stack } from 'aws-cdk-lib';
import type { AwsSolutionsChecks } from 'cdk-nag';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { HOUSEKEEPING_ATTRIBUTES } from '../lib/archive-stack.js';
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
  environment: 'test',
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
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, Record<string, unknown>>;
}
const acts = (st: Statement) => (Array.isArray(st.Action) ? st.Action : [st.Action]);

function policyStatements(template: Template, prefix: string): Statement[] {
  const policies = Object.values(template.findResources('AWS::IAM::Policy')).map(
    (p) => p.Properties as { PolicyName: string; PolicyDocument: { Statement: Statement[] } },
  );
  return policies
    .filter((p) => p.PolicyName.startsWith(prefix))
    .flatMap((p) => p.PolicyDocument.Statement);
}

describe('archive stack', () => {
  let template: Template;
  let findings: string[];
  let statements: Statement[];
  let json: string;

  beforeAll(() => {
    const { archive, nag } = buildApp(parseConfig(base));
    template = Template.fromStack(archive);
    findings = nagFindings(nag, archive);
    statements = policyStatements(template, 'ArchiverRoleDefaultPolicy');
    json = JSON.stringify(template.toJSON());
  }, 120_000);

  const sid = (s: string) => statements.find((st) => st.Sid === s)!;

  it('passes every cdk-nag AwsSolutions rule', () => {
    expect(findings).toEqual([]);
  });

  it('allows exactly one kind of observation write: the housekeeping update on SRC# partitions', () => {
    const writes = statements.filter((st) =>
      acts(st).some((a) => /^dynamodb:(Put|Update|Delete|BatchWrite|TransactWrite)/.test(a)),
    );
    // The only DynamoDB writes are the housekeeping update and the sweep checkpoint.
    expect(writes.map((st) => st.Sid).sort()).toEqual(['HousekeepingUpdate', 'SweepCheckpoints']);
    const update = sid('HousekeepingUpdate');
    expect(acts(update)).toEqual(['dynamodb:UpdateItem']);
    expect(JSON.stringify(update.Resource)).toContain('Observations');
    expect(update.Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*'] },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': HOUSEKEEPING_ATTRIBUTES },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    });
    // Evidence attributes are never in the allowed list.
    for (const evidence of ['observation', 'receivedAt', 'observedAt', 'sourceId', 'assetId'])
      expect(HOUSEKEEPING_ATTRIBUTES).not.toContain(evidence);
  });

  it('limits reads to observation items and queries to the pending index', () => {
    expect(sid('ReadObservation').Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*'] },
    });
    const query = sid('QueryPendingIndex');
    expect(acts(query)).toEqual(['dynamodb:Query']);
    expect(JSON.stringify(query.Resource)).toContain('/index/byArchivePending');
    const all = statements.flatMap(acts);
    expect(all).not.toContain('dynamodb:Scan');
    expect(all.some((a) => a === 'dynamodb:*' || a === 's3:*' || a === 's3:DeleteObject')).toBe(
      false,
    );
  });

  it('writes archives only once, only under observations/, and lists only that prefix', () => {
    const put = sid('WriteArchiveOnce');
    expect(acts(put)).toEqual(['s3:PutObject']);
    expect(put.Condition).toEqual({ StringEquals: { 's3:if-none-match': '*' } });
    expect(JSON.stringify(put.Resource)).toContain('/observations/*');
    expect(JSON.stringify(sid('ReadArchive').Resource)).toContain('/observations/*');
    expect(sid('ListArchives').Condition).toEqual({
      StringLike: { 's3:prefix': ['observations/*'] },
    });
  });

  it('touches the control table only at the sweep checkpoint partition', () => {
    const cp = sid('SweepCheckpoints');
    expect(acts(cp).sort()).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem']);
    expect(JSON.stringify(cp.Resource)).toContain('Control');
    expect(cp.Condition).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['SWEEP#archive'] },
    });
  });

  it('reads the observations stream with an INSERT/SRC# filter, partial-batch retries, and a dead-letter queue', () => {
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      BisectBatchOnFunctionError: true,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      MaximumRetryAttempts: 5,
      DestinationConfig: { OnFailure: { Destination: Match.anyValue() } },
      FilterCriteria: {
        Filters: [
          {
            Pattern: JSON.stringify({
              eventName: ['INSERT'],
              dynamodb: { Keys: { pk: { S: [{ prefix: 'SRC#' }] } } },
            }),
          },
        ],
      },
    });
    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'muster-test-archiver-dlq',
      SqsManagedSseEnabled: true,
    });
  });

  it('never lets Lambda retry a sweep, so runs cannot overlap', () => {
    template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      MaximumRetryAttempts: 0,
    });
  });

  it('runs the sweep hourly with a fixed sweep event', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      ScheduleExpression: 'rate(1 hour)',
      Targets: [Match.objectLike({ Input: JSON.stringify({ kind: 'sweep' }) })],
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-test-archiver',
      Timeout: 900,
      Environment: {
        Variables: Match.objectLike({
          MUSTER_OBSERVATION_HOT_DAYS: '400',
          MUSTER_SWEEP_MAX_ITEMS: '5000',
          MUSTER_SWEEP_TIME_BUDGET_SECONDS: '600',
        }),
      },
    });
  });

  it('has the four alarms, with a wall-clock heartbeat that treats silence as breaching', () => {
    template.resourceCountIs('AWS::CloudWatch::Alarm', 4);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-test-archive-heartbeat',
      MetricName: 'SweepHeartbeat',
      Namespace: 'Muster/Archive',
      Dimensions: [{ Name: 'Environment', Value: 'test' }],
      Statistic: 'SampleCount',
      Period: 3600,
      EvaluationPeriods: 3,
      DatapointsToAlarm: 2,
      TreatMissingData: 'breaching',
      EvaluationWindow: { WallClockWindow: { Timezone: 'UTC' } },
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-test-archive-content-mismatch',
      MetricName: 'ContentMismatches',
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-test-archive-backlog-age',
      MetricName: 'OldestPendingAgeSeconds',
      Threshold: 86400,
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-test-archive-incomplete-pass',
      MetricName: 'SweepHeartbeat',
      Statistic: 'Minimum',
      Threshold: 16,
      ComparisonOperator: 'LessThanThreshold',
    });
  });

  it('has no legacy conversion function unless configured', () => {
    expect(json).not.toContain('archiveconvert');
    expect(statements.flatMap(acts).some((a) => a.startsWith('kms:'))).toBe(false);
  });

  it('contains no partition, region, or account literals', () => {
    expect(json).not.toMatch(/arn:aws(-[a-z]+)?:/);
    expect(json).not.toMatch(/\b[0-9]{12}\b/);
    expect(json).not.toMatch(/(us|eu|ap|ca|sa|me|af)-(gov-)?[a-z]+-[0-9]/);
  });
});

describe('archive stack with the legacy conversion and a customer-managed key', () => {
  let template: Template;
  let findings: string[];

  beforeAll(() => {
    const { archive, nag } = buildApp(
      parseConfig({
        ...base,
        encryption: { customerManagedKey: true },
        archive: { legacyConversion: true },
      }),
    );
    template = Template.fromStack(archive);
    findings = nagFindings(nag, archive);
  }, 120_000);

  it('passes every cdk-nag AwsSolutions rule', () => {
    expect(findings).toEqual([]);
  });

  it('gives the conversion its own role: a projected scan and the conditional conversion update only', () => {
    const st = policyStatements(template, 'ArchiveConvertRoleDefaultPolicy');
    const byId = (s: string) => st.find((x) => x.Sid === s)!;
    expect(acts(byId('ScanForLegacy'))).toEqual(['dynamodb:Scan']);
    // Whole-item reads are refused: Select must be present and SPECIFIC_ATTRIBUTES.
    expect(byId('ScanForLegacy').Condition).toMatchObject({
      StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
    });
    expect(acts(byId('ProbeConverted'))).toEqual(['dynamodb:GetItem']);
    expect(byId('ProbeConverted').Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*'] },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'instance'] },
      StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
    });
    const update = byId('Convert');
    expect(acts(update)).toEqual(['dynamodb:UpdateItem']);
    expect(update.Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*'] },
      'ForAllValues:StringEquals': {
        'dynamodb:Attributes': ['pk', 'sk', 'ttl', 'instance', 'archivePending'],
      },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    });
    expect(st.flatMap(acts).some((a) => a.startsWith('s3:'))).toBe(false);
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-test-archiveconvert',
      ReservedConcurrentExecutions: 1,
    });
  });

  it('lets both functions use the data key', () => {
    for (const prefix of ['ArchiverRoleDefaultPolicy', 'ArchiveConvertRoleDefaultPolicy']) {
      const key = policyStatements(template, prefix).find((s) => s.Sid === 'DataKey')!;
      expect(acts(key).sort()).toEqual([
        'kms:Decrypt',
        'kms:DescribeKey',
        'kms:Encrypt',
        'kms:GenerateDataKey',
      ]);
    }
  });
});
