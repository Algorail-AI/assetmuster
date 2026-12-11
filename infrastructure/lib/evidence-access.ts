/**
 * Application access to the live evidence bucket, bound to this deployment's account. A bucket is
 * found by its name, and names are global: were the evidence bucket ever deleted, another account
 * could create one with the same name. Every application grant on it therefore carries
 * `aws:ResourceAccount` equal to the deployment's account, and every call passes the same account
 * as ExpectedBucketOwner (the functions read it from MUSTER_EVIDENCE_BUCKET_OWNER). Either alone
 * refuses a bucket of the same name elsewhere.
 *
 * The replication and backfill service roles are not application grants and stay as ADR-0020
 * item 6 decided. Deny statements are not changed.
 */
import { Aws, aws_iam as iam } from 'aws-cdk-lib';

/** The settings a function on the evidence bucket is given: its name and its owner's account. */
export function evidenceSettings(bucketName: string): Record<string, string> {
  return { MUSTER_EVIDENCE_BUCKET: bucketName, MUSTER_EVIDENCE_BUCKET_OWNER: Aws.ACCOUNT_ID };
}

/** An Allow on the live evidence bucket, with the account condition added to any it already has. */
export function evidenceGrant(props: iam.PolicyStatementProps): iam.PolicyStatement {
  const conditions = { ...(props.conditions ?? {}) } as Record<string, Record<string, unknown>>;
  conditions.StringEquals = {
    ...(conditions.StringEquals ?? {}),
    'aws:ResourceAccount': Aws.ACCOUNT_ID,
  };
  return new iam.PolicyStatement({ ...props, conditions });
}
