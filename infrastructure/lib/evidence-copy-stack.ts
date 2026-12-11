import {
  CfnOutput,
  Duration,
  RemovalPolicies,
  RemovalPolicy,
  Stack,
  type StackProps,
  Tags,
  Validations,
} from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { evidenceCopyRoleName, type DeploymentConfig, type EvidenceCopyConfig } from './config.js';

export interface EvidenceCopyStackProps extends StackProps {
  config: DeploymentConfig;
  copy: EvidenceCopyConfig;
}

/**
 * The evidence copy bucket (ADR-0020): S3 replication writes a copy of every evidence file here.
 * It lives in the copy's own account and region. In the deployment's account it is part of the
 * main app; in another account bin/evidence-copy.ts deploys it with that account's credentials,
 * so the deployment account never needs to be trusted there.
 */
export class EvidenceCopyStack extends Stack {
  readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: EvidenceCopyStackProps) {
    super(scope, id, props);
    const { config, copy } = props;
    const removalPolicy =
      config.removalPolicy === 'retain' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    // CDK makes each bucket policy a resource of its own, deleted by default. Under retain, a
    // deleted stack or a changed policy ID would leave the kept buckets without their policies
    // (TLS only, the encryption rules, the copy's limits): every bucket policy here takes the
    // deployment's removal policy, for deletion and replacement alike.
    RemovalPolicies.of(this).apply(removalPolicy, {
      applyToResourceTypes: ['AWS::S3::BucketPolicy'],
    });
    const destroy = config.removalPolicy === 'destroy';
    Tags.of(this).add('muster:environment', config.environment);
    Tags.of(this).add('muster:component', 'evidence-copy');

    const accessLogs = new s3.Bucket(this, 'AccessLogs', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: false,
      removalPolicy,
      autoDeleteObjects: destroy,
      lifecycleRules: [{ expiration: Duration.days(config.logging.retentionDays) }],
    });
    Validations.of(accessLogs).acknowledge({
      id: 'AwsSolutions-S1',
      reason: 'This is the access-log bucket itself; logging it to itself would loop.',
    });

    // Object Lock is switched on at creation in every environment, so a lock can be added later
    // without a new bucket (it cannot be switched on for an existing bucket through CDK). Only a
    // default retention locks anything, and the configuration refuses one wherever the deployment
    // can be destroyed: dev and test never lock a file. No lifecycle rules: every version is kept,
    // because evidence is written once and a copy-back takes each file's first version.
    this.bucket = new s3.Bucket(this, 'Copy', {
      // Never a key the caller supplies (SSE-C), which S3 does not keep.
      blockedEncryptionTypes: [s3.BlockedEncryptionType.SSE_C],
      bucketName: copy.bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: true,
      objectLockEnabled: true,
      ...(copy.lockDays === undefined
        ? {}
        : {
            objectLockDefaultRetention:
              copy.lockMode === 'compliance'
                ? s3.ObjectLockRetention.compliance(Duration.days(copy.lockDays))
                : s3.ObjectLockRetention.governance(Duration.days(copy.lockDays)),
          }),
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: 'copy/',
      removalPolicy,
      autoDeleteObjects: destroy,
    });

    // The deployment's replication role writes copies, and nothing else. The principal is the
    // deployment's account narrowed to that role by aws:PrincipalArn, which S3 accepts even before
    // the role exists (a policy naming a missing role directly is refused). No ReplicateDelete:
    // deletions are never copied.
    const partition = this.partition;
    const roleArn = `arn:${partition}:iam::${config.account!}:role/${evidenceCopyRoleName(config)}`;
    const fromRole = { ArnEquals: { 'aws:PrincipalArn': roleArn } };
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'ReplicateEvidence',
        principals: [new iam.AccountPrincipal(config.account!)],
        actions: ['s3:ReplicateObject', 's3:ReplicateTags'],
        resources: [this.bucket.arnForObjects('*')],
        conditions: fromRole,
      }),
    );
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'ReplicationChecksBucket',
        principals: [new iam.AccountPrincipal(config.account!)],
        actions: ['s3:GetBucketVersioning', 's3:ListBucket'],
        resources: [this.bucket.bucketArn],
        conditions: fromRole,
      }),
    );
    // Restore readers, in the same form: each reader's account, narrowed to the listed role ARNs
    // by aws:PrincipalArn. The IAM reference says a resource policy must name an IAM Identity
    // Center role (ARN path aws-reserved/sso.amazonaws.com/) this way, with its ARN in the
    // condition. S3 accepted and honoured a direct name in the 2026 install test, but that is not
    // the documented form. Exact ARNs only (config.ts refuses wildcards), so a caller must still
    // be one of the listed roles.
    if (copy.restoreReaders.length > 0) {
      const accounts = [...new Set(copy.restoreReaders.map((arn) => arn.split(':')[4]!))];
      const readers = accounts.map((account) => new iam.AccountPrincipal(account));
      const asReader = { ArnEquals: { 'aws:PrincipalArn': copy.restoreReaders } };
      this.bucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'RestoreReadersList',
          principals: readers,
          actions: ['s3:ListBucket', 's3:ListBucketVersions'],
          resources: [this.bucket.bucketArn],
          conditions: asReader,
        }),
      );
      this.bucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'RestoreReadersRead',
          principals: readers,
          actions: ['s3:GetObject', 's3:GetObjectVersion'],
          resources: [this.bucket.arnForObjects('*')],
          conditions: asReader,
        }),
      );
    }

    new CfnOutput(this, 'EvidenceCopyBucketName', { value: this.bucket.bucketName });
    new CfnOutput(this, 'EvidenceCopyLock', {
      value: copy.lockDays === undefined ? 'none' : `${copy.lockMode} ${copy.lockDays} days`,
    });
  }
}
