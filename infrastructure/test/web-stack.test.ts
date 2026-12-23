import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Stack } from 'aws-cdk-lib';
import type { AwsSolutionsChecks } from 'cdk-nag';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';
import { RegionInfo } from 'aws-cdk-lib/region-info';

function nagFindings(nag: AwsSolutionsChecks, stack: Stack): string[] {
  return nag
    .validateScope(stack)
    .violations.map(
      (v) =>
        `${v.ruleName}: ${v.violatingResources.map((r) => r.resourceLogicalId ?? r.locations.join('/')).join(', ')}`,
    );
}

const assets = fileURLToPath(new URL('./fixtures/web', import.meta.url));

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

describe('web stack', () => {
  let template: Template;
  let findings: string[];
  let json: string;

  beforeAll(() => {
    const built = buildApp(
      parseConfig({ ...base, region: 'us-east-1', web: { hosting: true } }),
      undefined,
      {
        webAssetsPath: assets,
      },
    );
    template = Template.fromStack(built.web!);
    findings = nagFindings(built.nag, built.web!);
    json = JSON.stringify(template.toJSON());
  }, 120_000);

  it('passes every cdk-nag AwsSolutions rule', () => {
    expect(findings).toEqual([]);
  });

  it("deletes the deployment helper's log group with the stack, under destroy", () => {
    template.hasResource('AWS::Logs::LogGroup', {
      Properties: { LogGroupName: '/muster/test/websitefiles' },
      DeletionPolicy: 'Delete',
    });
  });

  it('still passes cdk-nag when the account and region are known (as in a real deployment)', () => {
    const built = buildApp(
      parseConfig({
        ...base,
        account: '123456789012',
        region: 'us-east-1',
        web: { hosting: true },
      }),
      undefined,
      { webAssetsPath: assets },
    );
    expect(nagFindings(built.nag, built.web!)).toEqual([]);
  });

  it('acknowledges the old-runtime rule for the deployment helper only', () => {
    const built = buildApp(
      parseConfig({ ...base, region: 'us-east-1', web: { hosting: true } }),
      undefined,
      {
        webAssetsPath: assets,
      },
    );
    new lambda.Function(built.web!, 'Extra', {
      runtime: lambda.Runtime.NODEJS_18_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => {};'),
    });
    expect(nagFindings(built.nag, built.web!).some((f) => f.includes('L1'))).toBe(true);
  });

  it('is absent unless web.hosting is on', () => {
    expect(buildApp(parseConfig(base)).web).toBeUndefined();
  });

  it('refuses to synthesize without a built interface', () => {
    expect(() =>
      buildApp(parseConfig({ ...base, region: 'us-east-1', web: { hosting: true } }), undefined, {
        webAssetsPath: '/nonexistent',
      }),
    ).toThrow(/no index.html/);
  });

  it('keeps the site bucket private, readable only through CloudFront origin access control', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LoggingConfiguration: Match.objectLike({ LogFilePrefix: 'site-bucket/' }),
    });
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    // The bucket policy grants read to the CloudFront service for this distribution only.
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 's3:GetObject',
            Effect: 'Allow',
            Principal: { Service: 'cloudfront.amazonaws.com' },
            Condition: { StringEquals: { 'AWS:SourceArn': Match.anyValue() } },
          }),
        ]),
      },
    });
  });

  it('serves over HTTPS only, caches only the hashed assets, with no legacy logging', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: 'index.html',
        DefaultCacheBehavior: Match.objectLike({
          ViewerProtocolPolicy: 'redirect-to-https',
          AllowedMethods: ['GET', 'HEAD'],
          // CachingDisabled managed policy
          CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
        }),
        CacheBehaviors: [
          Match.objectLike({
            PathPattern: '/assets/*',
            ViewerProtocolPolicy: 'redirect-to-https',
            // CachingOptimized managed policy
            CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6',
          }),
        ],
        // Legacy logging writes every query string, sign-in codes included: off. The access
        // logs are delivered by standard logging version 2 (web-logs.test.ts).
        Logging: Match.absent(),
      }),
    });
  });

  it('tells browsers to revalidate the page and config, and to keep hashed assets', () => {
    const policies = Object.values(
      template.findResources('AWS::CloudFront::ResponseHeadersPolicy'),
    );
    const cacheOf = (name: string) =>
      policies
        .map((p) => p.Properties.ResponseHeadersPolicyConfig)
        .find((c) => c.Name === name)
        .CustomHeadersConfig.Items.find((h: { Header: string }) => h.Header === 'Cache-Control')
        .Value;
    expect(cacheOf('muster-test-web-security')).toBe('no-cache');
    expect(cacheOf('muster-test-web-assets')).toContain('immutable');
  });

  it('sends a strict content security policy and the other security headers', () => {
    const policies = template.findResources('AWS::CloudFront::ResponseHeadersPolicy');
    const config = Object.values(policies)[0]!.Properties.ResponseHeadersPolicyConfig;
    const sec = config.SecurityHeadersConfig;
    const csp = JSON.stringify(sec.ContentSecurityPolicy.ContentSecurityPolicy);
    for (const directive of [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "object-src 'none'",
    ])
      expect(csp).toContain(directive);
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toMatch(/\*/);
    // connect-src names the API and the people sign-in domain, from the ingestion stack.
    expect(csp).toContain('connect-src');
    expect(csp).toContain('Fn::ImportValue');
    expect(sec.StrictTransportSecurity).toMatchObject({
      AccessControlMaxAgeSec: 63072000,
      IncludeSubdomains: true,
    });
    expect(sec.FrameOptions.FrameOption).toBe('DENY');
    expect(sec.ReferrerPolicy.ReferrerPolicy).toBe('no-referrer');
    expect(sec.ContentTypeOptions).toMatchObject({ Override: true });
    const custom = config.CustomHeadersConfig.Items.map((h: { Header: string }) => h.Header);
    expect(custom).toEqual(['Permissions-Policy', 'Cross-Origin-Opener-Policy', 'Cache-Control']);
  });

  it('writes config.json from the deployment, with no secret in it', () => {
    template.resourceCountIs('Custom::CDKBucketDeployment', 1);
    template.hasResourceProperties('Custom::CDKBucketDeployment', {
      Prune: true,
      DistributionPaths: ['/*'],
    });
    // config.json is generated at deploy time from these values (the API, the sign-in domain,
    // the web client id and the collector token URL), all imported from the ingestion stack.
    const markers = JSON.stringify(
      Object.values(template.findResources('Custom::CDKBucketDeployment'))[0]!.Properties
        .SourceMarkers,
    );
    expect(markers).toContain('ApiEndpoint');
    expect(markers).toContain('PeoplePoolWebClient');
    expect(markers).toContain('PeoplePoolDomain');
    expect(markers).toContain('CollectorPoolDomain');
    expect(json).not.toMatch(/clientSecret|ClientSecret/);
  });

  it('outputs the address to add to the sign-in and CORS lists', () => {
    template.hasOutput('WebUrl', Match.anyValue());
  });

  it('gives the deployment helper a role of its own, scoped to this site', () => {
    const id = (type: string, props: Record<string, unknown>) => {
      const found = Object.keys(template.findResources(type, { Properties: props }));
      expect(found, type).toHaveLength(1);
      return found[0]!;
    };
    const roleId = id('AWS::IAM::Role', {
      Description: 'Muster web interface file deployment (CDK BucketDeployment helper)',
    });
    const siteId = id('AWS::S3::Bucket', {
      WebsiteConfiguration: Match.absent(),
      LoggingConfiguration: Match.anyValue(),
    });
    const logsId = id('AWS::Logs::LogGroup', { LogGroupName: '/muster/test/websitefiles' });
    const distributionId = id('AWS::CloudFront::Distribution', {});
    type Statement = { Action: string | string[]; Resource: unknown };
    type Resource = {
      Type: string;
      Properties: Record<string, unknown> & { PolicyDocument?: { Statement: Statement[] } };
      DependsOn?: string[];
    };
    const resources = template.toJSON().Resources as Record<string, Resource>;

    // The helper function runs as that role, logs to its own group, and the role has no managed
    // or inline policy: only the one policy below.
    const helperFns = Object.entries(resources).filter(([k]) =>
      k.startsWith('CustomCDKBucketDeployment'),
    );
    expect(helperFns).toHaveLength(1);
    const helperFn = helperFns[0]![1];
    expect(helperFn.Properties.Role).toEqual({ 'Fn::GetAtt': [roleId, 'Arn'] });
    expect(helperFn.Properties.LoggingConfig).toEqual({ LogGroup: { Ref: logsId } });
    // CDK's Python handler, which copies with the AWS CLI from its layer: the handler the policy
    // below is written for (app.ts pins @aws-cdk/aws-s3-deployment:modernResource off).
    expect(helperFn.Properties.Runtime).toMatch(/^python/);
    expect(JSON.stringify(helperFn.Properties.Layers)).toContain('AwsCliLayer');
    expect(resources[roleId]!.Properties.ManagedPolicyArns).toBeUndefined();
    expect(resources[roleId]!.Properties.Policies).toBeUndefined();
    const attached = Object.entries(resources).filter(
      ([, r]) =>
        r.Type === 'AWS::IAM::Policy' && JSON.stringify(r.Properties.Roles).includes(`"${roleId}"`),
    );
    expect(attached).toHaveLength(1);
    const [policyId, policy] = attached[0]!;

    const siteArn = { 'Fn::GetAtt': [siteId, 'Arn'] };
    const statements = policy.Properties.PolicyDocument!.Statement;
    expect(statements).toEqual([
      {
        Action: 's3:GetObject',
        Effect: 'Allow',
        Resource: {
          'Fn::Join': [
            '',
            [
              'arn:',
              { Ref: 'AWS::Partition' },
              ':s3:::',
              { 'Fn::Sub': 'cdk-hnb659fds-assets-${AWS::AccountId}-us-east-1' },
              '/muster-test-web/*.zip',
            ],
          ],
        },
      },
      { Action: 's3:ListBucket', Effect: 'Allow', Resource: siteArn },
      {
        Action: ['s3:AbortMultipartUpload', 's3:DeleteObject', 's3:PutObject'],
        Effect: 'Allow',
        Resource: { 'Fn::Join': ['', [siteArn, '/*']] },
      },
      {
        Action: ['cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation'],
        Effect: 'Allow',
        Resource: {
          'Fn::Join': [
            '',
            [
              'arn:',
              { Ref: 'AWS::Partition' },
              ':cloudfront::',
              { Ref: 'AWS::AccountId' },
              ':distribution/',
              { Ref: distributionId },
            ],
          ],
        },
      },
      {
        Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        Effect: 'Allow',
        Resource: { 'Fn::GetAtt': [logsId, 'Arn'] },
      },
    ]);
    // No wildcard action, no bare '*' resource, and no bucket policy grants the helper anything.
    for (const st of statements) {
      for (const a of [st.Action].flat()) expect(a, a).not.toContain('*');
      expect(st.Resource).not.toBe('*');
    }
    for (const bp of Object.values(template.findResources('AWS::S3::BucketPolicy')))
      expect(JSON.stringify(bp)).not.toContain(roleId);

    // The copy runs only once its policy is in place.
    const deployments = Object.values(template.findResources('Custom::CDKBucketDeployment'));
    expect(deployments[0]!.DependsOn).toContain(policyId);
  });
});

