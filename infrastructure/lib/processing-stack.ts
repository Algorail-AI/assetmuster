import {
  ArnFormat,
  CfnOutput,
  Duration,
  Fn,
  Stack,
  type StackProps,
  Tags,
  Validations,
} from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import type * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import {
  controlTableName,
  installationSettings,
  inventoryTableName,
  logGroupName,
  metricDimensions,
  observationsTableName,
  type DeploymentConfig,
} from './config.js';
import { functionLogs, musterFunction } from './function.js';
import { evidenceGrant, evidenceSettings } from './evidence-access.js';
import { CURRENT_RECORD_ATTRIBUTES } from './ingestion-stack.js';
import type { StorageStack } from './storage-stack.js';
import { liveObservationsStream, liveTables, type TableRef } from './tables.js';

export interface ProcessingStackProps extends StackProps {
  config: DeploymentConfig;
  storage: StorageStack;
}

/** Must match backend/src/processing/metrics.ts. */
export const PROCESSING_METRIC_NAMESPACE = 'Muster/Processing';
/** The decision item's only standalone write: archive housekeeping (ADR-0017 section 10). */
export const DECISION_HOUSEKEEPING_ATTRIBUTES = ['pk', 'sk', 'archivePending', 'archivedAt', 'ttl'];

/**
 * The decision housekeeping update (ADR-0017 section 10): `UpdateItem` on `DECAUTO#*`, limited to
 * the housekeeping attributes and returning nothing. One builder for the resolver roles and the
 * decision-archive sweep, so the two grants cannot drift.
 */
function decisionHousekeeping(observationsTableArn: string): iam.PolicyStatement {
  return new iam.PolicyStatement({
    sid: 'ObsDecisionHousekeeping',
    actions: ['dynamodb:UpdateItem'],
    resources: [observationsTableArn],
    conditions: {
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['DECAUTO#*'] },
      Null: { 'dynamodb:LeadingKeys': 'false' },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': DECISION_HOUSEKEEPING_ATTRIBUTES },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    },
  });
}

/**
 * The processing pipeline's stream consumer (ADR-0017): decides each to-do, archives the
 * decision, and projects the asset. Its role holds exactly the worker grants of section 11, as
 * pairs of action and key prefix, with transactional writes only where the ADR says so.
 *
 * Deployed only when `processing.enabled` is set (off by default; any environment may set it).
 */
/** Must be RUN_VERSION in backend/src/rebuild/claim.ts, and PROTOCOL in scripts/rebuild.sh. */
export const REBUILD_PROTOCOL = '2';
/** What the rebuild's observations scan may return (ADR-0017 section 13): keys, and decisions. */
export const REBUILD_SCAN_ATTRIBUTES = ['pk', 'sk', 'instance', 'receivedAt', 'decision'];

export class ProcessingStack extends Stack {
  readonly workerFunction: NodejsFunction;
  /** The to-do sweep (ADR-0017 section 12): decides what the stream did not. */
  readonly todoSweepFunction: NodejsFunction;
  /** The hourly re-merge pass (ADR-0017 section 7). */
  readonly remergeFunction: NodejsFunction;
  /** The decision-archive sweep (ADR-0017 sections 10 and 12): copies what the stream did not. */
  readonly decisionArchiveFunction: NodejsFunction;
  /** The projection sweep (ADR-0017 section 12): projects what the stream did not. */
  readonly projectionSweepFunction: NodejsFunction;
  /** The rebuild runner; present only while rebuild.enabled is set. */
  readonly rebuildFunction?: NodejsFunction;

