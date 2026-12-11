import { Match, Template } from 'aws-cdk-lib/assertions';
import type { AwsSolutionsChecks } from 'cdk-nag';
import type { CfnElement, Stack } from 'aws-cdk-lib';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';
import type { StorageStack } from '../lib/storage-stack.js';

/** Every cdk-nag finding for a stack, as readable strings (empty when clean). */
function nagFindings(nag: AwsSolutionsChecks, stack: Stack): string[] {
  const report = nag.validateScope(stack);
  return report.violations.map(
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

const ENC = 's3:x-amz-server-side-encryption';
const KEY = 's3:x-amz-server-side-encryption-aws-kms-key-id';
const OUR_KEY = 'OUR-KEY'; // the real value is a CloudFormation token; substitute for evaluation

/**
 * The evidence bucket's upload Denies, and whether they refuse an upload with the given request
 * headers. Evaluates the Deny statements' conditions against sample request contexts with a small
 * evaluator for the operators the policy uses, so the tests check behaviour rather than shape.
 * Only the evidence bucket's own policy counts, and each Deny must cover every principal and
 * every file in that bucket.
 */
function uploadDenies(storage: StorageStack) {
  const template = Template.fromStack(storage);
  const bucket = storage.getLogicalId(storage.evidenceBucket.node.defaultChild as CfnElement);
  const policies = Object.values(
    template.findResources('AWS::S3::BucketPolicy', {
      Properties: { Bucket: { Ref: bucket } },
    }),
  );
  expect(policies).toHaveLength(1);
  const denies = (
    policies[0]!.Properties as { PolicyDocument: { Statement: Record<string, unknown>[] } }
  ).PolicyDocument.Statement.filter(
    (st) => st.Effect === 'Deny' && st.Action === 's3:PutObject',
  ) as {
    Sid: string;
    Principal: unknown;
    Resource: unknown;
    Condition: Record<string, Record<string, unknown>>;
  }[];
  for (const d of denies) {
    expect(Object.keys(d.Condition).some((k) => k.endsWith('IfExists'))).toBe(false);
    expect(d.Principal, d.Sid).toEqual({ AWS: '*' });
    expect(d.Resource, d.Sid).toEqual({
      'Fn::Join': ['', [{ 'Fn::GetAtt': [bucket, 'Arn'] }, '/*']],
    });
  }
  const evaluate = (
    condition: Record<string, Record<string, unknown>>,
    ctx: Record<string, string>,
  ) =>
    Object.entries(condition).every(([op, kv]) =>
      Object.entries(kv).every(([key, raw]) => {
        const expected = typeof raw === 'string' ? raw : OUR_KEY; // token => our key ARN
        const present = key in ctx;
        switch (op) {
          case 'Null':
            return present === (expected === 'false');
          case 'StringEquals':
            return present && ctx[key] === expected;
          case 'StringNotEquals':
            return !present || ctx[key] !== expected; // absent key matches NotEquals
          default:
            throw new Error(`unexpected operator ${op}`);
        }
      }),
    );
  return {
    sids: denies.map((d) => d.Sid).sort(),
    denied: (ctx: Record<string, string>) => denies.some((d) => evaluate(d.Condition, ctx)),
  };
}

describe('storage stack (AWS-managed keys)', () => {
  let template: Template;
  let stackJson: string;
  let findings: string[];

  beforeAll(() => {
    const { storage, nag } = buildApp(parseConfig(base));
    template = Template.fromStack(storage);
    stackJson = JSON.stringify(template.toJSON());
    findings = nagFindings(nag, storage);
  }, 120_000);

  it('passes every cdk-nag AwsSolutions rule', () => {
    expect(findings).toEqual([]);
  });

  it('creates exactly three tables with generic pk/sk keys', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 3);
    for (const suffix of ['observations', 'inventory-g1', 'control']) {
      template.hasResourceProperties('AWS::DynamoDB::Table', {
        TableName: `muster-test-${suffix}`,
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        BillingMode: 'PAY_PER_REQUEST',
      });
    }
  });

  it('enables point-in-time recovery on every table', () => {
    const tables = template.findResources('AWS::DynamoDB::Table');
    expect(Object.keys(tables)).toHaveLength(3);
    for (const t of Object.values(tables)) {
      expect(t.Properties.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: true,
      });
    }
  });

  it('streams observations and expires them by ttl', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'muster-test-observations',
      StreamSpecification: { StreamViewType: 'NEW_IMAGE' },
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    });
  });

  it('keeps a sparse, keys-only pending-archive index on observations (ADR-0011)', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'muster-test-observations',
      GlobalSecondaryIndexes: Match.arrayWith([
        {
          IndexName: 'byArchivePending',
          KeySchema: [
            { AttributeName: 'archivePending', KeyType: 'HASH' },
            { AttributeName: 'receivedAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['instance'] },
        },
      ]),
    });
  });

  it('has the indexes the data model names', () => {
    const tables = template.findResources('AWS::DynamoDB::Table');
    const indexNames = Object.values(tables).flatMap((t) =>
      (
        (t.Properties as { GlobalSecondaryIndexes?: { IndexName: string }[] })
          .GlobalSecondaryIndexes ?? []
      ).map((g) => g.IndexName),
    );
    expect(indexNames.sort()).toEqual([
      'byArchivePending',
      'byAsset',
      'byCuration',
      'byFreshness',
      'byHead',
      'byProjectPending',
      'bySourceTime',
      'byStatus',
    ]);
  });

  it('keeps a sparse byHead index of asset heads for the re-merge pass (ADR-0017 section 7)', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'muster-test-inventory-g1',
      GlobalSecondaryIndexes: Match.arrayWith([
        {
          IndexName: 'byHead',
          KeySchema: [
            { AttributeName: 'headShard', KeyType: 'HASH' },
            { AttributeName: 'assetId', KeyType: 'RANGE' },
          ],
          Projection: {
            ProjectionType: 'INCLUDE',
            NonKeyAttributes: ['mergedState', 'mergeBlocked'],
          },
        },
      ]),
    });
  });

  it('keeps a sparse, keys-only byProjectPending index of out-of-date heads for the projection sweep (ADR-0017 section 12)', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'muster-test-inventory-g1',
      GlobalSecondaryIndexes: Match.arrayWith([
        {
          IndexName: 'byProjectPending',
          KeySchema: [
            { AttributeName: 'projectPendingShard', KeyType: 'HASH' },
            { AttributeName: 'projectPendingAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'KEYS_ONLY' },
        },
      ]),
    });
  });

  it('locks down the evidence bucket', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LoggingConfiguration: Match.objectLike({ LogFilePrefix: 'evidence/' }),
    });
    // enforceSSL: a deny statement for non-TLS access on every bucket policy.
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      }),
    });
  });

  it('contains no partition, region, or account literals', () => {
    expect(stackJson).not.toMatch(/arn:aws[-a-z]*:/);
    expect(stackJson).not.toMatch(/us-east-1|us-gov-west-1/);
    expect(stackJson).not.toMatch(/(^|[^0-9])[0-9]{12}([^0-9]|$)/);
  });
});

