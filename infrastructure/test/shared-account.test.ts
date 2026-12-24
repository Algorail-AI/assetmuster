import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { logGroupName, metricDimensions, parseConfig } from '../lib/config.js';

/**
 * Two installations in one account and region, with the same environment name: nothing either one
 * names may be the other's, and neither one's metrics may answer the other's alarms.
 */
const assets = fileURLToPath(new URL('./fixtures/web', import.meta.url));
const base = {
  environment: 'dev',
  account: '123456789012',
  region: 'us-east-1',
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
  web: { hosting: true },
  processing: { enabled: true, paused: true },
  rebuild: { enabled: true, targetGeneration: 2 },
  evidenceCopy: { enabled: true, region: 'us-west-2' },
};

type Resource = { Type: string; Properties?: Record<string, unknown> };
interface Installation {
  resources: { region: string; resource: Resource }[];
  exports: string[];
}

function build(namePrefix: string, extra: Record<string, unknown> = {}): Installation {
  const { app } = buildApp(parseConfig({ ...base, namePrefix, ...extra }), undefined, {
    webAssetsPath: assets,
  });
  const out: Installation = { resources: [], exports: [] };
  for (const stack of app.node.children.filter((c): c is Stack => c instanceof Stack)) {
    const t = Template.fromStack(stack).toJSON() as {
      Resources: Record<string, Resource>;
      Outputs?: Record<string, { Export?: { Name: unknown } }>;
    };
    for (const resource of Object.values(t.Resources))
      out.resources.push({ region: stack.region, resource });
    for (const o of Object.values(t.Outputs ?? {}))
      if (o.Export) out.exports.push(JSON.stringify(o.Export.Name));
  }
  return out;
}

/** Names that identify something only inside a resource that is the installation's own. */
const LOCAL = new Set([
  'AWS::ApiGatewayV2::Authorizer Name',
  'AWS::ApiGatewayV2::Stage StageName',
  'AWS::Cognito::UserPoolClient ClientName',
  'AWS::Cognito::UserPoolGroup GroupName',
  'AWS::Cognito::UserPoolResourceServer Name',
  'AWS::IAM::Policy PolicyName',
  'AWS::Lambda::Permission FunctionName',
  // An alarm's metric is compared by its dimensions, below.
  'AWS::CloudWatch::Alarm MetricName',
]);

/** A name as CloudFormation would build it in the account both installations use, in `region`. */
function resolved(v: unknown, region: string): unknown {
  const PSEUDO: Record<string, string> = {
    'AWS::AccountId': base.account,
    'AWS::Region': region,
    'AWS::Partition': 'aws',
  };
  if (Array.isArray(v)) return v.map((x) => resolved(x, region));
  if (v === null || typeof v !== 'object') return v;
  const o = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolved(x, region)]));
  if (typeof o.Ref === 'string' && o.Ref in PSEUDO) return PSEUDO[o.Ref];
  const join = o['Fn::Join'] as [string, unknown[]] | undefined;
  if (join?.[1].every((x) => typeof x === 'string')) return join[1].join(join[0]);
  const sub = o['Fn::Sub'];
  if (typeof sub === 'string')
    return sub.replace(/\$\{(AWS::\w+)\}/g, (all, n) => PSEUDO[n] ?? all);
  return o;
}

/**
 * Every fixed name a template gives a resource, as `type property value`. A name built from the
 * account or region is fixed too: both installations share those.
 */
