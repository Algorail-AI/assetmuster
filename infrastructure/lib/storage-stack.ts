import {
  Aws,
  CfnOutput,
  Duration,
  RemovalPolicies,
  RemovalPolicy,
  Stack,
  type StackProps,
  Tags,
  Validations,
} from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import {
  controlTableName,
  EVIDENCE_COPY_RULE_ID,
  evidenceBackfillRoleName,
  evidenceCopyRoleName,
  inventoryTableName,
  observationsStreamParameter,
  observationsTableName,
  type DeploymentConfig,
} from './config.js';

export interface StorageStackProps extends StackProps {
  config: DeploymentConfig;
}

/**
 * The three DynamoDB tables and the S3 evidence bucket described in
 * docs/design/data-model.md section 6. Keys are generic pk/sk strings; every
 * business attribute lives inside items, never in the table schema.
 */
export class StorageStack extends Stack {
  /** The live observations generation. Other stacks use liveTables(), never this object. */
  readonly observationsTable: dynamodb.Table;
  /** The live inventory generation. */
  readonly inventoryTable: dynamodb.Table;
  /** The fresh generation a rebuild fills; present only while rebuild.enabled is set. */
  readonly rebuildTargetTable?: dynamodb.Table;
  /** The live control generation. Other stacks use liveTables(), never this object. */
  readonly controlTable: dynamodb.Table;
  readonly evidenceBucket: s3.Bucket;
  /** The role S3 replication uses to copy evidence (ADR-0020); present only with evidenceCopy. */
  readonly evidenceCopyRole?: iam.Role;
  readonly key?: kms.Key;
  /** Export name of the evidence bucket ARN, for dependent stacks. */
  readonly evidenceBucketArnExportName: string;