describe('storage stack (customer-managed key, retain)', () => {
  it('creates a rotating KMS key, uses it everywhere, and retains data', () => {
    const { storage, nag } = buildApp(
      parseConfig({
        ...base,
        environment: 'prod',
        removalPolicy: 'retain',
        encryption: { customerManagedKey: true },
      }),
    );
    const template = Template.fromStack(storage);
    template.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
    template.hasResource('AWS::KMS::Key', { DeletionPolicy: 'Retain' });
    template.resourceCountIs('AWS::DynamoDB::Table', 3);
    for (const t of Object.values(template.findResources('AWS::DynamoDB::Table'))) {
      expect(t.DeletionPolicy).toBe('Retain');
      expect(t.Properties.SSESpecification).toEqual(
        expect.objectContaining({ SSEEnabled: true, SSEType: 'KMS' }),
      );
    }
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: {
        ServerSideEncryptionConfiguration: Match.arrayWith([
          Match.objectLike({
            ServerSideEncryptionByDefault: Match.objectLike({ SSEAlgorithm: 'aws:kms' }),
          }),
        ]),
      },
    });
    // Uploads may not override the configured key or encryption method, but a
    // request with no encryption header (bucket default) must not be denied.
    const { sids, denied } = uploadDenies(storage);
    expect(sids).toEqual(['DenyKmsWithoutKeyId', 'DenyOtherEncryptionMethods', 'DenyOtherKmsKeys']);

    expect(denied({})).toBe(false); // no headers: bucket default (our key)
    expect(denied({ [ENC]: 'aws:kms', [KEY]: OUR_KEY })).toBe(false); // explicit our key
    expect(denied({ [ENC]: 'aws:kms', [KEY]: 'OTHER-KEY' })).toBe(true); // another key
    expect(denied({ [ENC]: 'AES256' })).toBe(true); // SSE-S3
    expect(denied({ [ENC]: 'aws:kms' })).toBe(true); // KMS with no key id => aws/s3, denied
    expect(denied({ [KEY]: 'OTHER-KEY' })).toBe(true); // key id alone, wrong key
    expect(nagFindings(nag, storage)).toEqual([]);
  });
});

describe('evidence encryption without a customer-managed key', () => {
  it("accepts only S3's own keys, so every upload is one replication copies", () => {
    const { storage } = buildApp(parseConfig(base));
    const { sids, denied } = uploadDenies(storage);
    expect(sids).toEqual(['DenyOtherEncryptionMethods']);
    expect(denied({})).toBe(false); // no headers: the bucket default, S3's keys
    expect(denied({ [ENC]: 'AES256' })).toBe(false); // S3's keys, named
    expect(denied({ [ENC]: 'aws:kms' })).toBe(true); // the aws/s3 key: never replicated
    expect(denied({ [ENC]: 'aws:kms', [KEY]: 'OTHER-KEY' })).toBe(true); // any KMS key
    expect(denied({ [ENC]: 'aws:kms:dsse' })).toBe(true); // dual-layer KMS
  });

  it('blocks keys the caller supplies (SSE-C) on the evidence and copy buckets', () => {
    const built = buildApp(
      parseConfig({
        ...base,
        account: '123456789012',
        region: 'us-east-1',
        evidenceCopy: { enabled: true, region: 'us-west-2' },
      }),
    );
    for (const [stack, own] of [
      [built.storage, built.storage.evidenceBucket],
      [built.evidenceCopy!, built.evidenceCopy!.bucket],
    ] as const) {
      const id = stack.getLogicalId(own.node.defaultChild as CfnElement);
      const bucket = Template.fromStack(stack).findResources('AWS::S3::Bucket')[id]!;
      expect(
        (
          bucket.Properties as {
            BucketEncryption: { ServerSideEncryptionConfiguration: unknown[] };
          }
        ).BucketEncryption.ServerSideEncryptionConfiguration,
        id,
      ).toEqual([
        expect.objectContaining({ BlockedEncryptionTypes: { EncryptionType: ['SSE-C'] } }),
      ]);
    }
  });
});
