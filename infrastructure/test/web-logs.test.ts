import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CfnElement, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { RegionInfo } from 'aws-cdk-lib/region-info';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';
import {
  deliveryRegion,
  OWNER_TAG,
  WEB_LOG_FIELDS,
  WEB_LOG_LEFT_OUT,
  WEB_LOG_PREFIX,
} from '../lib/web-logs.js';

const assets = fileURLToPath(new URL('./fixtures/web', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../../scripts/check-web-logs.sh', import.meta.url));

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

/** A template value as text: joins flattened, references as ${LogicalId} or ${AWS::Pseudo}. */
function render(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(render);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('Fn::Join' in o) {
      const [sep, parts] = o['Fn::Join'] as [string, unknown[]];
      return parts.map(render).join(sep);
    }
    if ('Ref' in o) return `\${${String(o.Ref)}}`;
    if ('Fn::GetAtt' in o) return `\${${(o['Fn::GetAtt'] as string[]).join('.')}}`;
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, render(x)]));
  }
  return v;
}

const asList = (v: unknown) => (Array.isArray(v) ? v : [v]);

/** IAM statements compared as sets: CDK sorts actions and resources and may wrap one value. */
function norm(statements: unknown[]): unknown[] {
  const sorted = (v: unknown) => asList(v).map(String).sort();
  return statements.map((raw) => {
    const st = raw as Record<string, unknown>;
    const out: Record<string, unknown> = {
      ...st,
      Action: sorted(st.Action),
      Resource: sorted(st.Resource),
    };
    if (st.Condition)
      out.Condition = Object.fromEntries(
        Object.entries(st.Condition as Record<string, Record<string, unknown>>).map(
          ([op, keys]) => [
            op,
            Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, sorted(v)])),
          ],
        ),
      );
    return out;
  });
}

