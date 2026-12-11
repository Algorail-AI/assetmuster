import type { Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import type { AwsSolutionsChecks } from 'cdk-nag';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { main as checkConfig } from '../bin/check-config.js';
import { buildApp, buildEvidenceCopyApp } from '../lib/app.js';
import { configWarnings, loadConfig, parseConfig } from '../lib/config.js';

const base = {
  environment: 'dev',
  namePrefix: 'muster',
  removalPolicy: 'destroy',
  account: '111111111111',
  region: 'us-east-1',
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
const prod = { ...base, environment: 'prod', removalPolicy: 'retain' };
const withCopy = (copy: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  ...base,
  ...over,
  evidenceCopy: { enabled: true, ...copy },
});

function nagFindings(nag: AwsSolutionsChecks, stack: Stack): string[] {
  return nag
    .validateScope(stack)
    .violations.map(
      (v) =>
        `${v.ruleName}: ${v.violatingResources.map((r) => r.resourceLogicalId ?? r.locations.join('/')).join(', ')}`,
    );
}

interface Statement {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Principal?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
}
const acts = (st: Statement) => (Array.isArray(st.Action) ? st.Action : [st.Action]).sort();

function roleStatements(template: Template, policyPrefix: string): Statement[] {
  return Object.values(template.findResources('AWS::IAM::Policy'))
    .map((p) => p.Properties as { PolicyName: string; PolicyDocument: { Statement: Statement[] } })
    .filter((p) => p.PolicyName.startsWith(policyPrefix))
    .flatMap((p) => p.PolicyDocument.Statement);
}

describe('evidenceCopy settings', () => {
  it('is off when absent or not enabled', () => {
    expect(parseConfig(base).evidenceCopy).toBeUndefined();
    expect(parseConfig({ ...base, evidenceCopy: { enabled: false } }).evidenceCopy).toBeUndefined();
  });

  it("fills in the deployment's account and region, a name, governance and no lock", () => {
    expect(parseConfig(withCopy({})).evidenceCopy).toEqual({
      account: '111111111111',
      region: 'us-east-1',
      bucketName: 'muster-dev-evidence-copy-111111111111-us-east-1',
      lockMode: 'governance',
      restoreReaders: [],
    });
    expect(
      parseConfig(
        withCopy(
          {
            account: '222222222222',
            region: 'us-west-2',
            bucketName: 'my-copy',
            lockDays: 365,
            lockMode: 'compliance',
            restoreReaders: ['arn:aws:iam::222222222222:role/restore'],
          },
          { removalPolicy: 'retain' },
        ),
      ).evidenceCopy,
    ).toEqual({
      account: '222222222222',
      region: 'us-west-2',
      bucketName: 'my-copy',
      lockDays: 365,
      lockMode: 'compliance',
      restoreReaders: ['arn:aws:iam::222222222222:role/restore'],
    });
  });

  it('never locks files in a deployment that can be destroyed', () => {
    expect(() => parseConfig(withCopy({ lockDays: 1 }))).toThrow(
      /lockDays needs removalPolicy 'retain': a deployment that can be destroyed never locks files/,
    );
    expect(
      parseConfig(withCopy({ lockDays: 1 }, { removalPolicy: 'retain' })).evidenceCopy?.lockDays,
    ).toBe(1);
  });

  it('refuses everything else that is off, plainly', () => {
    const retain = { removalPolicy: 'retain' };
    for (const [copy, over, message] of [
      [{ lockMode: 'governance' }, {}, /lockMode needs evidenceCopy.lockDays/],
      [
        { lockDays: 30, lockMode: 'strict' },
        retain,
        /lockMode must be 'governance' or 'compliance'/,
      ],
      [{ lockDays: 0 }, retain, /lockDays must be an integer/],
      [{ lockDays: 36_501 }, retain, /lockDays must be an integer from 1 to 36500/],
      [{ lockDays: 1.5 }, retain, /lockDays must be an integer/],
      [{ keepDays: 30 }, {}, /evidenceCopy.keepDays is not a setting/],
      [{ account: '12345' }, {}, /evidenceCopy.account must be a 12-digit string/],
      [{ account: ['111111111111'] }, {}, /evidenceCopy.account must be a 12-digit string/],
      [
        { restoreReaders: ['arn:aws:iam::111111111111:role/team/'] },
        {},
        /restoreReaders\[0\] must be an IAM role ARN/,
      ],
      [{ region: ['us-west-2'] }, {}, /evidenceCopy.region does not look like an AWS region/],
      [{ region: 'mars-1' }, {}, /evidenceCopy.region does not look like an AWS region/],
      [
        { region: 'us-gov-west-1' },
        {},
        /evidenceCopy.region must be in the deployment's partition, aws/,
      ],
      [{ bucketName: 'Bad_Name' }, {}, /bucketName must be 3 to 63 lowercase/],
      [{ bucketName: 'a.b.c' }, {}, /bucketName must be 3 to 63 lowercase/],
      [{ restoreReaders: 'arn' }, {}, /restoreReaders must be a list/],
      [
        { restoreReaders: ['arn:aws:iam::111111111111:user/me'] },
        {},
        /restoreReaders\[0\] must be an IAM role ARN/,
      ],
      [
        { restoreReaders: ['arn:aws-us-gov:iam::111111111111:role/r'] },
        {},
        /restoreReaders\[0\] must be in the deployment's partition/,
      ],
      [
        {},
        { encryption: { customerManagedKey: true } },
        /not available with encryption.customerManagedKey yet/,
      ],
      [{}, { account: undefined }, /evidenceCopy needs account and region/],
    ] as const)
      expect(() => parseConfig(withCopy(copy, over)), JSON.stringify(copy)).toThrow(message);
    expect(() => parseConfig({ ...base, evidenceCopy: { enabled: 'yes' } })).toThrow(
      /evidenceCopy.enabled must be true or false/,
    );
    expect(() => parseConfig({ ...base, evidenceCopy: [] })).toThrow(
      /evidenceCopy must be an object/,
    );
  });

  it('asks for a name when the default would be too long for S3', () => {
    const long = { namePrefix: 'muster-long-prefix', environment: 'staging-europe' };
    expect(() => parseConfig(withCopy({ region: 'ap-southeast-2' }, long))).toThrow(
      /evidenceCopy.bucketName must be set: the default name, .* is longer than S3's 63 characters/,
    );
    expect(
      parseConfig(withCopy({ region: 'ap-southeast-2', bucketName: 'short-copy' }, long))
        .evidenceCopy?.bucketName,
    ).toBe('short-copy');
  });

  it('warns a retained deployment with no copy, and says why when it cannot have one', () => {
    expect(configWarnings(parseConfig(base))).toEqual([]);
    expect(configWarnings(parseConfig(prod))).toEqual([
      'the evidence bucket has no copy: set evidenceCopy (ADR-0020, docs/operations/deployment.md, Evidence copy)',
    ]);
    expect(
      configWarnings(parseConfig({ ...prod, encryption: { customerManagedKey: true } })),
    ).toEqual([
      'the evidence bucket has no copy: evidenceCopy is not available with encryption.customerManagedKey yet (ADR-0020)',
    ]);
    // A copy that protects against what production needs: another account and region, a lock.
    expect(
      configWarnings(
        parseConfig({
          ...prod,
          evidenceCopy: {
            enabled: true,
            account: '222222222222',
            region: 'us-west-2',
            lockDays: 365,
          },
        }),
      ),
    ).toEqual([
      "the evidence copy's lock covers only copies made after it was set: older copies stay deletable by anyone who can delete in the copy's account until you lock them by hand, with an S3 Batch Operations job (docs/operations/deployment.md, Evidence copy)",
    ]);
    // A compliance lock in the same account covers only the copies made after it.
    expect(
      configWarnings(
        parseConfig({
          ...prod,
          evidenceCopy: {
            enabled: true,
            region: 'us-west-2',
            lockDays: 365,
            lockMode: 'compliance',
          },
        }),
      ),
    ).toEqual([
      "the evidence copy is in the deployment's own account, so that account's administrators can delete every copy no compliance lock covers: set evidenceCopy.account",
      "the evidence copy's lock covers only copies made after it was set: older copies stay deletable by anyone who can delete in the copy's account until you lock them by hand, with an S3 Batch Operations job (docs/operations/deployment.md, Evidence copy)",
    ]);
    expect(configWarnings(parseConfig({ ...prod, evidenceCopy: { enabled: true } }))).toEqual([
      "the evidence copy is in the deployment's own region, so it does not survive losing the region: set evidenceCopy.region",
      "the evidence copy is in the deployment's own account, so that account's administrators can delete every copy no compliance lock covers: set evidenceCopy.account",
      'the evidence copy has no lock, so anyone who can delete in its account can delete it: set evidenceCopy.lockDays',
    ]);
    // Governance in the same account: its administrators can bypass it.
    expect(
      configWarnings(
        parseConfig({
          ...prod,
          evidenceCopy: { enabled: true, region: 'us-west-2', lockDays: 365 },
        }),
      ),
    ).toEqual([
      "the evidence copy is in the deployment's own account, so that account's administrators can delete every copy no compliance lock covers: set evidenceCopy.account",
      "the evidence copy's lock covers only copies made after it was set: older copies stay deletable by anyone who can delete in the copy's account until you lock them by hand, with an S3 Batch Operations job (docs/operations/deployment.md, Evidence copy)",
    ]);
    // Dev is never warned: it can be destroyed, and never locks.
    expect(configWarnings(parseConfig(withCopy({})))).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), 'evidence-copy-'));
    const path = join(dir, 'prod.json');
    writeFileSync(path, JSON.stringify(prod));
    const lines: string[] = [];
    expect(checkConfig([path], (l) => lines.push(l))).toBe(0);
    expect(lines).toEqual([
      `${path}: valid`,
      `${path}: warning: ${configWarnings(parseConfig(prod))[0]}`,
    ]);
  });

  it('ships the dev example with a copy in another region and no lock', () => {
    const c = loadConfig('config/dev.example.json');
    expect(c.evidenceCopy).toMatchObject({ region: 'us-west-2', account: c.account });
    expect(c.evidenceCopy?.lockDays).toBeUndefined();
  });
});