describe('web deployment helper log group, under retain', () => {
  // Kept on delete and replacement, but removed when the update that creates it rolls back: a
  // group left behind would stop the next try, which creates it by name again.
  it('is removed only when the update that creates it rolls back', () => {
    const template = Template.fromStack(
      buildApp(
        parseConfig({
          ...base,
          removalPolicy: 'retain',
          region: 'us-east-1',
          web: { hosting: true },
        }),
        undefined,
        { webAssetsPath: assets },
      ).web!,
    );
    template.hasResource('AWS::Logs::LogGroup', {
      Properties: { LogGroupName: '/muster/test/websitefiles' },
      DeletionPolicy: 'RetainExceptOnCreate',
      UpdateReplacePolicy: 'Retain',
    });
  }, 120_000);
});

describe('web stack --refresh-site marker', () => {
  const synth = (refreshSite?: string) =>
    Template.fromStack(
      buildApp(
        parseConfig({ ...base, region: 'us-east-1', web: { hosting: true } }),
        undefined,
        refreshSite === undefined
          ? { webAssetsPath: assets }
          : { webAssetsPath: assets, refreshSite },
      ).web!,
    ).toJSON() as {
      Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
    };

  it('changes only one property of the web deployment', () => {
    const plain = synth();
    const marked = synth('20261223T120000Z-0a1b');
    const [id, copy] = Object.entries(marked.Resources).find(
      ([, r]) => r.Type === 'Custom::CDKBucketDeployment',
    )!;
    expect(copy.Properties.MusterRefreshSite).toBe('20261223T120000Z-0a1b');
    delete copy.Properties.MusterRefreshSite;
    expect(plain.Resources[id]!.Properties.MusterRefreshSite).toBeUndefined();
    expect(marked).toEqual(plain);
  }, 120_000);

  it('refuses anything but a marker deploy.sh makes', () => {
    for (const bad of [
      '',
      'yes',
      '20261223T120000Z',
      '20261223T120000Z-0A1B',
      '20261223T120000Z-0a1b\n',
    ])
      expect(() => synth(bad), JSON.stringify(bad)).toThrow(/not a refresh marker/);
  }, 120_000);
});