describe('web access logs (CloudFront standard logging, version 2)', () => {
  // A web stack outside the partition's global region: the delivery must still go there.
  let stack: Stack;
  let t: Template;
  let resources: Record<
    string,
    { Type: string; Properties: Record<string, unknown>; DependsOn?: string[] }
  >;
  const id = (c: { node: { defaultChild?: unknown } } | CfnElement) =>
    stack.getLogicalId(
      ('node' in c && c.node.defaultChild ? c.node.defaultChild : c) as CfnElement,
    );

  beforeAll(() => {
    const built = buildApp(
      parseConfig({ ...base, region: 'eu-west-1', web: { hosting: true } }),
      undefined,
      { webAssetsPath: assets },
    );
    stack = built.web!;
    t = Template.fromStack(stack);
    resources = t.toJSON().Resources;
  }, 120_000);

  const custom = () => {
    const found = Object.entries(resources).filter(
      ([, r]) => r.Type === 'Custom::MusterWebLogDelivery',
    );
    expect(found).toHaveLength(1);
    return found[0]!;
  };
  const byType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
  const handlerStatements = () => {
    const [, policy] = byType('AWS::IAM::Policy').find(([k]) =>
      k.startsWith('WebLogDeliveryRoleDefaultPolicy'),
    )!;
    return render((policy.Properties.PolicyDocument as { Statement: unknown[] }).Statement) as {
      Action: string | string[];
      Resource: string | string[];
      Condition?: Record<string, Record<string, unknown>>;
    }[];
  };
  const dist = () =>
    `arn:\${AWS::Partition}:cloudfront::\${AWS::AccountId}:distribution/\${${id(stack.node.findChild('Distribution') as never)}}`;
  const logsBucket = () => id(stack.node.findChild('Logs') as never);
  const logsArn = (type: string, name: string) =>
    `arn:\${AWS::Partition}:logs:${deliveryRegion('eu-west-1')}:\${AWS::AccountId}:${type}:${name}`;

  it('turns legacy logging off', () => {
    const found = byType('AWS::CloudFront::Distribution');
    expect(found).toHaveLength(1);
    expect(found[0]![1].Properties.DistributionConfig).not.toHaveProperty('Logging');
  });

  it('delivers exactly the kept fields, never the query string, referrer or cookies', () => {
    const [, r] = custom();
    expect(r.Properties.RecordFields).toEqual([...WEB_LOG_FIELDS]);
    for (const f of WEB_LOG_LEFT_OUT) expect(r.Properties.RecordFields).not.toContain(f);
    expect(new Set(WEB_LOG_FIELDS).size).toBe(WEB_LOG_FIELDS.length);
  });

  it('names the installation, this distribution, the bucket prefix and the stack', () => {
    const [, r] = custom();
    expect(render(r.Properties)).toMatchObject({
      Name: 'muster-test-web',
      DistributionArn: dist(),
      DestinationArn: `\${${logsBucket()}.Arn}/${WEB_LOG_PREFIX}`,
      SuffixPath: '{DistributionId}/{yyyy}/{MM}/{dd}/{HH}',
      StackId: '${AWS::StackId}',
    });
  });

  it('sets the delivery up in the partition global region the SDK names, handler and grants alike', () => {
    const region = deliveryRegion('eu-west-1');
    const [, fn] = byType('AWS::Lambda::Function').find(
      ([k]) => k.startsWith('WebLogDelivery') && !k.includes('Provider'),
    )!;
    expect(render(fn.Properties.Environment)).toEqual({
      Variables: { MUSTER_DELIVERY_REGION: region },
    });
    const logsArns = handlerStatements()
      .flatMap((s) => asList(s.Resource))
      .filter((a) => a.includes(':logs:') && !a.includes('log-group'));
    expect(logsArns.length).toBeGreaterThan(0);
    for (const a of logsArns) expect(a).toContain(`:logs:${region}:`);
  });

  it('admits the delivery service under the prefix only, for this source, with the owner full control', () => {
    const [, policy] = byType('AWS::S3::BucketPolicy').find(
      ([, p]) => render(p.Properties.Bucket) === `\${${logsBucket()}}`,
    )!;
    const statements = render(
      (policy.Properties.PolicyDocument as { Statement: unknown[] }).Statement,
    ) as {
      Sid?: string;
      Principal?: unknown;
    }[];
    const delivery = statements.filter((s) =>
      JSON.stringify(s.Principal ?? '').includes('delivery.logs'),
    );
    expect(delivery).toEqual([
      {
        Sid: 'WebAccessLogDelivery',
        Effect: 'Allow',
        Principal: { Service: 'delivery.logs.amazonaws.com' },
        Action: 's3:PutObject',
        Resource: `\${${logsBucket()}.Arn}/${WEB_LOG_PREFIX}/*`,
        Condition: {
          StringEquals: {
            's3:x-amz-acl': 'bucket-owner-full-control',
            'aws:SourceAccount': '${AWS::AccountId}',
          },
          ArnEquals: { 'aws:SourceArn': logsArn('delivery-source', 'muster-test-web') },
        },
      },
    ]);
  });

  it('lets the handler touch only its own source, destination and tagged deliveries', () => {
    const source = logsArn('delivery-source', 'muster-test-web');
    const destination = logsArn('delivery-destination', 'muster-test-web');
    const anyDelivery = logsArn('delivery', '*');
    const own = { [`aws:ResourceTag/${OWNER_TAG}`]: '${AWS::StackId}' };
    const req = { [`aws:RequestTag/${OWNER_TAG}`]: '${AWS::StackId}' };
    expect(norm(handlerStatements())).toEqual(
      norm([
        {
          Effect: 'Allow',
          Action: 'logs:PutDeliverySource',
          Resource: source,
          Condition: {
            'ForAllValues:ArnEquals': { 'logs:LogGeneratingResourceArns': dist() },
            Null: { 'logs:LogGeneratingResourceArns': 'false' },
          },
        },
        {
          Effect: 'Allow',
          Action: 'logs:PutDeliveryDestination',
          Resource: destination,
          Condition: {
            ArnEquals: {
              'logs:DeliveryDestinationResourceArn': `\${${logsBucket()}.Arn}/${WEB_LOG_PREFIX}`,
            },
          },
        },
        {
          Effect: 'Allow',
          Action: [
            'logs:GetDeliverySource',
            'logs:GetDeliveryDestination',
            'logs:DeleteDeliverySource',
            'logs:DeleteDeliveryDestination',
          ],
          Resource: [source, destination],
        },
        {
          Effect: 'Allow',
          Action: ['logs:CreateDelivery', 'logs:TagResource'],
          Resource: [anyDelivery, source, destination],
          Condition: {
            StringEquals: req,
            'ForAllValues:StringEquals': { 'aws:TagKeys': OWNER_TAG },
          },
        },
        {
          Effect: 'Allow',
          Action: ['logs:UpdateDeliveryConfiguration', 'logs:DeleteDelivery'],
          Resource: [anyDelivery, source, destination],
          Condition: { StringEquals: own },
        },
        { Effect: 'Allow', Action: 'logs:DescribeDeliveries', Resource: '*' },
        // The get and describe answers carry no tags: ownership is read here, changing nothing.
        {
          Effect: 'Allow',
          Action: 'logs:ListTagsForResource',
          Resource: [anyDelivery, source, destination],
        },
        {
          Effect: 'Allow',
          Action: 'cloudfront:AllowVendedLogDeliveryForResource',
          Resource: dist(),
        },
      ]),
    );
  });

  it('waits for the bucket policy and the handler grants before it runs', () => {
    const [, r] = custom();
    const policy = byType('AWS::S3::BucketPolicy').find(
      ([, p]) => render(p.Properties.Bucket) === `\${${logsBucket()}}`,
    )![0];
    const grants = byType('AWS::IAM::Policy').find(([k]) =>
      k.startsWith('WebLogDeliveryRoleDefaultPolicy'),
    )![0];
    expect(r.DependsOn).toEqual(expect.arrayContaining([policy, grants]));
  });

  it('gives the provider framework only its logs and the handler, never a managed policy', () => {
    const roles = byType('AWS::IAM::Role').filter(([k]) => k.startsWith('WebLogDelivery'));
    expect(roles).toHaveLength(2);
    for (const [, role] of roles) expect(role.Properties).not.toHaveProperty('ManagedPolicyArns');
    const [, framework] = byType('AWS::IAM::Policy').find(([k]) =>
      k.startsWith('WebLogDeliveryProviderRoleDefaultPolicy'),
    )!;
    const actions = (
      render((framework.Properties.PolicyDocument as { Statement: unknown[] }).Statement) as {
        Action: unknown;
      }[]
    ).flatMap((s) => asList(s.Action));
    // CDK's framework checks the handler is ready, then invokes it.
    expect(new Set(actions)).toEqual(new Set(['lambda:GetFunction', 'lambda:InvokeFunction']));
  });
});

describe('the delivery region', () => {
  it('is a well-formed region for every commercial region CDK knows, and the same one for all', () => {
    const commercial = RegionInfo.regions.filter((r) => r.partition === 'aws').map((r) => r.name);
    expect(commercial.length).toBeGreaterThan(20);
    const named = new Set(commercial.map(deliveryRegion));
    expect(named.size).toBe(1);
    expect([...named][0]).toMatch(/^[a-z]{2}(-[a-z]+)+-\d+$/);
  });
});

describe('scripts/check-web-logs.sh', () => {
  const text = readFileSync(SCRIPT, 'utf8');
  const list = (name: string) => {
    const m = new RegExp(`^${name}=\\(([^)]*(?:\\)[^)]*)*?)\\)$`, 'm').exec(text);
    expect(m, name).not.toBeNull();
    return m![1]!
      .trim()
      .split(/\s+/)
      .map((f) => f.replace(/^'|'$/g, ''));
  };

  it('checks the same kept and left-out fields as the delivery', () => {
    expect(list('KEPT')).toEqual([...WEB_LOG_FIELDS]);
    expect(list('LEFT_OUT')).toEqual([...WEB_LOG_LEFT_OUT]);
  });
});
