import {
  CfnOutput,
  Duration,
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
import type { Construct } from 'constructs';
import type { DeploymentConfig } from './config.js';

export interface StorageStackProps extends StackProps {
  config: DeploymentConfig;
}

/**
 * The three DynamoDB tables and the S3 evidence bucket described in
 * docs/design/data-model.md section 6. Keys are generic pk/sk strings; every
 * business attribute lives inside items, never in the table schema.
 */
export class StorageStack extends Stack {
  readonly observationsTable: dynamodb.Table;
  readonly inventoryTable: dynamodb.Table;
  readonly controlTable: dynamodb.Table;
  readonly evidenceBucket: s3.Bucket;
  readonly key?: kms.Key;
  /** Export name of the evidence bucket ARN, for dependent stacks. */
  readonly evidenceBucketArnExportName: string;

  constructor(scope: Construct, id: string, props: StorageStackProps) {
    super(scope, id, props);
    const { config } = props;
    const removalPolicy =
      config.removalPolicy === 'retain' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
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
    const table = (id: string, suffix: string, extra: Partial<dynamodb.TableProps> = {}) =>
      new dynamodb.Table(this, id, {
        tableName: name(suffix),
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

    // Evidence: observations, assignments, batch receipts. Observations expire by `ttl`, which
    // only the archiver sets, after confirming the S3 copy (ADR-0011).
    this.observationsTable = table('Observations', 'observations', {
      timeToLiveAttribute: 'ttl',
      stream: dynamodb.StreamViewType.NEW_IMAGE,
    });
    gsi(this.observationsTable, 'bySourceTime', 'sourceId', 'observedAt');
    gsi(this.observationsTable, 'byAsset', 'assetId', 'observedAt');
    // Sparse: only observations whose archival is not yet confirmed carry `archivePending`, so
    // the sweep's cost follows the backlog, not the table (ADR-0011). Keys plus `instance` only.
    this.observationsTable.addGlobalSecondaryIndex({
      indexName: 'byArchivePending',
      partitionKey: { name: 'archivePending', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'receivedAt', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: ['instance'],
    });

    // Projections plus manual values: current records, identifiers, source views, indexes. The
    // generation selects which table is live; a rebuild fills the next one and switches over
    // (ADR-0017 section 13). Keeping the previous generation during a rebuild arrives with it.
    const generation = config.inventory.tableGeneration;
    this.inventoryTable = table(`InventoryG${generation}`, `inventory-g${generation}`);
    gsi(this.inventoryTable, 'byFreshness', 'freshnessStatus', 'lastObservedAt');
    gsi(this.inventoryTable, 'byCuration', 'curationState', 'updatedAt');

    // Configuration and workflow state: sources, schemas, exports, review queue, audit.
    this.controlTable = table('Control', 'control', { timeToLiveAttribute: 'ttl' });
    gsi(this.controlTable, 'byStatus', 'status', 'updatedAt');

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

    this.evidenceBucket = new s3.Bucket(this, 'Evidence', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: this.key ? s3.BucketEncryption.KMS : s3.BucketEncryption.S3_MANAGED,
      ...(this.key ? { encryptionKey: this.key, bucketKeyEnabled: true } : {}),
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

    // With a customer-managed key, refuse uploads that name a different
    // encryption method or key. A Deny must only fire when the header is
    // PRESENT and wrong: the "...IfExists" operators treat an absent key as a
    // match, which would deny uploads that rely on the bucket default. So each
    // statement pairs a Null check (header present) with the mismatch test.
    if (this.key) {
      this.evidenceBucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'DenyOtherEncryptionMethods',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ['s3:PutObject'],
          resources: [this.evidenceBucket.arnForObjects('*')],
          conditions: {
            Null: { 's3:x-amz-server-side-encryption': 'false' },
            StringNotEquals: { 's3:x-amz-server-side-encryption': 'aws:kms' },
          },
        }),
      );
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