  constructor(scope: Construct, id: string, props: ProcessingStackProps) {
    super(scope, id, props);
    const { config, storage } = props;
    const name = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;
    Tags.of(this).add('muster:environment', config.environment);
    Tags.of(this).add('muster:component', 'processing');

    // Tables by name, never by import: a rebuild or an evidence restore switches generations.
    const tables = liveTables(this, config);
    const { observations, control, inventory } = tables;
    const liveInventory = inventory.tableName;
    const tableArn = (tableName: string) =>
      this.formatArn({ service: 'dynamodb', resource: 'table', resourceName: tableName });
    const paused = config.processing.paused;
    const evidenceArn = Fn.importValue(storage.evidenceBucketArnExportName);

    this.workerFunction = musterFunction(
      this,
      'ProcessWorker',
      'processing/handler.ts',
      config,
      {
        ...installationSettings(config),
        MUSTER_OBSERVATIONS_TABLE: observations.tableName,
        MUSTER_INVENTORY_TABLE: inventory.tableName,
        MUSTER_CONTROL_TABLE: control.tableName,
        ...evidenceSettings(storage.evidenceBucket.bucketName),
        MUSTER_OBSERVATION_HOT_DAYS: String(config.retention.observationHotDays),
        NODE_OPTIONS: '--enable-source-maps',
        ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
      },
      // Paused (ADR-0017 section 13, quiesce): no invocation can start, from the stream or
      // anywhere else, until the pipeline is resumed.
      { timeout: Duration.minutes(2), reservedConcurrentExecutions: paused ? 0 : 2 },
    );
    const fn = this.workerFunction;

    this.resolverGrants(fn, props, tables, evidenceArn);

    // ----- Stream: to-do inserts only (section 12). No dead-letter queue: the to-do is the
    // durable work token, and a lost stream record costs latency, never correctness.
    fn.addEventSource(
      liveObservationsStream(this, config, {
        // Disabled while paused: the mapping keeps its place in the stream, and records wait up
        // to the stream's 24 hours. A to-do older than that is decided by the to-do sweep.
        enabled: !paused,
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
          dimensionsMap: metricDimensions(config),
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
    alarm(
      'Failures',
      'failures',
      'Processing failed and is waiting for a retry: a to-do (stream, to-do sweep), a decision copy (decision-archive sweep) or an asset projection (projection sweep). See the logs.',
    );

    new CfnOutput(this, 'WorkerFunctionName', { value: fn.functionName });
    new CfnOutput(this, 'WorkerRoleName', { value: fn.role!.roleName });
    new CfnOutput(this, 'Paused', { value: String(paused) });

    this.todoSweepFunction = this.todoSweep(props, tables, evidenceArn);
    this.remergeFunction = this.remergePass(props, tables, evidenceArn);
    this.decisionArchiveFunction = this.decisionArchive(props, tables, evidenceArn);
    this.projectionSweepFunction = this.projectionSweep(props, tables, evidenceArn);

    // The rebuild runner comes and goes with each rebuild; what its runs logged stays. So the group
    // belongs to the stack, runner or not, and a second rebuild finds it there.
    const rebuildLogs = functionLogs(this, 'RebuildRunLogs', 'rebuildruns', config);
    if (config.rebuild.enabled && config.rebuild.targetGeneration !== undefined)
      this.rebuildFunction = this.rebuildRunner(
        props,
        tables,
        tableArn,
        liveInventory,
        evidenceArn,
        rebuildLogs,
      );
  }

  /**
   * The resolver grants of ADR-0017 section 11, given to both resolver functions (the stream
   * consumer and the to-do sweep) from this one place, so their roles cannot drift. Each adds only
   * its own: the stream consumer its stream, the to-do sweep its index shards and checkpoint.
   */
  private resolverGrants(
    fn: NodejsFunction,
    props: ProcessingStackProps,
    tables: Record<'observations' | 'control' | 'inventory', TableRef>,
    evidenceArn: string,
  ): void {
    const { storage } = props;
    const { observations, control, inventory } = tables;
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
    fn.addToRolePolicy(decisionHousekeeping(observations.tableArn));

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
    // The field index (data-model 6.5): replaced in the merge's own transaction, never alone.
    grant(
      'InvFieldIndex',
      ['dynamodb:PutItem', 'dynamodb:DeleteItem'],
      inventory.tableArn,
      ['IDX#*'],
      transactionOnly,
    );
    // The change log (section 8): appended in the merge's own transaction. No update or delete,
    // so no role of the pipeline can rewrite history (INV-D8).
    grant('InvChangeLog', ['dynamodb:PutItem'], inventory.tableArn, ['CHANGE#*'], transactionOnly);
    grant(
      'InvChecks',
      ['dynamodb:ConditionCheckItem'],
      inventory.tableArn,
      ['ASSET#*', 'ID#*'],
      noReturn,
    );

    // ----- Control table. MERGEENGINE is not granted: the merge-engine activation marker is
    // deferred (ADR-0017 section 7, as built); the re-merge pass catches up old-engine merges.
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

    // ----- Evidence bucket: decision archives, write-once
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'DecisionArchiveWrite',
        actions: ['s3:PutObject'],
        resources: [`${evidenceArn}/decisions/auto/*`],
        conditions: { StringEquals: { 's3:if-none-match': '*' } },
      }),
    );
    fn.addToRolePolicy(
      evidenceGrant({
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
    // ----- Evidence bucket: occurrence archives, read-only (ADR-0018 section 6). An occurrence no
    // longer hot is read from its archive object. Listing the prefix makes a missing object answer
    // 404 rather than 403, so absence is told apart from a refused read.
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'OccurrenceArchiveRead',
        actions: ['s3:GetObject'],
        resources: [`${evidenceArn}/observations/*`],
      }),
    );
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'OccurrenceArchiveList',
        actions: ['s3:ListBucket'],
        resources: [evidenceArn],
        conditions: { StringLike: { 's3:prefix': ['observations/*'] } },
      }),
    );
    Validations.of(fn.role as unknown as Construct).acknowledge({
      id: `AwsSolutions-IAM5[Resource::${storage.evidenceBucketArnExportName}/observations/*]`,
      reason:
        'Object reads need an object-level wildcard; it is limited to the observations/ prefix, read-only, by exact key.',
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
  }

  /**
   * The to-do sweep (ADR-0017 sections 2 and 12): every 15 minutes it decides each to-do older
   * than its cutoff that the stream did not, through exactly the stream consumer's code. Its role
   * is the stream consumer's resolver grants plus exactly two: a query of the `T` shards of
   * `byArchivePending`, and its own checkpoint. It has no stream grant.
   */
  private todoSweep(
    props: ProcessingStackProps,
    tables: Record<'observations' | 'control' | 'inventory', TableRef>,
    evidenceArn: string,
  ): NodejsFunction {
    const { config, storage } = props;
    const { observations, control, inventory } = tables;
    const paused = config.processing.paused;
    const name = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;
    const fn = musterFunction(
      this,
      'TodoSweep',
      'processing/todo-sweep-handler.ts',
      config,
      {
        ...installationSettings(config),
        MUSTER_OBSERVATIONS_TABLE: observations.tableName,
        MUSTER_INVENTORY_TABLE: inventory.tableName,
        MUSTER_CONTROL_TABLE: control.tableName,
        ...evidenceSettings(storage.evidenceBucket.bucketName),
        MUSTER_OBSERVATION_HOT_DAYS: String(config.retention.observationHotDays),
        NODE_OPTIONS: '--enable-source-maps',
        ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
      },
      // One run at a time. It starts work for 7 minutes and refuses its own requests after 10, so
      // a run always ends with time to save its checkpoints. None at all while the pipeline is
      // paused (section 13, quiesce): rebuild and restore wait out its timeout after that.
      { timeout: Duration.minutes(15), reservedConcurrentExecutions: paused ? 0 : 1 },
    );
    this.resolverGrants(fn, props, tables, evidenceArn);
    const keys = (prefixes: string[]) => ({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': prefixes },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    // The to-do shards of the pending index, and no others: the archiver's are P, decisions' D.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ObsTodoIndex',
        actions: ['dynamodb:Query'],
        resources: [`${observations.tableArn}/index/byArchivePending`],
        conditions: keys(['T*']),
      }),
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'CtlCheckpoint',
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem'],
        resources: [control.tableArn],
        conditions: {
          ...keys(['SWEEP#process-todo']),
          StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
        },
      }),
    );

    // Asynchronous, as section 12 says: two retries, and an event no older than one interval.
    fn.configureAsyncInvoke({ retryAttempts: 2, maxEventAge: Duration.minutes(15) });
    new events.Rule(this, 'TodoSweepSchedule', {
      ruleName: name('todo-sweep'),
      description: 'Decides to-dos the stream did not (ADR-0017 section 12)',
      schedule: events.Schedule.rate(Duration.minutes(15)),
      enabled: !paused,
      targets: [
        new targets.LambdaFunction(fn, {
          event: events.RuleTargetInput.fromObject({ kind: 'todo-sweep' }),
          retryAttempts: 2,
          maxEventAge: Duration.minutes(15),
        }),
      ],
    });

    // ----- Alarms (section 12): no completed run in three intervals, and an old to-do.
    const metric = (metricName: string, statistic: string) =>
      new cloudwatch.Metric({
        namespace: PROCESSING_METRIC_NAMESPACE,
        metricName,
        dimensionsMap: metricDimensions(config),
        statistic,
        period: Duration.minutes(15),
      });
    new cloudwatch.Alarm(this, 'AlarmTodoSweepHeartbeat', {
      alarmName: name('processing-todo-heartbeat'),
      alarmDescription: `The to-do sweep has completed no run in three 15-minute intervals (stopped schedule, paused pipeline, permission failure, or crash). Reports the stream drops are not being decided. See the log group ${logGroupName(config, 'todosweep')}.`,
      metric: metric('TodoSweepRuns', 'SampleCount'),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    new cloudwatch.Alarm(this, 'AlarmTodoAge', {
      alarmName: name('processing-todo-age'),
      alarmDescription:
        'A report has waited more than an hour to be decided: both the stream and the to-do sweep are failing on it, it is stopped for an operator (see the corruption and validation alarms), or a large backlog is being worked through.',
      metric: metric('OldestTodoAgeSeconds', 'Maximum'),
      threshold: 3600,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, // the heartbeat covers silence
    });

    new CfnOutput(this, 'TodoSweepFunctionName', { value: fn.functionName });
    new CfnOutput(this, 'TodoSweepRoleName', { value: fn.role!.roleName });
    return fn;
  }

  /**
   * The re-merge pass (ADR-0017 section 7): every hour it merges each asset whose current record
   * was computed under rules that are no longer active, including assets that have stopped
   * reporting. Its role is section 11's projection role: what fold and merge use, the `byHead`
   * index, and its own checkpoint. It cannot decide, park, claim, list, or write an observation.
   */
  private remergePass(
    props: ProcessingStackProps,
    tables: Record<'observations' | 'control' | 'inventory', TableRef>,
    evidenceArn: string,
  ): NodejsFunction {
    const { config, storage } = props;
    const { observations, control, inventory } = tables;
    const paused = config.processing.paused;
    const name = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;
    const fn = musterFunction(
      this,
      'Remerge',
      'processing/remerge-handler.ts',
      config,
      {
        ...installationSettings(config),
        MUSTER_OBSERVATIONS_TABLE: observations.tableName,
        MUSTER_INVENTORY_TABLE: inventory.tableName,
        MUSTER_CONTROL_TABLE: control.tableName,
        ...evidenceSettings(storage.evidenceBucket.bucketName),
        NODE_OPTIONS: '--enable-source-maps',
        ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
      },
      // One run at a time; it stops projecting after 10 minutes and checkpoints. None at all
      // while the pipeline is paused (section 13, quiesce).
      { timeout: Duration.minutes(15), reservedConcurrentExecutions: paused ? 0 : 1 },
    );
    this.projectionGrants(fn, props, tables, evidenceArn, {
      indexSid: 'InvHeadIndex',
      index: 'byHead',
      shards: 'H*',
      checkpoint: 'SWEEP#process-remerge',
    });

    // The next scheduled run is the retry, not Lambda's own retries of an asynchronous invoke.
    fn.configureAsyncInvoke({ retryAttempts: 0 });
    new events.Rule(this, 'RemergeSchedule', {
      ruleName: name('remerge'),
      description:
        'Merges assets computed under rules that are no longer active (ADR-0017 section 7)',
      schedule: events.Schedule.rate(Duration.hours(1)),
      enabled: !paused,
      targets: [
        new targets.LambdaFunction(fn, {
          event: events.RuleTargetInput.fromObject({ kind: 'remerge' }),
          retryAttempts: 0,
        }),
      ],
    });

    // ----- Alarms (section 12): no completed run in three hours, and a backlog older than a day.
    const metric = (metricName: string, statistic: string) =>
      new cloudwatch.Metric({
        namespace: PROCESSING_METRIC_NAMESPACE,
        metricName,
        dimensionsMap: metricDimensions(config),
        statistic,
        period: Duration.hours(1),
      });
    new cloudwatch.Alarm(this, 'AlarmRemergeHeartbeat', {
      alarmName: name('processing-remerge-heartbeat'),
      alarmDescription:
        'The re-merge pass has not completed a run in three hours (stopped schedule, paused pipeline, permission failure, or crash).',
      metric: metric('RemergeRuns', 'SampleCount'),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    new cloudwatch.Alarm(this, 'AlarmRemergeBacklog', {
      alarmName: name('processing-remerge-incomplete'),
      alarmDescription:
        'No re-merge pass has found every asset current for over 24 hours: an asset keeps failing to merge (see the remerge function log).',
      metric: metric('RemergeBacklogAgeSeconds', 'Maximum'),
      threshold: 24 * 3600,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, // the heartbeat covers silence
    });

    new CfnOutput(this, 'RemergeFunctionName', { value: fn.functionName });
    new CfnOutput(this, 'RemergeRoleName', { value: fn.role!.roleName });
    return fn;
  }

  /**
   * The decision-archive sweep (ADR-0017 sections 10 to 13): every 5 minutes it copies to S3 each
   * decision older than its cutoff that the stream committed but never copied, and marks it
   * archived. Its role is exactly section 11's list: the `D` shards of `byArchivePending`, reads of
   * decision items, the housekeeping update, write-once decision copies and their reads, and its
   * own checkpoint. Nothing on the inventory table, no other control item, no stream, no listing.
   *
   * It keeps running while the pipeline is paused, so rebuild and restore can wait for it to drain
   * the `D` shards. An evidence restore (rebuild.mode `restore`, both stages) stops it once its
   * drain is over: a copy landing part-way through would make the restore's readings disagree.
   * The deploy that leaves restore mode starts it again.
   */
  private decisionArchive(
    props: ProcessingStackProps,
    tables: Record<'observations' | 'control' | 'inventory', TableRef>,
    evidenceArn: string,
  ): NodejsFunction {
    const { config, storage } = props;
    const { observations, control } = tables;
    const restoring = config.rebuild.enabled && config.rebuild.mode === 'restore';
    const name = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;
    const fn = musterFunction(
      this,
      'DecisionArchive',
      'processing/decision-archive-handler.ts',
      config,
      {
        ...installationSettings(config),
        MUSTER_OBSERVATIONS_TABLE: observations.tableName,
        MUSTER_CONTROL_TABLE: control.tableName,
        ...evidenceSettings(storage.evidenceBucket.bucketName),
        NODE_OPTIONS: '--enable-source-maps',
        ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
      },
      // One run at a time. It starts work for 2 minutes and refuses its own requests after 3, so
      // a run ends well inside its 5 minutes. Not paused with the pipeline; stopped in a restore.
      { timeout: Duration.minutes(5), reservedConcurrentExecutions: restoring ? 0 : 1 },
    );
    const keys = (prefixes: string[]) => ({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': prefixes },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    const noReturn = { StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } };
    const add = (sid: string, actions: string[], resource: string, conditions: object) =>
      fn.addToRolePolicy(
        new iam.PolicyStatement({ sid, actions, resources: [resource], conditions }),
      );

    // ----- Observations table: the decision shards, decision items, and the housekeeping update.
    add(
      'ObsDecisionIndex',
      ['dynamodb:Query'],
      `${observations.tableArn}/index/byArchivePending`,
      keys(['D*']),
    );
    add('ObsDecisionReads', ['dynamodb:GetItem'], observations.tableArn, keys(['DECAUTO#*']));
    fn.addToRolePolicy(decisionHousekeeping(observations.tableArn));
    // ----- Control table: exactly its own checkpoint.
    add('CtlCheckpoint', ['dynamodb:GetItem', 'dynamodb:PutItem'], control.tableArn, {
      ...keys(['SWEEP#process-archive']),
      ...noReturn,
    });
    // ----- Evidence bucket: decision copies, write-once, and their reads for the 412 comparison.
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'DecisionArchiveWrite',
        actions: ['s3:PutObject'],
        resources: [`${evidenceArn}/decisions/auto/*`],
        conditions: { StringEquals: { 's3:if-none-match': '*' } },
      }),
    );
    fn.addToRolePolicy(
      evidenceGrant({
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

    // Asynchronous with two retries. An event older than one 5-minute interval is replaced by the
    // next scheduled one anyway (ADR-0017 section 12 says 15 minutes for the 15-minute sweeps).
    fn.configureAsyncInvoke({ retryAttempts: 2, maxEventAge: Duration.minutes(5) });
    new events.Rule(this, 'DecisionArchiveSchedule', {
      ruleName: name('decision-archive'),
      description: 'Copies to S3 decisions the stream did not (ADR-0017 section 12)',
      schedule: events.Schedule.rate(Duration.minutes(5)),
      enabled: !restoring,
      targets: [
        new targets.LambdaFunction(fn, {
          event: events.RuleTargetInput.fromObject({ kind: 'decision-archive' }),
          retryAttempts: 2,
          maxEventAge: Duration.minutes(5),
        }),
      ],
    });

    // ----- Alarms (section 12): no completed run in three intervals, and an old uncopied decision.
    const metric = (metricName: string, statistic: string) =>
      new cloudwatch.Metric({
        namespace: PROCESSING_METRIC_NAMESPACE,
        metricName,
        dimensionsMap: metricDimensions(config),
        statistic,
        period: Duration.minutes(5),
      });
    new cloudwatch.Alarm(this, 'AlarmDecisionArchiveHeartbeat', {
      alarmName: name('processing-decision-archive-heartbeat'),
      alarmDescription: `The decision-archive sweep has completed no run in three 5-minute intervals (stopped schedule, an evidence restore in progress, permission failure, or crash). Decisions the stream did not copy to S3 are not being copied. See the log group ${logGroupName(config, 'decisionarchive')}.`,
      metric: metric('DecisionArchiveSweepRuns', 'SampleCount'),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    new cloudwatch.Alarm(this, 'AlarmDecisionArchiveAge', {
      alarmName: name('processing-decision-archive-age'),
      alarmDescription:
        'A decision committed more than 10 minutes ago is still not copied to S3, so the 15-minute recovery point (ADR-0017 section 10) is at risk: the copy keeps failing (see failures), differs from the decision (see archive-mismatches), or the decision is stopped for an operator.',
      metric: metric('OldestUnarchivedDecisionAgeSeconds', 'Maximum'),
      threshold: 600,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, // the heartbeat covers silence
    });

    new CfnOutput(this, 'DecisionArchiveFunctionName', { value: fn.functionName });
    new CfnOutput(this, 'DecisionArchiveRoleName', { value: fn.role!.roleName });
    return fn;
  }

  /**
   * The projection sweep (ADR-0017 section 12): every 15 minutes it projects each asset out of
   * date for longer than its cutoff that the stream did not. Its role is section 11's projection
   * role, with the `Q` shards of `byProjectPending` and its own checkpoint.
   */
  private projectionSweep(
    props: ProcessingStackProps,
    tables: Record<'observations' | 'control' | 'inventory', TableRef>,
    evidenceArn: string,
  ): NodejsFunction {
    const { config, storage } = props;
    const { observations, control, inventory } = tables;
    const paused = config.processing.paused;
    const name = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;
    const fn = musterFunction(
      this,
      'ProjectionSweep',
      'processing/projection-sweep-handler.ts',
      config,
      {
        ...installationSettings(config),
        MUSTER_OBSERVATIONS_TABLE: observations.tableName,
        MUSTER_INVENTORY_TABLE: inventory.tableName,
        MUSTER_CONTROL_TABLE: control.tableName,
        ...evidenceSettings(storage.evidenceBucket.bucketName),
        NODE_OPTIONS: '--enable-source-maps',
        ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
      },
      // One run at a time. It starts work for 7 minutes and refuses its own requests after 10. None
      // at all while the pipeline is paused (section 13, quiesce).
      { timeout: Duration.minutes(15), reservedConcurrentExecutions: paused ? 0 : 1 },
    );
    this.projectionGrants(fn, props, tables, evidenceArn, {
      indexSid: 'InvProjectPendingIndex',
      index: 'byProjectPending',
      shards: 'Q*',
      checkpoint: 'SWEEP#process-project',
    });

    // Asynchronous, as section 12 says: two retries, and an event no older than one interval.
    fn.configureAsyncInvoke({ retryAttempts: 2, maxEventAge: Duration.minutes(15) });
    new events.Rule(this, 'ProjectionSweepSchedule', {
      ruleName: name('projection-sweep'),
      description: 'Projects assets the stream did not (ADR-0017 section 12)',
      schedule: events.Schedule.rate(Duration.minutes(15)),
      enabled: !paused,
      targets: [
        new targets.LambdaFunction(fn, {
          event: events.RuleTargetInput.fromObject({ kind: 'projection-sweep' }),
          retryAttempts: 2,
          maxEventAge: Duration.minutes(15),
        }),
      ],
    });

    const metric = (metricName: string, statistic: string) =>
      new cloudwatch.Metric({
        namespace: PROCESSING_METRIC_NAMESPACE,
        metricName,
        dimensionsMap: metricDimensions(config),
        statistic,
        period: Duration.minutes(15),
      });
    new cloudwatch.Alarm(this, 'AlarmProjectionSweepHeartbeat', {
      alarmName: name('processing-projection-heartbeat'),
      alarmDescription: `The projection sweep has completed no run in three 15-minute intervals (stopped schedule, paused pipeline, permission failure, or crash). Assets the stream did not project stay out of date. See the log group ${logGroupName(config, 'projectionsweep')}.`,
      metric: metric('ProjectionSweepRuns', 'SampleCount'),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    new cloudwatch.Alarm(this, 'AlarmProjectionAge', {
      alarmName: name('processing-projection-age'),
      alarmDescription:
        'An asset has been out of date for more than an hour: its projection keeps failing (see failures), it is stopped for an operator (see missing-markers and validation-failures), or a large backlog is being worked through.',
      metric: metric('OldestProjectPendingAgeSeconds', 'Maximum'),
      threshold: 3600,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, // the heartbeat covers silence
    });

    new CfnOutput(this, 'ProjectionSweepFunctionName', { value: fn.functionName });
    new CfnOutput(this, 'ProjectionSweepRoleName', { value: fn.role!.roleName });
    return fn;
  }

  /**
   * Section 11's projection grants, given to both projection functions (the re-merge pass and the
   * projection sweep) from this one place, so their roles cannot drift: what fold and merge use,
   * plus each function's own index shards and checkpoint. They cannot decide, park, claim, list
   * types, delete to-dos, write evidence or read the stream.
   */
  private projectionGrants(
    fn: NodejsFunction,
    props: ProcessingStackProps,
    tables: Record<'observations' | 'control' | 'inventory', TableRef>,
    evidenceArn: string,
    own: { indexSid: string; index: string; shards: string; checkpoint: string },
  ): void {
    const { storage } = props;
    const { observations, control, inventory } = tables;
    const keys = (prefixes: string[]) => ({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': prefixes },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    const transactionOnly = {
      StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    };
    const noReturn = { StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } };
    const grant = (
      sid: string,
      actions: string[],
      resource: string,
      prefixes: string[],
      extra: Record<string, unknown> = {},
    ) =>
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid,
          actions,
          resources: [resource],
          conditions: { ...keys(prefixes), ...extra },
        }),
      );

    // ----- Observations table: read-only. Fold loads each occurrence and its decision; the
    // decision is read with its to-do in one consistent read.
    grant('ObsReads', ['dynamodb:GetItem'], observations.tableArn, [
      'SRC#*',
      'DECAUTO#*',
      'TODO#*',
    ]);

    // ----- Inventory table: heads, views, current records, pending markers and the field index,
    // written only inside fold's and merge's transactions; and the function's own index shards.
    grant('InvReads', ['dynamodb:GetItem', 'dynamodb:Query'], inventory.tableArn, [
      'ASSET#*',
      'PENDING#*',
    ]);
    grant(own.indexSid, ['dynamodb:Query'], `${inventory.tableArn}/index/${own.index}`, [
      own.shards,
    ]);
    grant(
      'InvProjectionWrites',
      ['dynamodb:PutItem', 'dynamodb:UpdateItem'],
      inventory.tableArn,
      ['ASSET#*'],
      transactionOnly,
    );
    grant(
      'InvPendingDelete',
      ['dynamodb:DeleteItem'],
      inventory.tableArn,
      ['PENDING#*'],
      transactionOnly,
    );
    grant(
      'InvFieldIndex',
      ['dynamodb:PutItem', 'dynamodb:DeleteItem'],
      inventory.tableArn,
      ['IDX#*'],
      transactionOnly,
    );
    // The change log (section 8): appended in the merge's transaction, never updated or deleted.
    grant('InvChangeLog', ['dynamodb:PutItem'], inventory.tableArn, ['CHANGE#*'], transactionOnly);
    grant('InvChecks', ['dynamodb:ConditionCheckItem'], inventory.tableArn, ['ASSET#*'], noReturn);

    // ----- Control table: the rules merge reads and checks, and exactly its own checkpoint.
    grant('CtlReads', ['dynamodb:GetItem'], control.tableArn, ['SCHEMA', 'SOURCEREGISTRY']);
    grant('CtlRegistrations', ['dynamodb:GetItem', 'dynamodb:Query'], control.tableArn, [
      'SOURCE#*',
    ]);
    grant(
      'CtlChecks',
      ['dynamodb:ConditionCheckItem'],
      control.tableArn,
      ['SCHEMA', 'SOURCEREGISTRY'],
      noReturn,
    );
    grant(
      'CtlCheckpoint',
      ['dynamodb:GetItem', 'dynamodb:PutItem'],
      control.tableArn,
      [own.checkpoint],
      noReturn,
    );

    // ----- Evidence bucket: read decision and occurrence archives, by exact key. No writes.
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'EvidenceRead',
        actions: ['s3:GetObject'],
        resources: [`${evidenceArn}/decisions/auto/*`, `${evidenceArn}/observations/*`],
      }),
    );
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'EvidenceList',
        actions: ['s3:ListBucket'],
        resources: [evidenceArn],
        // Listing makes a read of a missing object answer 404 rather than 403.
        conditions: { StringLike: { 's3:prefix': ['decisions/auto/*', 'observations/*'] } },
      }),
    );
    for (const prefix of ['decisions/auto/*', 'observations/*'])
      Validations.of(fn.role as unknown as Construct).acknowledge({
        id: `AwsSolutions-IAM5[Resource::${storage.evidenceBucketArnExportName}/${prefix}]`,
        reason:
          'Object reads need an object-level wildcard; the projection functions read decision and occurrence archives, by exact key, and write nothing to S3.',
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
  }

  /**
   * The repair rebuild's runner (ADR-0017 section 13): a function that exists only while
   * rebuild.enabled is set, so deploying with it off removes the function and its role. The role
   * trusts only the Lambda service acting for this one function, and nothing in Muster may invoke
   * it or pass its role: only the operator's own deployment credentials can run a rebuild.
   *
   * In an evidence restore (ADR-0018 sections 5 and 7) the same runner works in two stages. In
   * the observations stage it is given the fresh observations and control generations as its
   * tables, and its grants are the restore's own: standalone puts of hot items, decision items
   * and to-dos into the fresh observations table, transactional review puts and its run's
   * checkpoint in the fresh control table, reads of both, and nothing at all on a live table or
   * the target. In the inventory stage the fresh generations are live and its grants are the
   * repair rebuild's.
   */
  private rebuildRunner(
    props: ProcessingStackProps,
    tables: Record<'observations' | 'control', TableRef>,
    tableArn: (name: string) => string,
    liveInventory: string,
    evidenceArn: string,
    logGroup: logs.LogGroup,
  ): NodejsFunction {
    const { config, storage } = props;
    const functionName = `${config.namePrefix}-${config.environment}-rebuild`;
    const target = inventoryTableName(config, config.rebuild.targetGeneration!);
    const targetArn = tableArn(target);
    const restore = config.rebuild.mode === 'restore' ? config.rebuild.restore : undefined;
    const observationsStage = restore?.stage === 'observations';
    const ref = (tableName: string): TableRef => ({ tableName, tableArn: tableArn(tableName) });
    // The tables the runner reads: the live ones, or in a restore's observations stage the fresh
    // generations it fills (configuration refuses a live or retained one there).
    const observations = observationsStage
      ? ref(observationsTableName(config, restore.observationsGeneration))
      : tables.observations;
    const control = observationsStage
      ? ref(controlTableName(config, restore.controlGeneration))
      : tables.control;
    const trust = new iam.ServicePrincipal('lambda.amazonaws.com').withConditions({
      StringEquals: { 'aws:SourceAccount': this.account },
      ArnEquals: {
        'aws:SourceArn': this.formatArn({
          service: 'lambda',
          resource: 'function',
          resourceName: functionName,
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
      },
    });
    const fn = musterFunction(
      this,
      'Rebuild',
      'rebuild/handler.ts',
      config,
      {
        ...installationSettings(config),
        MUSTER_OBSERVATIONS_TABLE: observations.tableName,
        MUSTER_CONTROL_TABLE: control.tableName,
        ...evidenceSettings(storage.evidenceBucket.bucketName),
        MUSTER_REBUILD_TARGET_TABLE: target,
        MUSTER_REBUILD_LIVE_TABLE: liveInventory,
        MUSTER_REBUILD_SHARDS: String(config.rebuild.shards),
        ...(restore
          ? {
              MUSTER_REBUILD_MODE: 'restore',
              MUSTER_REBUILD_STAGE: restore.stage,
              ...(observationsStage
                ? {
                    MUSTER_RESTORE_LIVE_OBSERVATIONS_TABLE: tables.observations.tableName,
                    MUSTER_RESTORE_LIVE_CONTROL_TABLE: tables.control.tableName,
                  }
                : {}),
            }
          : {}),
        NODE_OPTIONS: '--enable-source-maps',
        ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
      },
      // One invocation per shard at a time (ADR-0018 section 8); each stops well inside Lambda's
      // 15 minutes and checkpoints, and scripts/rebuild.sh invokes the shards again until the run
      // is done.
      {
        timeout: Duration.minutes(15),
        memorySize: 2048,
        reservedConcurrentExecutions: config.rebuild.shards,
      },
      trust,
      { logGroup },
    );
    const keys = (prefixes: string[]) => ({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': prefixes },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    const noReturn = { StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } };
    const grant = (
      sid: string,
      actions: string[],
      resource: string,
      conditions: Record<string, unknown>,
    ) =>
      fn.addToRolePolicy(
        new iam.PolicyStatement({ sid, actions, resources: [resource], conditions }),
      );

    if (observationsStage) {
      // ----- A restore's observations stage: the fresh generations only.
      const restoreKeys = ['SRC#*', 'DECAUTO#*', 'TODO#*'];
      grant('RestoreObsReads', ['dynamodb:GetItem'], observations.tableArn, keys(restoreKeys));
      grant('RestoreObsPuts', ['dynamodb:PutItem'], observations.tableArn, {
        ...keys(restoreKeys),
        ...noReturn,
        // Standalone puts: never part of a transaction.
        Null: { 'dynamodb:LeadingKeys': 'false', 'dynamodb:EnclosingOperation': 'true' },
      });
      grant(
        'RestoreCtlReads',
        ['dynamodb:GetItem'],
        control.tableArn,
        keys(['SCHEMA', 'SOURCEREGISTRY', 'REVIEW#*', 'REBUILD#*']),
      );
      grant('RestoreCtlQueries', ['dynamodb:Query'], control.tableArn, keys(['SOURCE#*']));
      grant('RestoreCtlReviewPut', ['dynamodb:PutItem'], control.tableArn, {
        ...keys(['REVIEW#*']),
        StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        ...noReturn,
      });
      grant('RestoreCtlRunWrite', ['dynamodb:PutItem'], control.tableArn, {
        ...keys(['REBUILD#*']),
        ...noReturn,
      });
    } else {
      // ----- The fresh target table: the only table it writes.
      grant(
        'TargetReads',
        ['dynamodb:GetItem', 'dynamodb:Query'],
        targetArn,
        keys(['ASSET#*', 'ID#*', 'TYPE#*', 'CHANGE#*']),
      );
      // Whose table it is: one item, created with the run's claim and never written again. IAM sees
      // the partition only; that its one item is `RUN` is the runner's own rule.
      // The key must match OWNER_KEY in backend/src/rebuild/claim.ts.
      const ownerKey = ['REBUILD#OWNER'];
      grant('TargetOwnerRead', ['dynamodb:GetItem'], targetArn, keys(ownerKey));
      // The table's own id, which a table made again under the same name does not have: the run
      // compares it with the one it was started for. A description holds no item.
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'TargetIdentity',
          actions: ['dynamodb:DescribeTable'],
          resources: [targetArn],
        }),
      );
      grant('TargetOwnerPut', ['dynamodb:PutItem'], targetArn, {
        ...keys(ownerKey),
        StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        ...noReturn,
      });
      grant('TargetWrites', ['dynamodb:PutItem', 'dynamodb:UpdateItem'], targetArn, {
        ...keys(['ASSET#*', 'ID#*', 'TYPE#*']),
        ...noReturn,
      });
      // The field index goes in with the record it describes, in the publish transaction only.
      grant('TargetIndexPuts', ['dynamodb:PutItem'], targetArn, {
        ...keys(['IDX#*']),
        StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        ...noReturn,
      });
      grant('TargetChecks', ['dynamodb:ConditionCheckItem'], targetArn, {
        ...keys(['ASSET#*']),
        ...noReturn,
      });
      // Belief history (ADR-0017 section 8): copied entries (standalone puts) and the run's own
      // entry (in the publish transaction). Never an update or a delete.
      grant('TargetChangeLog', ['dynamodb:PutItem'], targetArn, {
        ...keys(['CHANGE#*']),
        ...noReturn,
      });
      if (!restore) {
        // ----- The live inventory table, read-only, for a repair's belief history alone: its
        // change log, and its current records' own attributes for the rebuilt entry's diff
        // (never a source view or ledger entry). A restore reads no live table.
        const liveArn = tableArn(liveInventory);
        grant('LiveHistoryReads', ['dynamodb:Query'], liveArn, keys(['CHANGE#*']));
        grant('LiveCurrentReads', ['dynamodb:GetItem'], liveArn, {
          ...keys(['ASSET#*']),
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': CURRENT_RECORD_ATTRIBUTES },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        });
      }

      // ----- Observations table: read-only. The scan is the one way to enumerate decisions, so
      // it is limited to the attributes the rebuild needs; observation bodies are read by key.
      grant('ObsScan', ['dynamodb:Scan'], observations.tableArn, {
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': REBUILD_SCAN_ATTRIBUTES },
        StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
      });
      grant('ObsReads', ['dynamodb:GetItem'], observations.tableArn, keys(['SRC#*', 'DECAUTO#*']));

      // ----- Control table: configuration, reviews (verified, never written), and its own run.
      grant(
        'CtlReads',
        ['dynamodb:GetItem'],
        control.tableArn,
        keys(['SCHEMA', 'SOURCEREGISTRY', 'REVIEW#*', 'REBUILD#*']),
      );
      grant('CtlQueries', ['dynamodb:Query'], control.tableArn, keys(['SOURCE#*', 'REVIEW#*']));
      grant('CtlChecks', ['dynamodb:ConditionCheckItem'], control.tableArn, {
        ...keys(['SCHEMA', 'SOURCEREGISTRY']),
        ...noReturn,
      });
      grant('CtlRunWrite', ['dynamodb:PutItem'], control.tableArn, {
        ...keys(['REBUILD#*']),
        ...noReturn,
      });
    }

    // ----- Evidence bucket: read and list decisions and occurrence archives. No writes.
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'EvidenceList',
        actions: ['s3:ListBucket'],
        resources: [evidenceArn],
        // Listing also makes a read of a missing object answer 404 rather than 403, so the
        // rebuild can tell an absent archive from a refused read (verified live, as ADR-0011's).
        conditions: { StringLike: { 's3:prefix': ['decisions/auto/*', 'observations/*'] } },
      }),
    );
    fn.addToRolePolicy(
      evidenceGrant({
        sid: 'EvidenceRead',
        actions: ['s3:GetObject'],
        resources: [`${evidenceArn}/decisions/auto/*`, `${evidenceArn}/observations/*`],
      }),
    );
    for (const prefix of ['decisions/auto/*', 'observations/*'])
      Validations.of(fn.role as unknown as Construct).acknowledge({
        id: `AwsSolutions-IAM5[Resource::${storage.evidenceBucketArnExportName}/${prefix}]`,
        reason:
          'Object reads need an object-level wildcard; the rebuild reads decision archives and occurrence archives, by exact key, and writes nothing to S3.',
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

    new CfnOutput(this, 'RebuildFunctionName', { value: fn.functionName });
    new CfnOutput(this, 'RebuildRoleName', { value: fn.role!.roleName });
    new CfnOutput(this, 'RebuildTargetTable', { value: target });
    // The version of the runner's records and requests: scripts/rebuild.sh starts and continues runs
    // only with its own, and a deploy that would change it says so (scripts/check-deployed.jq).
    new CfnOutput(this, 'RebuildProtocol', { value: REBUILD_PROTOCOL });
    new CfnOutput(this, 'RebuildShards', { value: String(config.rebuild.shards) });
    new CfnOutput(this, 'RebuildMode', { value: config.rebuild.mode });
    if (restore) {
      new CfnOutput(this, 'RestoreStage', { value: restore.stage });
      new CfnOutput(this, 'RestoreObservationsTable', { value: observations.tableName });
      new CfnOutput(this, 'RestoreControlTable', { value: control.tableName });
    }
    return fn;
  }
}