const names = (i: Pick<Installation, 'resources'>) =>
  i.resources.flatMap(({ region, resource: { Type, Properties = {} } }) =>
    Object.entries({
      ...Properties,
      // The one name CloudFormation nests.
      ...(Properties.ResponseHeadersPolicyConfig as object | undefined),
    })
      .filter(([key, v]) => /(^Name|Name|^Domain)$/.test(key) && !LOCAL.has(`${Type} ${key}`) && v)
      .map(([key, v]) => `${Type} ${key} ${JSON.stringify(resolved(v, region))}`)
      // A reference to another resource of the same stack is not a fixed name.
      .filter((n) => !/"Ref":"(?!AWS::)|"Fn::GetAtt"/.test(n)),
  );

const ofType = (i: Installation, type: string) =>
  i.resources.filter((r) => r.resource.Type === type).map((r) => r.resource.Properties!);

describe('two installations sharing an account, region and environment name', () => {
  let a: Installation;
  let b: Installation;
  beforeAll(() => {
    a = build('muster');
    b = build('other');
  }, 240_000);

  it('share no name', () => {
    const [an, bn] = [names(a), names(b)];
    // The check sees the names it is about: log groups, functions, tables, alarms, parameters.
    for (const type of [
      'Logs::LogGroup',
      'Lambda::Function',
      'DynamoDB::Table',
      'CloudWatch::Alarm',
      'SSM::Parameter',
      'Events::Rule',
      'S3::Bucket',
      'Cognito::UserPool',
      'Cognito::UserPoolDomain',
      'CloudFront::ResponseHeadersPolicy',
    ])
      expect(
        an.some((n) => n.startsWith(`AWS::${type} `)),
        type,
      ).toBe(true);
    expect(an.filter((n) => bn.includes(n))).toEqual([]);
    expect(a.exports.length).toBeGreaterThan(0);
    expect(a.exports.filter((n) => b.exports.includes(n))).toEqual([]);
  });

  it('share no name with a customer-managed key either (its alias)', () => {
    const keyed = { encryption: { customerManagedKey: true }, evidenceCopy: undefined };
    const [an, bn] = [names(build('muster', keyed)), names(build('other', keyed))];
    expect(an.some((n) => n.startsWith('AWS::KMS::Alias '))).toBe(true);
    expect(an.filter((n) => bn.includes(n))).toEqual([]);
  }, 240_000);

  it('would see a shared name, one built from the account or nested included', () => {
    const seen = (Type: string, Properties: Record<string, unknown>, region = base.region) =>
      names({ resources: [{ region, resource: { Type, Properties } }] });
    const written = [
      'logs-123456789012',
      { 'Fn::Sub': 'logs-${AWS::AccountId}' },
      { 'Fn::Join': ['-', ['logs', { Ref: 'AWS::AccountId' }]] },
    ].map((BucketName) => seen('AWS::S3::Bucket', { BucketName }));
    // A stack in the copy's region builds its names from that region.
    expect(
      seen('AWS::S3::Bucket', { BucketName: { 'Fn::Sub': 'c-${AWS::Region}' } }, 'us-west-2'),
    ).toEqual(['AWS::S3::Bucket BucketName "c-us-west-2"']);
    // One bucket, however its name is written.
    for (const w of written) expect(w).toEqual(['AWS::S3::Bucket BucketName "logs-123456789012"']);
    expect(
      seen('AWS::CloudFront::ResponseHeadersPolicy', {
        ResponseHeadersPolicyConfig: { Name: 'x' },
      }),
    ).toHaveLength(1);
    expect(seen('AWS::Lambda::Url', { TargetFunctionName: { Ref: 'Fn' } })).toEqual([]);
  });

  it('keep the default prefix’s log names, and put any other prefix under its own folder', () => {
    const groups = (i: Installation) =>
      ofType(i, 'AWS::Logs::LogGroup')
        .map((p) => p.LogGroupName as string)
        .filter((n) => !n.startsWith('/aws/vendedlogs/'))
        .sort();
    expect(groups(a)).toContain('/muster/dev/api-access');
    expect(groups(a)).toContain('/muster/dev/websitefiles');
    for (const n of groups(a)) expect(n).toMatch(/^\/muster\/dev\/[a-z-]+$/);
    expect(groups(b)).toEqual(
      groups(a).map((n) => n.replace('/muster/dev/', '/muster/other/dev/')),
    );
  });

  it('give every alarm on Muster’s own metrics both dimensions, with their own prefix', () => {
    for (const [i, prefix] of [
      [a, 'muster'],
      [b, 'other'],
    ] as const) {
      const own = ofType(i, 'AWS::CloudWatch::Alarm').filter((p) =>
        String(p.Namespace).startsWith('Muster/'),
      );
      expect(new Set(own.map((p) => p.Namespace))).toEqual(
        new Set(['Muster/Archive', 'Muster/EvidenceCopy', 'Muster/Processing', 'Muster/Read']),
      );
      for (const p of own)
        expect(p.Dimensions, String(p.AlarmName)).toEqual([
          { Name: 'Environment', Value: 'dev' },
          { Name: 'Prefix', Value: prefix },
        ]);
    }
  });

  it('tell every function that knows its environment its prefix too', () => {
    const settings = ofType(b, 'AWS::Lambda::Function')
      .map((p) => (p.Environment as { Variables?: Record<string, string> })?.Variables ?? {})
      .filter((v) => v.MUSTER_ENVIRONMENT);
    expect(settings.length).toBeGreaterThan(8);
    for (const v of settings)
      expect(v).toMatchObject({ MUSTER_PREFIX: 'other', MUSTER_ENVIRONMENT: 'dev' });
  });

  it('count gateway refusals from the access log under both dimensions', () => {
    const [filter] = ofType(b, 'AWS::Logs::MetricFilter');
    expect(filter!.MetricTransformations).toMatchObject([
      {
        MetricNamespace: 'Muster/Read',
        Dimensions: [
          { Key: 'Prefix', Value: '$.prefix' },
          { Key: 'Environment', Value: '$.environment' },
        ],
      },
    ]);
    const [stage] = ofType(b, 'AWS::ApiGatewayV2::Stage');
    const { Format } = stage!.AccessLogSettings as { Format: string };
    expect(JSON.parse(Format)).toMatchObject({ prefix: 'other', environment: 'dev' });
  });
});

describe('the shared rules', () => {
  it('publish the dimensions the alarms read', () => {
    const publisher = readFileSync(
      new URL('../../backend/src/installation.ts', import.meta.url),
      'utf8',
    );
    const listed = /INSTALLATION_DIMENSIONS = (\[[^\]]+\])/.exec(publisher)![1]!;
    expect(Object.keys(metricDimensions({ namePrefix: 'p', environment: 'e' })).sort()).toEqual(
      (JSON.parse(listed.replaceAll("'", '"')) as string[]).sort(),
    );
  });

  it('give the scripts the same log names as the stacks', () => {
    const script = fileURLToPath(new URL('../../scripts/log-names.sh', import.meta.url));
    for (const [namePrefix, environment] of [
      ['muster', 'dev'],
      ['other', 'dev'],
      ['muster-qa', 'prod'],
      ['dev', 'muster'],
    ] as const) {
      const got = execFileSync('bash', ['-c', 'source "$1" && log_group api-access', '_', script], {
        env: { PATH: process.env.PATH, PREFIX: namePrefix, ENVIRONMENT: environment },
        encoding: 'utf8',
      });
      expect(got.trim()).toBe(logGroupName({ namePrefix, environment }, 'api-access'));
    }
  });

  it('are the only place a script names a log group', () => {
    const scripts = new URL('../../scripts/', import.meta.url);
    const named = readdirSync(scripts)
      .filter((f) => f.endsWith('.sh') && !f.startsWith('test-') && f !== 'log-names.sh')
      .filter((f) => /(^|[^\w<>.{}-])\/muster\//m.test(readFileSync(new URL(f, scripts), 'utf8')));
    expect(named).toEqual([]);
  });

  it('never give two installations one log group, even when a prefix is another’s environment', () => {
    expect(logGroupName({ namePrefix: 'muster', environment: 'foo' }, 'ingest')).toBe(
      '/muster/foo/ingest',
    );
    expect(logGroupName({ namePrefix: 'foo', environment: 'dev' }, 'ingest')).toBe(
      '/muster/foo/dev/ingest',
    );
  });
});