  constructor(scope: Construct, id: string, props: StorageStackProps) {
    super(scope, id, props);
    const { config } = props;
    const removalPolicy =
      config.removalPolicy === 'retain' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    // CDK makes each bucket policy a resource of its own, deleted by default. Under retain, a
    // deleted stack or a changed policy ID would leave the kept buckets without their policies
    // (TLS only, the encryption rules, the copy's limits): every bucket policy here takes the
    // deployment's removal policy, for deletion and replacement alike.
    RemovalPolicies.of(this).apply(removalPolicy, {
      applyToResourceTypes: ['AWS::S3::BucketPolicy'],
    });
    const name = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;
    this.evidenceBucketArnExportName = name('evidence-bucket-arn');

    Tags.of(this).add('muster:environment', config.environment);
    Tags.of(this).add('muster:component', 'storage');

    // ----- Encryption ------------------------------------------------------------------
    if (config.encryption.customerManagedKey) {
      this.key = new kms.Key(this, 'Key', {
        alias: `alias/${name('data')}`,
        description: 'Muster data encryption key',
        enableKeyRotation: true,
        removalPolicy,
      });
    }
    const encryption = this.key
      ? { encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED, encryptionKey: this.key }
      : { encryption: dynamodb.TableEncryption.AWS_MANAGED };

    // ----- Tables ----------------------------------------------------------------------
    const table = (id: string, tableName: string, extra: Partial<dynamodb.TableProps> = {}) =>
      new dynamodb.Table(this, id, {
        tableName,
        partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
        sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        pointInTimeRecoverySpecification: {
          pointInTimeRecoveryEnabled: config.backups.pointInTimeRecovery,
        },
        deletionProtection: config.removalPolicy === 'retain',
        removalPolicy,
        ...encryption,
        ...extra,
      });
    const gsi = (t: dynamodb.Table, indexName: string, partitionKey: string, sortKey?: string) =>
      t.addGlobalSecondaryIndex({
        indexName,
        partitionKey: { name: partitionKey, type: dynamodb.AttributeType.STRING },
        ...(sortKey ? { sortKey: { name: sortKey, type: dynamodb.AttributeType.STRING } } : {}),
      });

    // Evidence: observations, decisions, to-dos, batch receipts. Observations expire by `ttl`,
    // which only the archiver sets, after confirming the S3 copy (ADR-0011). The generation
    // selects which table is live; an evidence restore fills a fresh one (ADR-0018 section 2).
    // Generation 1 keeps its original construct id and name, so existing deployments keep their
    // table. Each generation publishes its stream ARN in SSM for the stream consumers.
    const observations = (generation: number) => {
      const t = table(
        generation === 1 ? 'Observations' : `ObservationsG${generation}`,
        observationsTableName(config, generation),
        { timeToLiveAttribute: 'ttl', stream: dynamodb.StreamViewType.NEW_IMAGE },
      );
      gsi(t, 'bySourceTime', 'sourceId', 'observedAt');
      gsi(t, 'byAsset', 'assetId', 'observedAt');
      // Sparse: only observations whose archival is not yet confirmed carry `archivePending`, so
      // the sweep's cost follows the backlog, not the table (ADR-0011). Keys plus `instance` only.
      t.addGlobalSecondaryIndex({
        indexName: 'byArchivePending',
        partitionKey: { name: 'archivePending', type: dynamodb.AttributeType.STRING },
        sortKey: { name: 'receivedAt', type: dynamodb.AttributeType.STRING },
        projectionType: dynamodb.ProjectionType.INCLUDE,
        nonKeyAttributes: ['instance'],
      });
      new ssm.StringParameter(this, `ObservationsStreamArnG${generation}`, {
        parameterName: observationsStreamParameter(config, generation),
        stringValue: t.tableStreamArn!,
        description: `Stream of observations generation ${generation} (ADR-0018)`,
      });
      return t;
    };
    const live = config.observations.tableGeneration;
    // An evidence restore's observations stage fills fresh generations of observations and
    // control (ADR-0018 section 5); in its inventory stage they are the live ones.
    const restoring =
      config.rebuild.restore?.stage === 'observations' ? config.rebuild.restore : undefined;
    const observationTables = new Map<number, dynamodb.Table>();
    for (const g of [
      live,
      ...config.observations.retainedGenerations,
      ...(restoring ? [restoring.observationsGeneration] : []),
    ])
      observationTables.set(g, observations(g));
    this.observationsTable = observationTables.get(live)!;

    // Projections plus manual values: current records, identifiers, source views, indexes. The
    // generation selects which table is live; a rebuild fills a fresh one and the operator
    // switches over (ADR-0017 section 13). Retained generations stay until the operator has
    // verified a rebuild. Construct ids follow the generation, so a table keeps its identity when
    // it moves between target, live and retained. Other stacks find these tables by name
    // (inventoryTableName), never through a CloudFormation export: an export cannot be removed
    // while another stack imports it, which would block every switch.
    const inventory = (generation: number) => {
      const t = table(`InventoryG${generation}`, inventoryTableName(config, generation));
      gsi(t, 'byFreshness', 'freshnessStatus', 'lastObservedAt');
      gsi(t, 'byCuration', 'curationState', 'updatedAt');
      // Sparse: only asset heads carry `headShard`. The re-merge pass pages it to find every
      // asset merged under older rules (ADR-0017 section 7). Keys plus the two merge states, so
      // a fold, which changes neither, writes nothing to the index.
      t.addGlobalSecondaryIndex({
        indexName: 'byHead',
        partitionKey: { name: 'headShard', type: dynamodb.AttributeType.STRING },
        sortKey: { name: 'assetId', type: dynamodb.AttributeType.STRING },
        projectionType: dynamodb.ProjectionType.INCLUDE,
        nonKeyAttributes: ['mergedState', 'mergeBlocked'],
      });
      // Sparse: a head carries `projectPendingShard` and `projectPendingAt` from its first
      // decision after a merge until the merge that covers it. The projection sweep pages it for
      // assets the stream left out of date (ADR-0017 section 12). Keys only, so a decision on an
      // asset already waiting writes nothing to the index.
      t.addGlobalSecondaryIndex({
        indexName: 'byProjectPending',
        partitionKey: { name: 'projectPendingShard', type: dynamodb.AttributeType.STRING },
        sortKey: { name: 'projectPendingAt', type: dynamodb.AttributeType.STRING },
        projectionType: dynamodb.ProjectionType.KEYS_ONLY,
      });
      return t;
    };
    this.inventoryTable = inventory(config.inventory.tableGeneration);
    for (const g of config.inventory.retainedGenerations) inventory(g);
    if (config.rebuild.enabled && config.rebuild.targetGeneration !== undefined) {
      this.rebuildTargetTable = inventory(config.rebuild.targetGeneration);
      // Positive proof for later cleanup: under removalPolicy retain, a discarded rebuild leaves
      // this table behind, and CloudFormation does not tag DynamoDB tables with their stack. These
      // tags say which generation it was the target of, and for which stack, so a leftover can be
      // told apart from a table someone else created under the same name. The tags go when the
      // table becomes live, because the switch deploy no longer marks it as the target.
      Tags.of(this.rebuildTargetTable).add(
        'muster:rebuild-target',
        `g${config.rebuild.targetGeneration}`,
      );
      Tags.of(this.rebuildTargetTable).add('muster:stack-id', Aws.STACK_ID);
    }

    // Configuration and workflow state: sources, schemas, exports, review queue, audit. Generations
    // as for observations; an evidence restore copies a fresh one (ADR-0018 section 3).
    const control = (generation: number) => {
      const t = table(
        generation === 1 ? 'Control' : `ControlG${generation}`,
        controlTableName(config, generation),
        { timeToLiveAttribute: 'ttl' },
      );
      gsi(t, 'byStatus', 'status', 'updatedAt');
      return t;
    };
    const controlTables = new Map<number, dynamodb.Table>();
    for (const g of [
      config.control.tableGeneration,
      ...config.control.retainedGenerations,
      ...(restoring ? [restoring.controlGeneration] : []),
    ])
      controlTables.set(g, control(g));
    this.controlTable = controlTables.get(config.control.tableGeneration)!;

    // Upgrading from before ADR-0018: the other stacks imported generation 1's names and ARNs
    // through these automatic exports. Keeping them while generation 1 exists lets the ingestion
    // stack move off them in place (an export cannot be removed while it is imported; see the
    // upgrade steps in docs/operations/deployment.md). Nothing imports them any more; they can go
    // once every deployment has upgraded.
    const g1 = observationTables.get(1);
    if (g1) for (const v of [g1.tableName, g1.tableArn, g1.tableStreamArn!]) this.exportValue(v);
    const c1 = controlTables.get(1);
    if (c1) for (const v of [c1.tableName, c1.tableArn]) this.exportValue(v);

    // ----- Evidence bucket -------------------------------------------------------------
    const accessLogs = new s3.Bucket(this, 'AccessLogs', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: false,
      removalPolicy,
      autoDeleteObjects: config.removalPolicy === 'destroy',
      lifecycleRules: [{ expiration: Duration.days(config.logging.retentionDays) }],
    });
    Validations.of(accessLogs).acknowledge({
      id: 'AwsSolutions-S1',
      reason: 'This is the access-log bucket itself; logging it to itself would loop.',
    });