describe('web stack assets', () => {
  it("go under the stack's own prefix in CDK's asset bucket: the template as .json, the rest as .zip", () => {
    const built = buildApp(
      parseConfig({ ...base, region: 'us-east-1', web: { hosting: true } }),
      undefined,
      { webAssetsPath: assets },
    );
    const assembly = built.app.synth();
    const manifest = JSON.parse(
      readFileSync(join(assembly.directory, `${built.web!.artifactId}.assets.json`), 'utf8'),
    ) as { files: Record<string, { destinations: Record<string, { objectKey: string }> }> };
    const keys = Object.values(manifest.files).flatMap((f) =>
      Object.values(f.destinations).map((d) => d.objectKey),
    );
    expect(keys.length).toBeGreaterThan(3);
    for (const key of keys) expect(key).toMatch(/^muster-test-web\/[0-9a-f]{64}\.(zip|json)$/);
    // Only the stack's template is .json: everything the helper may read is .zip.
    expect(keys.filter((k) => k.endsWith('.json'))).toHaveLength(1);
    // The other stacks keep CDK's default layout.
    const ingestion = JSON.parse(
      readFileSync(join(assembly.directory, `${built.ingestion.artifactId}.assets.json`), 'utf8'),
    ) as typeof manifest;
    for (const f of Object.values(ingestion.files))
      for (const d of Object.values(f.destinations)) expect(d.objectKey).not.toContain('/');
  }, 120_000);
});

