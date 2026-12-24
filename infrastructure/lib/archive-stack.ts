import { CfnOutput, Duration, Fn, Stack, type StackProps, Tags, Validations } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsDlq } from 'aws-cdk-lib/aws-lambda-event-sources';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import {
  EVIDENCE_COPY_RULE_ID,
  installationSettings,
  metricDimensions,
  type DeploymentConfig,
} from './config.js';
import { musterFunction } from './function.js';
import { evidenceGrant, evidenceSettings } from './evidence-access.js';
import type { StorageStack } from './storage-stack.js';
import { liveObservationsStream, liveTables } from './tables.js';

export interface ArchiveStackProps extends StackProps {
  config: DeploymentConfig;
  storage: StorageStack;
}

/** Must match backend/src/archive/metrics.ts. */
export const ARCHIVE_METRIC_NAMESPACE = 'Muster/Archive';
/** Must match backend/src/evidence-copy/check-handler.ts. */
export const EVIDENCE_COPY_METRIC_NAMESPACE = 'Muster/EvidenceCopy';
const SHARD_COUNT = 16;
/** Every attribute the archiver may name in a write: keys plus housekeeping, never evidence. */
export const HOUSEKEEPING_ATTRIBUTES = [
  'pk',
  'sk',
  'instance',
  'ttl',
  'archivedAt',
  'archivePending',
];

/**
 * The archiver (ADR-0011): confirms each observation's S3 copy, then makes the single permitted
 * housekeeping update that lets it expire. One function with the narrowest role that can do
 * that, two triggers (the observations stream and an hourly sweep), and four alarms.
 */
export class ArchiveStack extends Stack {
  readonly archiverFunction: NodejsFunction;
  readonly deadLetterQueue: sqs.Queue;
  readonly alarms: Record<
    'mismatch' | 'backlogAge' | 'heartbeat' | 'incompletePass',
    cloudwatch.Alarm
  >;
  /** The evidence copy's checker and alarms (ADR-0020); present only with evidenceCopy. */
  readonly evidenceCopy?: {
    checker: NodejsFunction;
    failed: cloudwatch.Alarm;
    stopped: cloudwatch.Alarm;
  };