describe('evidence copy, dev: another region of the same account, no lock', () => {
  let copy: Template;
  let storage: Template;
  let archive: Template;
  let findings: string[];

  beforeAll(() => {
    const app = buildApp(parseConfig(withCopy({ region: 'us-west-2' })));
    expect(app.evidenceCopy).toBeDefined();
    expect(app.evidenceCopy!.region).toBe('us-west-2');
    expect(app.storage.dependencies).toContain(app.evidenceCopy);
    copy = Template.fromStack(app.evidenceCopy!);
    storage = Template.fromStack(app.storage);
    archive = Template.fromStack(app.archive);
    findings = [app.evidenceCopy!, app.storage, app.archive].flatMap((s) =>
      nagFindings(app.nag, s),
    );
  });

  it('passes cdk-nag', () => {
    expect(findings).toEqual([]);
  });

  it('creates the copy bucket with Object Lock on, nothing locked, every version kept', () => {
    const buckets = copy.findResources('AWS::S3::Bucket', {
      Properties: { BucketName: 'muster-dev-evidence-copy-111111111111-us-west-2' },
    });
    const [bucket] = Object.values(buckets);
    expect(bucket!.Properties).toMatchObject({
      ObjectLockEnabled: true,
      VersioningConfiguration: { Status: 'Enabled' },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        ],
      },
    });
    expect(bucket!.Properties.ObjectLockConfiguration).toBeUndefined();
    expect(bucket!.Properties.LifecycleConfiguration).toBeUndefined();
    expect(bucket!.DeletionPolicy).toBe('Delete');
  });

  it("lets only the deployment's replication role write copies, and nothing delete them", () => {
    const [policy] = Object.values(copy.findResources('AWS::S3::BucketPolicy')).filter((p) =>
      JSON.stringify(p).includes('ReplicateEvidence'),
    );
    const statements = (policy!.Properties.PolicyDocument.Statement as Statement[]).filter(
      (s) => s.Sid,
    );
    expect(statements.map((s) => [s.Sid, acts(s)])).toEqual([
      ['ReplicateEvidence', ['s3:ReplicateObject', 's3:ReplicateTags']],
      ['ReplicationChecksBucket', ['s3:GetBucketVersioning', 's3:ListBucket']],
    ]);
    for (const s of statements) {
      expect(JSON.stringify(s.Principal)).toContain(':iam::111111111111:root');
      expect(JSON.stringify(s.Condition)).toContain(
        ':iam::111111111111:role/muster-dev-evidence-copy',
      );
      expect(Object.keys(s.Condition!)).toEqual(['ArnEquals']);
    }
    expect(JSON.stringify(policy)).not.toContain('ReplicateDelete');
  });

  it('replicates the whole evidence bucket, with metrics, and never a deletion', () => {
    storage.hasResourceProperties('AWS::S3::Bucket', {
      ReplicationConfiguration: {
        Rules: [
          {
            Id: 'evidence-copy',
            Priority: 1,
            Status: 'Enabled',
            Filter: { Prefix: '' },
            DeleteMarkerReplication: { Status: 'Disabled' },
            Destination: {
              Bucket: {
                'Fn::Join': [
                  '',
                  [
                    'arn:',
                    { Ref: 'AWS::Partition' },
                    ':s3:::muster-dev-evidence-copy-111111111111-us-west-2',
                  ],
                ],
              },
              Metrics: { Status: 'Enabled' },
              ReplicationTime: Match.absent(),
              Account: Match.absent(),
            },
          },
        ],
      },
    });
  });

  it('gives the replication and backfill roles only what AWS documents', () => {
    storage.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'muster-dev-evidence-copy',
      AssumeRolePolicyDocument: { Statement: [{ Principal: { Service: 's3.amazonaws.com' } }] },
    });
    expect(roleStatements(storage, 'EvidenceCopyRole').map((s) => [s.Sid, acts(s)])).toEqual([
      ['CopyToDestination', ['s3:ReplicateObject', 's3:ReplicateTags']],
      ['CheckDestination', ['s3:GetBucketVersioning', 's3:ListBucket']],
      ['ReadReplicationConfiguration', ['s3:GetReplicationConfiguration', 's3:ListBucket']],
      [
        'ReadForReplication',
        [
          's3:GetObjectLegalHold',
          's3:GetObjectRetention',
          's3:GetObjectVersionAcl',
          's3:GetObjectVersionForReplication',
          's3:GetObjectVersionTagging',
        ],
      ],
    ]);
    storage.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'muster-dev-evidence-backfill',
      AssumeRolePolicyDocument: {
        Statement: [{ Principal: { Service: 'batchoperations.s3.amazonaws.com' } }],
      },
    });
    expect(roleStatements(storage, 'EvidenceBackfillRole').map((s) => [s.Sid, acts(s)])).toEqual([
      ['InitiateReplication', ['s3:InitiateReplication']],
      ['GenerateManifest', ['s3:GetReplicationConfiguration', 's3:PutInventoryConfiguration']],
    ]);
    // The copy account's bucket only: a same-named bucket anyone else creates gets nothing.
    for (const sid of ['CopyToDestination', 'CheckDestination'])
      expect(
        roleStatements(storage, 'EvidenceCopyRole').find((s) => s.Sid === sid)!.Condition,
      ).toEqual({
        StringEquals: { 'aws:ResourceAccount': '111111111111' },
      });
    const all = JSON.stringify(roleStatements(storage, 'Evidence'));
    expect(all).not.toMatch(/Delete|PutObject"|s3:\*/);
  });

  it('runs a read-only checker every hour', () => {
    archive.hasResourceProperties('AWS::Events::Rule', {
      Name: 'muster-dev-evidence-copy-check',
      ScheduleExpression: 'rate(1 hour)',
    });
    const statements = roleStatements(archive, 'EvidenceCopyCheckRole');
    expect(statements.map((s) => [s.Sid, acts(s)])).toEqual([
      ['ReadReplicationConfiguration', ['s3:GetReplicationConfiguration']],
      ['ListArchives', ['s3:ListBucket']],
      ['ReadArchiveHeaders', ['s3:GetObject']],
    ]);
    expect(statements[1]!.Condition).toEqual({
      StringLike: { 's3:prefix': ['observations/*'] },
      StringEquals: { 'aws:ResourceAccount': { Ref: 'AWS::AccountId' } },
    });
    expect(JSON.stringify(statements[2]!.Resource)).toContain('/observations/*');
    archive.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-dev-evidencecopycheck',
      Environment: {
        Variables: Match.objectLike({
          MUSTER_COPY_RULE_ID: 'evidence-copy',
          MUSTER_COPY_BUCKET_ARN: {
            'Fn::Join': [
              '',
              [
                'arn:',
                { Ref: 'AWS::Partition' },
                ':s3:::muster-dev-evidence-copy-111111111111-us-west-2',
              ],
            ],
          },
        }),
      },
    });
  });

  it('alarms when a copy fails, and when copying stops or the checker is silent', () => {
    archive.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-dev-evidence-copy-failed',
      Namespace: 'AWS/S3',
      MetricName: 'OperationsFailedReplication',
      Dimensions: Match.arrayWith([
        { Name: 'DestinationBucket', Value: 'muster-dev-evidence-copy-111111111111-us-west-2' },
        { Name: 'RuleId', Value: 'evidence-copy' },
      ]),
      Statistic: 'Sum',
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
    archive.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-dev-evidence-copy-stopped',
      Namespace: 'Muster/EvidenceCopy',
      MetricName: 'EvidenceCopyHealthy',
      Statistic: 'Minimum',
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      EvaluationPeriods: 3,
      DatapointsToAlarm: 2,
      TreatMissingData: 'breaching',
      EvaluationWindow: { WallClockWindow: { Timezone: 'UTC' } },
    });
  });
});