describe('web.hosting configuration', () => {
  it('defaults to off', () => {
    expect(parseConfig(base).web.hosting).toBe(false);
  });

  // Every region aws-cdk-lib knows: commercial ones host (opt-in ones included, since the access
  // logs no longer need legacy logging), every other partition is refused.
  it.each(RegionInfo.regions.map((r) => [r.name, r.partition] as const))(
    'in %s (partition %s) follows CloudFront',
    (region, partition) => {
      const parse = () => parseConfig({ ...base, region, web: { hosting: true } });
      if (partition === 'aws') expect(parse().web.hosting).toBe(true);
      // A name the general region pattern does not accept is refused before it.
      else
        expect(parse).toThrow(
          /supported in the commercial AWS partition only|does not look like an AWS region/,
        );
    },
  );

  it('allows opt-in regions, and refuses the others CloudFront lacks', () => {
    for (const region of [
      'eu-south-1',
      'ap-southeast-3',
      'me-central-1',
      'af-south-1',
      'me-west-1',
    ])
      expect(parseConfig({ ...base, region, web: { hosting: true } }).web.hosting).toBe(true);
    for (const region of ['us-gov-west-1', 'cn-north-1', 'us-iso-east-1'])
      expect(() => parseConfig({ ...base, region, web: { hosting: true } })).toThrow(
        /commercial AWS partition only/,
      );
  });

  it('refuses a region this version of aws-cdk-lib does not know', () => {
    for (const region of ['us-east-9', 'eu-west-7'])
      expect(() => parseConfig({ ...base, region, web: { hosting: true } })).toThrow(
        /does not know region .*upgrade aws-cdk-lib or choose a known region/,
      );
  });

  it('requires the region to be named, so the region checks cannot be bypassed', () => {
    expect(() => parseConfig({ ...base, web: { hosting: true } })).toThrow(/requires region/);
  });

  it('must be a boolean', () => {
    expect(() => parseConfig({ ...base, web: { hosting: 'yes' } })).toThrow(/web.hosting/);
  });
});
