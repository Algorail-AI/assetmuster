import { CfnOutput, Duration, Fn, Stack, type StackProps, Tags, Validations } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { DynamoEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import type { Construct } from 'constructs';
import type { DeploymentConfig } from './config.js';
import { musterFunction } from './function.js';
import type { StorageStack } from './storage-stack.js';

export interface ProcessingStackProps extends StackProps {
  config: DeploymentConfig;
  storage: StorageStack;
}

/** Must match backend/src/processing/metrics.ts. */
export const PROCESSING_METRIC_NAMESPACE = 'Muster/Processing';
/** The decision item's only standalone write: archive housekeeping (ADR-0017 section 10). */
export const DECISION_HOUSEKEEPING_ATTRIBUTES = ['pk', 'sk', 'archivePending', 'archivedAt', 'ttl'];

/**
 * The processing pipeline's stream consumer (ADR-0017): decides each to-do, archives the
 * decision, and projects the asset. Its role holds exactly the worker grants of section 11, as
 * pairs of action and key prefix, with transactional writes only where the ADR says so.
 *
 * Deployed only when `processing.enabled` is set, which configuration allows in dev alone until
 * the to-do sweep, the change log and rebuild land.
 */
export class ProcessingStack extends Stack {
  readonly workerFunction: NodejsFunction;

  constructor(scope: Construct, id: string, props: ProcessingStackProps) {
    super(scope, id, props);
    const { config, storage } = props;
    const name = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;
    Tags.of(this).add('muster:environment', config.environment);
    Tags.of(this).add('muster:component', 'processing');

    const observations = storage.observationsTable;
    const inventory = storage.inventoryTable;
    const control = storage.controlTable;
    const evidenceArn = Fn.importValue(storage.evidenceBucketArnExportName);

    this.workerFunction = musterFunction(
      this,
      'ProcessWorker',
      'processing/handler.ts',
      config,
      {
        MUSTER_ENVIRONMENT: config.environment,
        MUSTER_OBSERVATIONS_TABLE: observations.tableName,
        MUSTER_INVENTORY_TABLE: inventory.tableName,
        MUSTER_CONTROL_TABLE: control.tableName,
        MUSTER_EVIDENCE_BUCKET: storage.evidenceBucket.bucketName,
        MUSTER_OBSERVATION_HOT_DAYS: String(config.retention.observationHotDays),
        NODE_OPTIONS: '--enable-source-maps',
        ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
      },
      { timeout: Duration.minutes(2), reservedConcurrentExecutions: 2 },
    );
    const fn = this.workerFunction;

    // Grants are exact pairs of action and prefix (section 11). Every grant except the stream's
    // carries a leading-key condition that fails closed when the key is absent.
    const keys = (prefixes: string[]) => ({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': prefixes },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    const transactionOnly = {
      StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    };
    const grant = (
      sid: string,
      actions: string[],
      tableArn: string,
      prefixes: string[],
      extra: Record<string, unknown> = {},
    ) =>
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid,
          actions,
          resources: [tableArn],
          conditions: { ...keys(prefixes), ...extra },
        }),
      );

    // ----- Observations table
    grant('ObsReads', ['dynamodb:GetItem'], observations.tableArn, [
      'SRC#*',
      'TODO#*',
      'DECAUTO#*',
    ]);
    grant(
      'ObsDecisionPut',
      ['dynamodb:PutItem'],
      observations.tableArn,
      ['DECAUTO#*'],
      transactionOnly,
    );
    grant(
      'ObsTodoDelete',
      ['dynamodb:DeleteItem'],
      observations.tableArn,
      ['TODO#*'],
      transactionOnly,
    );
    // A failed condition check must not return the item either (section 11).
    const noReturn = { StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } };
    grant(
      'ObsDecisionCheck',
      ['dynamodb:ConditionCheckItem'],
      observations.tableArn,
      ['DECAUTO#*'],
      noReturn,
    );
    grant(
      'ObsDecisionHousekeeping',
      ['dynamodb:UpdateItem'],
      observations.tableArn,
      ['DECAUTO#*'],
      {
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': DECISION_HOUSEKEEPING_ATTRIBUTES },
        StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
      },
    );

    // ----- Inventory table
    grant('InvReads', ['dynamodb:GetItem', 'dynamodb:Query'], inventory.tableArn, [
      'ASSET#*',
      'ID#*',
      'PENDING#*',
    ]);
    grant(
      'InvIdentityWrites',
      ['dynamodb:PutItem', 'dynamodb:UpdateItem'],
      inventory.tableArn,
      ['ASSET#*', 'ID#*'],
      transactionOnly,
    );
    grant('InvTypeListing', ['dynamodb:PutItem'], inventory.tableArn, ['TYPE#*'], transactionOnly);
    grant(
      'InvPendingMarkers',
      ['dynamodb:PutItem', 'dynamodb:DeleteItem'],
      inventory.tableArn,
      ['PENDING#*'],
      transactionOnly,
    );
    grant(
      'InvChecks',
      ['dynamodb:ConditionCheckItem'],
      inventory.tableArn,
      ['ASSET#*', 'ID#*'],
      noReturn,
    );

    // ----- Control table. MERGEENGINE is not granted yet: the merge-engine activation marker
    // and its check arrive with the re-merge pass (ADR-0017 section 7).
    grant('CtlReads', ['dynamodb:GetItem'], control.tableArn, [
      'SCHEMA',
      'SOURCEREGISTRY',
      'REVIEW#*',
    ]);
    grant('CtlRegistrations', ['dynamodb:GetItem', 'dynamodb:Query'], control.tableArn, [
      'SOURCE#*',
    ]);
    grant('CtlReviewPut', ['dynamodb:PutItem'], control.tableArn, ['REVIEW#*'], transactionOnly);
    grant(
      'CtlChecks',
      ['dynamodb:ConditionCheckItem'],
      control.tableArn,
      ['SCHEMA', 'SOURCEREGISTRY'],
      noReturn,
    );

    // ----- Evidence bucket: decision archives only, write-once, no listing
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'DecisionArchiveWrite',
        actions: ['s3:PutObject'],
        resources: [`${evidenceArn}/decisions/auto/*`],
        conditions: { StringEquals: { 's3:if-none-match': '*' } },
      }),
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'DecisionArchiveRead',
        actions: ['s3:GetObject'],
        resources: [`${evidenceArn}/decisions/auto/*`],
      }),
    );
    Validations.of(fn.role as unknown as Construct).acknowledge({
      id: `AwsSolutions-IAM5[Resource::${storage.evidenceBucketArnExportName}/decisions/auto/*]`,
      reason:
        'Object reads and write-once writes need an object-level wildcard; it is limited to the decisions/auto/ prefix, and writes require If-None-Match.',
    });
    if (storage.key) {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'DataKey',
          actions: ['kms:Encrypt', 'kms:Decrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
          resources: [storage.key.keyArn],
        }),
      );
    }

    // ----- Stream: to-do inserts only (section 12). No dead-letter queue: the to-do is the
    // durable work token, and a lost stream record costs latency, never correctness.
    fn.addEventSource(
      new DynamoEventSource(observations, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 10,
        maxBatchingWindow: Duration.seconds(1),
        bisectBatchOnError: true,
        reportBatchItemFailures: true,
        retryAttempts: 10,
        maxRecordAge: Duration.hours(24),
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual('INSERT'),
            dynamodb: { Keys: { pk: { S: lambda.FilterRule.beginsWith('TODO#') } } },
          }),
        ],
      }),
    );
    Validations.of(fn.role as unknown as Construct).acknowledge({
      id: 'AwsSolutions-IAM5[Resource::*]',
      reason:
        'Added by the stream event source: dynamodb:ListStreams cannot be scoped to a resource (a documented INV-S3 exception). Record reads are limited to the observations stream.',
    });

    // ----- Alarms: any non-zero count in an hour needs a person.
    const alarm = (metricName: string, suffix: string, description: string) =>
      new cloudwatch.Alarm(this, `Alarm${metricName}`, {
        alarmName: name(`processing-${suffix}`),
        alarmDescription: description,
        metric: new cloudwatch.Metric({
          namespace: PROCESSING_METRIC_NAMESPACE,
          metricName,
          dimensionsMap: { Environment: config.environment },
          statistic: 'Sum',
          period: Duration.hours(1),
        }),
        threshold: 0,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    alarm(
      'Corruption',
      'corruption',
      'A decision, to-do or review is in a state only corruption explains (ADR-0017 section 3).',
    );
    alarm(
      'MissingMarkers',
      'missing-markers',
      'An asset is missing a pending marker; repair it by rebuild (ADR-0017 section 6).',
    );
    alarm(
      'ValidationFailures',
      'validation-failures',
      'A stored observation or decision failed validation (ADR-0017 section 1).',
    );
    alarm(
      'ArchiveMismatches',
      'archive-mismatches',
      'A decision archive differs from its decision; it will not expire (ADR-0017 section 10).',
    );
    alarm('Failures', 'failures', 'A to-do failed processing and is waiting for a retry.');

    new CfnOutput(this, 'WorkerFunctionName', { value: fn.functionName });
    new CfnOutput(this, 'WorkerRoleName', { value: fn.role!.roleName });
  }
}