/** An account principal as CDK renders it: the account's root ARN in the stack's partition. */
const accountRoot = (account: string) => ({
  'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:iam::${account}:root`]],
});

describe('evidence copy, production: locked', () => {
  it('sets the default retention, keeps the bucket, and passes cdk-nag', () => {
    for (const mode of ['governance', 'compliance'] as const) {
      const app = buildApp(
        parseConfig({
          ...prod,
          evidenceCopy: { enabled: true, region: 'us-west-2', lockDays: 2555, lockMode: mode },
        }),
      );
      const t = Template.fromStack(app.evidenceCopy!);
      const [bucket] = Object.values(
        t.findResources('AWS::S3::Bucket', { Properties: { ObjectLockEnabled: true } }),
      );
      expect(bucket!.Properties.ObjectLockConfiguration).toEqual({
        ObjectLockEnabled: 'Enabled',
        Rule: { DefaultRetention: { Mode: mode.toUpperCase(), Days: 2555 } },
      });
      expect(bucket!.DeletionPolicy).toBe('Retain');
      expect(nagFindings(app.nag, app.evidenceCopy!)).toEqual([]);
    }
  });

  it('gives restore readers read-only access, and nobody else', () => {
    const app = buildApp(
      parseConfig({
        ...prod,
        evidenceCopy: { enabled: true, restoreReaders: ['arn:aws:iam::111111111111:role/restore'] },
      }),
    );
    const t = Template.fromStack(app.evidenceCopy!);
    const [copyId] = Object.keys(
      t.findResources('AWS::S3::Bucket', { Properties: { ObjectLockEnabled: true } }),
    );
    // The copy bucket's own policy (the access-log bucket's lets S3 logging write logs). Every
    // statement in it that allows anything is one of these four, each limited to exact role ARNs:
    // a statement added later without a Sid or without the condition fails here.
    const allows = Object.values(
      t.findResources('AWS::S3::BucketPolicy', { Properties: { Bucket: { Ref: copyId } } }),
    )
      .flatMap((p) => p.Properties.PolicyDocument.Statement as Statement[])
      .filter((s) => s.Effect === 'Allow');
    expect(allows.map((s) => s.Sid)).toEqual([
      'ReplicateEvidence',
      'ReplicationChecksBucket',
      'RestoreReadersList',
      'RestoreReadersRead',
    ]);
    for (const s of allows)
      expect(Object.keys(s.Condition?.ArnEquals ?? {})).toEqual(['aws:PrincipalArn']);
    const statements = allows.filter((s) => s.Sid?.startsWith('RestoreReaders'));
    expect(statements.map((s) => acts(s))).toEqual([
      ['s3:ListBucket', 's3:ListBucketVersions'],
      ['s3:GetObject', 's3:GetObjectVersion'],
    ]);
    for (const s of statements) {
      expect(s.Principal).toEqual({ AWS: accountRoot('111111111111') });
      expect(s.Condition).toEqual({
        ArnEquals: { 'aws:PrincipalArn': ['arn:aws:iam::111111111111:role/restore'] },
      });
    }
  });

  it('names Identity Center readers by account and exact role ARN, the form AWS documents', () => {
    const sso =
      'arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_AdministratorAccess_0123456789abcdef';
    const plain = 'arn:aws:iam::333333333333:role/restore';
    const other = 'arn:aws:iam::222222222222:role/second';
    const app = buildApp(
      parseConfig({
        ...prod,
        evidenceCopy: { enabled: true, restoreReaders: [sso, plain, other] },
      }),
    );
    const t = Template.fromStack(app.evidenceCopy!);
    const statements = Object.values(t.findResources('AWS::S3::BucketPolicy'))
      .flatMap((p) => p.Properties.PolicyDocument.Statement as Statement[])
      .filter((s) => s.Sid?.startsWith('RestoreReaders'));
    // Listing on the copy bucket itself, reading on its objects, and nothing else.
    const [copyId] = Object.keys(
      t.findResources('AWS::S3::Bucket', { Properties: { ObjectLockEnabled: true } }),
    );
    const copyArn = { 'Fn::GetAtt': [copyId, 'Arn'] };
    expect(statements.map((s) => [s.Sid, acts(s), s.Resource])).toEqual([
      ['RestoreReadersList', ['s3:ListBucket', 's3:ListBucketVersions'], copyArn],
      [
        'RestoreReadersRead',
        ['s3:GetObject', 's3:GetObjectVersion'],
        { 'Fn::Join': ['', [copyArn, '/*']] },
      ],
    ]);
    for (const s of statements) {
      // Each account once, and no statement without the exact-ARN condition.
      expect(s.Principal).toEqual({
        AWS: [accountRoot('222222222222'), accountRoot('333333333333')],
      });
      expect(s.Condition).toEqual({ ArnEquals: { 'aws:PrincipalArn': [sso, plain, other] } });
    }
  });

  it('refuses a wildcard or a session in a restore reader', () => {
    // ArnEquals treats * and ? as wildcards, so the configuration must refuse both.
    for (const arn of [
      'arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Admin_*',
      'arn:aws:iam::222222222222:role/restore?',
      'arn:aws:sts::222222222222:assumed-role/restore/someone',
    ])
      expect(() =>
        parseConfig({ ...prod, evidenceCopy: { enabled: true, restoreReaders: [arn] } }),
      ).toThrow(/restoreReaders\[0\] must be an IAM role ARN/);
  });
});