    // ----- Evidence copy (ADR-0020) ----------------------------------------------------------
    // S3 replication copies every new evidence file to the copy bucket, which the copy stack
    // creates in its own account and region. It is found by its fixed name: no CloudFormation
    // reference crosses accounts or regions. The role has exactly what AWS documents for
    // replication: read for replication here, write copies there, and nothing that deletes.
    const copy = config.evidenceCopy;
    let replication: Partial<s3.BucketProps> = {};
    if (copy) {
      const copyArn = `arn:${this.partition}:s3:::${copy.bucketName}`;
      const destination = s3.Bucket.fromBucketAttributes(this, 'EvidenceCopyBucket', {
        bucketName: copy.bucketName,
        bucketArn: copyArn,
        account: copy.account,
        region: copy.region,
      });
      const role = new iam.Role(this, 'EvidenceCopyRole', {
        roleName: evidenceCopyRoleName(config),
        assumedBy: new iam.ServicePrincipal('s3.amazonaws.com'),
        description: 'S3 replication of the evidence bucket to its copy (ADR-0020)',
      });
      this.evidenceCopyRole = role;
      const ownedByCopyAccount = { StringEquals: { 'aws:ResourceAccount': copy.account } };
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'CopyToDestination',
          actions: ['s3:ReplicateObject', 's3:ReplicateTags'],
          resources: [`${copyArn}/*`],
          // Only the copy account's bucket: if it were ever deleted, a bucket of the same name in
          // anyone else's account would get nothing (S3 bucket names are global and reusable).
          conditions: ownedByCopyAccount,
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'CheckDestination',
          actions: ['s3:GetBucketVersioning', 's3:ListBucket'],
          resources: [copyArn],
          conditions: ownedByCopyAccount,
        }),
      );
      replication = {
        replicationRole: role,
        replicationRules: [
          {
            id: EVIDENCE_COPY_RULE_ID,
            // S3 requires a priority on every rule of a configuration with filters (V2).
            priority: 1,
            destination,
            // Metrics without Replication Time Control: the failure alarm reads them, and RTC
            // would add a per-GB charge for a guarantee the evidence does not need.
            metrics: s3.ReplicationTimeValue.FIFTEEN_MINUTES,
            deleteMarkerReplication: false,
          },
        ],
      };
    }

    this.evidenceBucket = new s3.Bucket(this, 'Evidence', {
      ...replication,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: this.key ? s3.BucketEncryption.KMS : s3.BucketEncryption.S3_MANAGED,
      ...(this.key ? { encryptionKey: this.key, bucketKeyEnabled: true } : {}),
      // A key the caller supplies (SSE-C) is never kept by S3: evidence written with one could be
      // read only by whoever holds that key, and replication skips it.
      blockedEncryptionTypes: [s3.BlockedEncryptionType.SSE_C],
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: true,
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: 'evidence/',
      removalPolicy,
      autoDeleteObjects: config.removalPolicy === 'destroy',
      lifecycleRules: [
        {
          id: 'raw-to-cold',
          prefix: 'raw/',
          transitions: [
            {
              storageClass: s3.StorageClass.GLACIER_INSTANT_RETRIEVAL,
              transitionAfter: Duration.days(config.retention.rawArchiveAfterDays),
            },
          ],
        },
        {
          // Objects under 128 KB are not transitioned by S3's default size filter,
          // and the cold tiers bill a 128 KB minimum per object, so small
          // observations deliberately stay in Standard. See data-model.md 3.4.
          id: 'observations-cold',
          prefix: 'observations/',
          transitions: [
            {
              storageClass: s3.StorageClass.GLACIER_INSTANT_RETRIEVAL,
              transitionAfter: Duration.days(0),
            },
          ],
        },
        {
          id: 'exports-expire',
          prefix: 'exports/',
          expiration: Duration.days(config.retention.exportExpiryDays),
        },
        {
          id: 'noncurrent-versions',
          noncurrentVersionExpiration: Duration.days(30),
        },
      ],
    });

    if (copy && this.evidenceCopyRole) {
      const role = this.evidenceCopyRole;
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ReadReplicationConfiguration',
          actions: ['s3:GetReplicationConfiguration', 's3:ListBucket'],
          resources: [this.evidenceBucket.bucketArn],
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ReadForReplication',
          actions: [
            's3:GetObjectVersionForReplication',
            's3:GetObjectVersionAcl',
            's3:GetObjectVersionTagging',
            // Asked for when the destination uses Object Lock.
            's3:GetObjectRetention',
            's3:GetObjectLegalHold',
          ],
          resources: [this.evidenceBucket.arnForObjects('*')],
        }),
      );
      // The backfill (scripts/evidence-copy-backfill.sh): an S3 Batch Replication job over a
      // list S3 generates, with no manifest or report written anywhere. Exactly AWS's documented
      // policy for a generated manifest, less the manifest and report buckets it does not use.
      const backfill = new iam.Role(this, 'EvidenceBackfillRole', {
        roleName: evidenceBackfillRoleName(config),
        assumedBy: new iam.ServicePrincipal('batchoperations.s3.amazonaws.com'),
        description: 'S3 Batch Replication of existing evidence to its copy (ADR-0020)',
      });
      backfill.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InitiateReplication',
          actions: ['s3:InitiateReplication'],
          resources: [this.evidenceBucket.arnForObjects('*')],
        }),
      );
      backfill.addToPolicy(
        new iam.PolicyStatement({
          sid: 'GenerateManifest',
          actions: ['s3:GetReplicationConfiguration', 's3:PutInventoryConfiguration'],
          resources: [this.evidenceBucket.bucketArn],
        }),
      );
      const evidenceLogicalId = this.getLogicalId(
        this.evidenceBucket.node.defaultChild as s3.CfnBucket,
      );
      const reason =
        'Replication works object by object across the whole evidence bucket and its copy; the actions are replication-only and none deletes.';
      for (const [r, resources] of [
        [role, [`<${evidenceLogicalId}.Arn>/*`, `arn:<AWS::Partition>:s3:::${copy.bucketName}/*`]],
        [backfill, [`<${evidenceLogicalId}.Arn>/*`]],
      ] as const)
        for (const resource of resources)
          Validations.of(r).acknowledge({ id: `AwsSolutions-IAM5[Resource::${resource}]`, reason });
      new CfnOutput(this, 'EvidenceCopyBucketName', { value: copy.bucketName });
      new CfnOutput(this, 'EvidenceCopyRegion', { value: copy.region });
      new CfnOutput(this, 'EvidenceBackfillRoleArn', { value: backfill.roleArn });
    }

    // Refuse uploads that name another encryption method than the bucket's own: S3's keys
    // (AES256) without a customer-managed key, so that every object stays one replication copies
    // to the evidence copy; that key (aws:kms) with one. A Deny must only fire when the header
    // is PRESENT and wrong: the "...IfExists" operators treat an absent key as a match, which
    // would deny uploads that rely on the bucket default. So each statement pairs a Null check
    // (header present) with the mismatch test.
    this.evidenceBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenyOtherEncryptionMethods',
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ['s3:PutObject'],
        resources: [this.evidenceBucket.arnForObjects('raw/*')],
        conditions: {
          Null: { 's3:x-amz-server-side-encryption': 'false' },
          StringNotEquals: { 's3:x-amz-server-side-encryption': this.key ? 'aws:kms' : 'AES256' },
        },
      }),
    );
    if (this.key) {
      this.evidenceBucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'DenyOtherKmsKeys',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ['s3:PutObject'],
          resources: [this.evidenceBucket.arnForObjects('*')],
          conditions: {
            Null: { 's3:x-amz-server-side-encryption-aws-kms-key-id': 'false' },
            StringNotEquals: { 's3:x-amz-server-side-encryption-aws-kms-key-id': this.key.keyArn },
          },
        }),
      );
      // "aws:kms" with no key id selects the AWS-managed aws/s3 key, which also
      // bypasses the customer key. Deny that exact combination; a request with
      // no encryption headers at all still falls through to the bucket default.
      this.evidenceBucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'DenyKmsWithoutKeyId',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ['s3:PutObject'],
          resources: [this.evidenceBucket.arnForObjects('*')],
          conditions: {
            StringEquals: { 's3:x-amz-server-side-encryption': 'aws:kms' },
            Null: { 's3:x-amz-server-side-encryption-aws-kms-key-id': 'true' },
          },
        }),
      );
    }

    // ----- Outputs ---------------------------------------------------------------------
    new CfnOutput(this, 'ObservationsTableName', { value: this.observationsTable.tableName });
    new CfnOutput(this, 'InventoryTableName', { value: this.inventoryTable.tableName });
    new CfnOutput(this, 'ControlTableName', { value: this.controlTable.tableName });
    new CfnOutput(this, 'EvidenceBucketName', { value: this.evidenceBucket.bucketName });
    // Fixed export names so dependent stacks (and their least-privilege policies) reference
    // these by a stable, human-readable name rather than a generated one.
    new CfnOutput(this, 'EvidenceBucketArnExport', {
      value: this.evidenceBucket.bucketArn,
      exportName: name('evidence-bucket-arn'),
    });
  }
}