  constructor(scope: Construct, id: string, props: ArchiveStackProps) {
    super(scope, id, props);
    const { config, storage } = props;
    const name = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;
    Tags.of(this).add('muster:environment', config.environment);
    Tags.of(this).add('muster:component', 'archive');

    // Tables by name, never by import: an evidence restore switches generations (ADR-0018).
    const { observations: table, control } = liveTables(this, config);
    const evidenceArn = Fn.importValue(storage.evidenceBucketArnExportName);
    const archive = config.archive;

    this.archiverFunction = musterFunction(
      this,
      'Archiver',
      'archive/handler.ts',
      config,
      {
        ...installationSettings(config),
        MUSTER_OBSERVATIONS_TABLE: table.tableName,
        MUSTER_CONTROL_TABLE: control.tableName,
        ...evidenceSettings(storage.evidenceBucket.bucketName),
        MUSTER_OBSERVATION_HOT_DAYS: String(config.retention.observationHotDays),
        MUSTER_SWEEP_MAX_ITEMS: String(archive.sweepMaxItems),
        MUSTER_SWEEP_TIME_BUDGET_SECONDS: String(archive.sweepTimeBudgetMinutes * 60),
        NODE_OPTIONS: '--enable-source-maps',
        ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
      },
      // The sweep's time budget plus its backlog measurement must fit; stream batches are short.
      { timeout: Duration.minutes(15) },
    );
    const fn = this.archiverFunction;

    // ----- Observations table: read, query the pending index, one housekeeping update ------
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadObservation',
        actions: ['dynamodb:GetItem'],
        resources: [table.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*'] } },
      }),
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'QueryPendingIndex',
        actions: ['dynamodb:Query'],
        resources: [`${table.tableArn}/index/byArchivePending`],
        // Observation shards only (P00 to P15). To-dos (T) and decision archives (D) share the
        // index but are not the archiver's to read (ADR-0017 section 11).
        // Null: false makes the condition fail closed when the key is absent from the request.
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['P*'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
        },
      }),
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'HousekeepingUpdate',
        actions: ['dynamodb:UpdateItem'],
        resources: [table.tableArn],
        conditions: {
          // Observation partitions only: assignments (OBS#) and receipts (BATCH#) are untouchable.
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*'] },
          // Housekeeping attributes only: evidence cannot be changed.
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': HOUSEKEEPING_ATTRIBUTES },
          // An update cannot be used to read attributes back.
          StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
        },
      }),
    );

    // ----- Evidence bucket: read, write-once, list (so a missing object reads as 404) -------
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'ReadArchive',
        actions: ['s3:GetObject'],
        resources: [`${evidenceArn}/observations/*`],
      }),
    );
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'WriteArchiveOnce',
        actions: ['s3:PutObject'],
        resources: [`${evidenceArn}/observations/*`],
        conditions: { StringEquals: { 's3:if-none-match': '*' } },
      }),
    );
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'ListArchives',
        actions: ['s3:ListBucket'],
        resources: [evidenceArn],
        conditions: { StringLike: { 's3:prefix': ['observations/*'] } },
      }),
    );
    Validations.of(fn.role as unknown as Construct).acknowledge({
      id: `AwsSolutions-IAM5[Resource::${storage.evidenceBucketArnExportName}/observations/*]`,
      reason:
        'Object reads and write-once writes need an object-level wildcard; it is limited to the observations/ prefix, and writes require If-None-Match.',
    });

    // ----- Control table: the sweep's checkpoints only ------------------------------------
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'SweepCheckpoints',
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem'],
        resources: [control.tableArn],
        conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['SWEEP#archive'] } },
      }),
    );

    if (storage.key) {
      // Same key actions as the ingest function: DynamoDB and S3 both use the key as the caller.
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'DataKey',
          actions: ['kms:Encrypt', 'kms:Decrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
          resources: [storage.key.keyArn],
        }),
      );
    }

    // ----- Stream path ---------------------------------------------------------------------
    this.deadLetterQueue = new sqs.Queue(this, 'ArchiverDeadLetters', {
      queueName: name('archiver-dlq'),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    Validations.of(this.deadLetterQueue).acknowledge({
      id: 'AwsSolutions-SQS3',
      reason:
        'This is the dead-letter queue. It holds stream-record pointers only; the sweep confirms those observations anyway.',
    });
    fn.addEventSource(
      liveObservationsStream(this, config, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 100,
        maxBatchingWindow: Duration.seconds(5),
        bisectBatchOnError: true,
        reportBatchItemFailures: true,
        retryAttempts: 5,
        maxRecordAge: Duration.hours(24),
        onFailure: new SqsDlq(this.deadLetterQueue),
        // Saves invocations only: the handler ignores anything that is not an observation insert.
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual('INSERT'),
            dynamodb: { Keys: { pk: { S: lambda.FilterRule.beginsWith('SRC#') } } },
          }),
        ],
      }),
    );
    Validations.of(fn.role as unknown as Construct).acknowledge({
      id: 'AwsSolutions-IAM5[Resource::*]',
      reason:
        'Added by the stream event source: dynamodb:ListStreams cannot be scoped to a resource. Record reads are limited to the observations stream.',
    });

    // Lambda retries failed asynchronous invocations twice by default. The next scheduled run is
    // the retry instead. This does not make runs exclusive: AWS can still redeliver an event or
    // retry after throttling. Overlapping runs are safe, because every step is idempotent and a
    // saved cursor is only ever one its own run reached, but they waste work.
    fn.configureAsyncInvoke({ retryAttempts: 0 });

    // ----- Sweep -----------------------------------------------------------------------------
    new events.Rule(this, 'SweepSchedule', {
      ruleName: name('archive-sweep'),
      description: 'Confirms observations the archiver stream path missed (ADR-0011)',
      schedule: events.Schedule.rate(Duration.minutes(archive.sweepIntervalMinutes)),
      targets: [
        new targets.LambdaFunction(fn, {
          event: events.RuleTargetInput.fromObject({ kind: 'sweep' }),
          retryAttempts: 0, // the next scheduled run is the retry
        }),
      ],
    });

    // ----- Alarms ----------------------------------------------------------------------------
    const metric = (metricName: string, statistic: string) =>
      new cloudwatch.Metric({
        namespace: ARCHIVE_METRIC_NAMESPACE,
        metricName,
        dimensionsMap: metricDimensions(config),
        statistic,
        period: Duration.hours(1),
      });
    const alarm = (
      id: string,
      suffix: string,
      description: string,
      props: cloudwatch.CreateAlarmOptions & { metric: cloudwatch.IMetric },
    ) =>
      new cloudwatch.Alarm(this, id, {
        alarmName: name(`archive-${suffix}`),
        alarmDescription: description,
        ...props,
      });

    this.alarms = {
      mismatch: alarm(
        'ContentMismatch',
        'content-mismatch',
        'An archived observation differs from its DynamoDB item. It will not expire until a human resolves it.',
        {
          metric: metric('ContentMismatches', 'Sum'),
          threshold: 1,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
          evaluationPeriods: 1,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        },
      ),
      backlogAge: alarm(
        'BacklogAge',
        'backlog-age',
        'The oldest unconfirmed observation is more than 24 hours old: the stream path or the sweep is not keeping up.',
        {
          metric: metric('OldestPendingAgeSeconds', 'Maximum'),
          threshold: 24 * 3600,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
          evaluationPeriods: 1,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, // the heartbeat covers silence
        },
      ),
      heartbeat: alarm(
        'Heartbeat',
        'heartbeat',
        'The archive sweep has not completed a run in two of the last three clock hours (stopped schedule, permission failure, or crash).',
        {
          metric: metric('SweepHeartbeat', 'SampleCount'),
          threshold: 1,
          comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
          evaluationPeriods: 3,
          datapointsToAlarm: 2,
          treatMissingData: cloudwatch.TreatMissingData.BREACHING,
        },
      ),
      incompletePass: alarm(
        'IncompletePass',
        'incomplete-pass',
        `A sweep run completed fewer than all ${SHARD_COUNT} shards: the backlog outgrew the run's budget, or a shard failed.`,
        {
          metric: metric('SweepHeartbeat', 'Minimum'),
          threshold: SHARD_COUNT,
          comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
          evaluationPeriods: 1,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        },
      ),
    };
    // Wall-clock evaluation: look at exactly the latest aligned clock hours, so silence is
    // noticed within about three hours. Only the L1 resource has the property so far.
    (this.alarms.heartbeat.node.defaultChild as cloudwatch.CfnAlarm).evaluationWindow = {
      wallClockWindow: { timezone: 'UTC' },
    };

    if (config.evidenceCopy) this.evidenceCopy = this.copyChecks(config, storage, evidenceArn);

    new CfnOutput(this, 'ArchiverFunctionName', { value: fn.functionName });
    new CfnOutput(this, 'ArchiverRoleName', { value: fn.role!.roleName });
    new CfnOutput(this, 'ArchiverDeadLetterQueueUrl', { value: this.deadLetterQueue.queueUrl });
  }

  /**
   * The evidence copy's checker, every hour, and its two alarms (ADR-0020). The checker's role
   * reads the replication configuration and occurrence archives' headers, and nothing else.
   */
  private copyChecks(config: DeploymentConfig, storage: StorageStack, evidenceArn: string) {
    const copy = config.evidenceCopy!;
    const name = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;
    const checker = musterFunction(
      this,
      'EvidenceCopyCheck',
      'evidence-copy/check-handler.ts',
      config,
      {
        ...installationSettings(config),
        ...evidenceSettings(storage.evidenceBucket.bucketName),
        MUSTER_COPY_RULE_ID: EVIDENCE_COPY_RULE_ID,
        MUSTER_COPY_BUCKET_ARN: `arn:${this.partition}:s3:::${copy.bucketName}`,
        NODE_OPTIONS: '--enable-source-maps',
        ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
      },
      // Listing a busy window takes time: 10,000 assets reporting hourly is about 800 pages.
      { timeout: Duration.minutes(10) },
    );
    checker.addToRolePolicy(
      evidenceGrant({
        sid: 'ReadReplicationConfiguration',
        actions: ['s3:GetReplicationConfiguration'],
        resources: [evidenceArn],
      }),
    );
    checker.addToRolePolicy(
      evidenceGrant({
        sid: 'ListArchives',
        actions: ['s3:ListBucket'],
        resources: [evidenceArn],
        conditions: { StringLike: { 's3:prefix': ['observations/*'] } },
      }),
    );
    checker.addToRolePolicy(
      evidenceGrant({
        // HeadObject needs GetObject; the checker asks for headers only.
        sid: 'ReadArchiveHeaders',
        actions: ['s3:GetObject'],
        resources: [`${evidenceArn}/observations/*`],
      }),
    );
    Validations.of(checker.role as unknown as Construct).acknowledge({
      id: `AwsSolutions-IAM5[Resource::${storage.evidenceBucketArnExportName}/observations/*]`,
      reason:
        "Reading a file's replication status needs an object-level wildcard; it is limited to the observations/ prefix and the checker reads headers only.",
    });
    checker.configureAsyncInvoke({ retryAttempts: 0 });
    new events.Rule(this, 'EvidenceCopyCheckSchedule', {
      ruleName: name('evidence-copy-check'),
      description: 'Checks S3 replication is still copying the evidence (ADR-0020)',
      schedule: events.Schedule.rate(Duration.hours(1)),
      targets: [new targets.LambdaFunction(checker, { retryAttempts: 0 })],
    });

    const failed = new cloudwatch.Alarm(this, 'EvidenceCopyFailed', {
      alarmName: name('evidence-copy-failed'),
      alarmDescription:
        'S3 failed to copy one or more evidence files to the evidence copy. Fix the cause (usually permissions on the copy bucket), then run scripts/evidence-copy-backfill.sh to retry them.',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/S3',
        metricName: 'OperationsFailedReplication',
        dimensionsMap: {
          SourceBucket: storage.evidenceBucket.bucketName,
          DestinationBucket: copy.bucketName,
          RuleId: EVIDENCE_COPY_RULE_ID,
        },
        statistic: 'Sum',
        period: Duration.hours(1),
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      // S3 publishes nothing when nothing is copied; the stopped alarm covers silence.
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    const stopped = new cloudwatch.Alarm(this, 'EvidenceCopyStopped', {
      alarmName: name('evidence-copy-stopped'),
      alarmDescription:
        'The evidence copy checker found copying switched off or recent evidence not copied, or did not run, in two of the last three clock hours. Its log says which.',
      metric: new cloudwatch.Metric({
        namespace: EVIDENCE_COPY_METRIC_NAMESPACE,
        metricName: 'EvidenceCopyHealthy',
        dimensionsMap: metricDimensions(config),
        statistic: 'Minimum',
        period: Duration.hours(1),
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    (stopped.node.defaultChild as cloudwatch.CfnAlarm).evaluationWindow = {
      wallClockWindow: { timezone: 'UTC' },
    };
    new CfnOutput(this, 'EvidenceCopyCheckFunctionName', { value: checker.functionName });
    new CfnOutput(this, 'EvidenceCopyCheckRoleName', { value: checker.role!.roleName });
    return { checker, failed, stopped };
  }
}