describe('evidence copy in another account', () => {
  const config = parseConfig({
    ...prod,
    evidenceCopy: { enabled: true, account: '222222222222', region: 'us-west-2' },
  });

  it('keeps the copy out of the main app, so cdk deploy --all never reaches that account', () => {
    const app = buildApp(config);
    expect(app.evidenceCopy).toBeUndefined();
    expect(app.app.node.children.map((c) => c.node.id)).not.toContain('muster-prod-evidence-copy');
    const storage = Template.fromStack(app.storage);
    storage.hasResourceProperties('AWS::S3::Bucket', {
      ReplicationConfiguration: {
        Rules: [Match.objectLike({ Destination: Match.objectLike({ Account: '222222222222' }) })],
      },
    });
    expect(
      roleStatements(storage, 'EvidenceCopyRole').find((s) => s.Sid === 'CopyToDestination')!
        .Condition,
    ).toEqual({ StringEquals: { 'aws:ResourceAccount': '222222222222' } });
    for (const s of [app.storage, app.archive]) expect(nagFindings(app.nag, s)).toEqual([]);
  });

  it('builds the copy on its own for that account, trusting the deployment account only by role', () => {
    const { evidenceCopy, nag } = buildEvidenceCopyApp(config);
    expect(evidenceCopy.account).toBe('222222222222');
    expect(evidenceCopy.region).toBe('us-west-2');
    const policy = JSON.stringify(
      Template.fromStack(evidenceCopy).findResources('AWS::S3::BucketPolicy'),
    );
    expect(policy).toContain(':iam::111111111111:root');
    expect(policy).toContain(':iam::111111111111:role/muster-prod-evidence-copy');
    expect(nagFindings(nag, evidenceCopy)).toEqual([]);
  });

  it('refuses to build the copy alone when the main app owns it, or there is none', () => {
    expect(() => buildEvidenceCopyApp(parseConfig(withCopy({})))).toThrow(
      /the main app deploys it/,
    );
    expect(() => buildEvidenceCopyApp(parseConfig(base))).toThrow(/evidenceCopy is not enabled/);
  });
});

describe('no evidence copy', () => {
  it('adds nothing', () => {
    const app = buildApp(parseConfig(base));
    expect(app.evidenceCopy).toBeUndefined();
    expect(app.archive.evidenceCopy).toBeUndefined();
    const storage = JSON.stringify(Template.fromStack(app.storage).toJSON());
    expect(storage).not.toContain('ReplicationConfiguration');
    expect(storage).not.toContain('evidence-copy');
    expect(JSON.stringify(Template.fromStack(app.archive).toJSON())).not.toContain('EvidenceCopy');
  });
});
