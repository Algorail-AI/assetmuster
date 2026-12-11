import { partition } from '@aws-sdk/core/client';
import {
  ArnFormat,
  Aws,
  CustomResource,
  Duration,
  RemovalPolicy,
  Stack,
  Token,
  Validations,
  type CfnElement,
} from 'aws-cdk-lib';
import type * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as cr from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';
import type { DeploymentConfig } from './config.js';
import { musterFunction, retentionFor } from './function.js';

/**
 * The fields each web access-log record keeps (CloudFront standard logging, version 2). Left
 * out: the query string, which carries the sign-in callback's one-time code and state; the
 * referrer and cookies; and four field-level-encryption and range fields Muster never uses.
 * AWS's template for this log type marks no field mandatory (checked on the dev account).
 * scripts/check-web-logs.sh holds the same list; a test keeps the two equal.
 */
export const WEB_LOG_FIELDS = [
  'date',
  'time',
  'x-edge-location',
  'c-country',
  'c-ip',
  'c-port',
  'x-forwarded-for',
  'cs(User-Agent)',
  'cs-method',
  'cs(Host)',
  'x-host-header',
  'cs-uri-stem',
  'cs-protocol',
  'cs-protocol-version',
  'cs-bytes',
  'ssl-protocol',
  'ssl-cipher',
  'sc-status',
  'sc-bytes',
  'sc-content-type',
  'sc-content-len',
  'x-edge-result-type',
  'x-edge-response-result-type',
  'x-edge-detailed-result-type',
  'x-edge-request-id',
  'cache-behavior-path-pattern',
  'time-taken',
  'time-to-first-byte',
] as const;

/** Fields CloudFront offers that the records must never carry. */
export const WEB_LOG_LEFT_OUT = [
  'cs-uri-query',
  'cs(Referer)',
  'cs(Cookie)',
  'fle-status',
  'fle-encrypted-fields',
  'sc-range-start',
  'sc-range-end',
] as const;

/** The log bucket's prefix for these records, beside the legacy `cloudfront/` and `site-bucket/`. */
export const WEB_LOG_PREFIX = 'cloudfront-v2';
/** Under the prefix: one folder per distribution and hour. */
export const WEB_LOG_SUFFIX = '{DistributionId}/{yyyy}/{MM}/{dd}/{HH}';
export const OWNER_TAG = 'muster:stack-id';

/**
 * The region CloudFront's log delivery must be set up in: the partition's global region, from
 * the AWS SDK's partition data (the handler is handed the same value). No region name is written
 * in Muster's code (INV-P1).
 */
export function deliveryRegion(region: string): string {
  // The SDK's partition data carries this field; its published type leaves it out.
  const r = (partition(region) as { implicitGlobalRegion?: unknown }).implicitGlobalRegion;
  if (typeof r !== 'string' || !/^[a-z]{2}(-[a-z]+)+-\d+$/.test(r))
    throw new Error(`the AWS SDK names no usable global region for ${region}'s partition`);
  return r;
}

/**
 * The distribution's access logs, delivered by CloudFront standard logging (version 2) into
 * `<log bucket>/cloudfront-v2/` with the field list above. CloudFormation cannot create the
 * delivery in another region, so a custom resource does (backend/src/web-logs). Its role may
 * touch only the source and destination named for this installation, the source only for this
 * distribution and the destination only into this bucket and prefix, and only deliveries that
 * carry this stack's tag.
 */
export function webAccessLogs(
  scope: Construct,
  config: DeploymentConfig,
  distribution: cloudfront.Distribution,
  bucket: s3.Bucket,
): CustomResource {
  const stack = Stack.of(scope);
  if (config.region === undefined) throw new Error('web access logs need the deployment region');
  const region = deliveryRegion(config.region);
  const name = `${config.namePrefix}-${config.environment}-web`;
  const logsArn = (resource: string, resourceName: string) =>
    stack.formatArn({
      service: 'logs',
      region,
      resource,
      resourceName,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
  const sourceArn = logsArn('delivery-source', name);
  const destinationArn = logsArn('delivery-destination', name);
  const anyDelivery = logsArn('delivery', '*');
  const into = `${bucket.bucketArn}/${WEB_LOG_PREFIX}`;
  const ownedBy = (key: 'aws:RequestTag' | 'aws:ResourceTag') => ({
    StringEquals: { [`${key}/${OWNER_TAG}`]: Aws.STACK_ID },
  });

  // CloudWatch Logs' delivery service may write only under the prefix, only for this account's
  // delivery source of that name, handing the objects to the bucket owner. Declared here so
  // CloudWatch Logs never appends a broader statement of its own.
  const policy = bucket.addToResourcePolicy(
    new iam.PolicyStatement({
      sid: 'WebAccessLogDelivery',
      principals: [new iam.ServicePrincipal('delivery.logs.amazonaws.com')],
      actions: ['s3:PutObject'],
      resources: [bucket.arnForObjects(`${WEB_LOG_PREFIX}/*`)],
      conditions: {
        StringEquals: {
          's3:x-amz-acl': 'bucket-owner-full-control',
          'aws:SourceAccount': Aws.ACCOUNT_ID,
        },
        ArnEquals: { 'aws:SourceArn': sourceArn },
      },
    }),
  );
  if (!policy.policyDependable) throw new Error('the log bucket has no policy to depend on');

  const fn = musterFunction(
    scope,
    'WebLogDelivery',
    'web-logs/delivery-handler.ts',
    config,
    { MUSTER_DELIVERY_REGION: region },
    { timeout: Duration.minutes(2) },
  );
  const grant = (s: iam.PolicyStatementProps) => fn.addToRolePolicy(new iam.PolicyStatement(s));
  grant({
    actions: ['logs:PutDeliverySource'],
    resources: [sourceArn],
    conditions: {
      'ForAllValues:ArnEquals': {
        'logs:LogGeneratingResourceArns': [distribution.distributionArn],
      },
      Null: { 'logs:LogGeneratingResourceArns': 'false' },
    },
  });
  grant({
    actions: ['logs:PutDeliveryDestination'],
    resources: [destinationArn],
    conditions: { ArnEquals: { 'logs:DeliveryDestinationResourceArn': into } },
  });
  grant({
    actions: [
      'logs:GetDeliverySource',
      'logs:GetDeliveryDestination',
      'logs:DeleteDeliverySource',
      'logs:DeleteDeliveryDestination',
    ],
    resources: [sourceArn, destinationArn],
  });
  // Creating a resource with tags is a tagging call too: only with this stack's tag, and no
  // other key.
  grant({
    actions: ['logs:CreateDelivery', 'logs:TagResource'],
    resources: [anyDelivery, sourceArn, destinationArn],
    conditions: {
      ...ownedBy('aws:RequestTag'),
      'ForAllValues:StringEquals': { 'aws:TagKeys': [OWNER_TAG] },
    },
  });
  // Delivery IDs are generated, so the tag, not the name, binds these to this stack's delivery.
  grant({
    actions: ['logs:UpdateDeliveryConfiguration', 'logs:DeleteDelivery'],
    resources: [anyDelivery, sourceArn, destinationArn],
    conditions: ownedBy('aws:ResourceTag'),
  });
  // DescribeDeliveries supports no resource restriction; it lists, and changes nothing. The get
  // and describe calls answer without tags, so ownership is read with ListTagsForResource, on
  // any delivery (a foreign one must be seen to be refused) and on the named source and
  // destination.
  grant({ actions: ['logs:DescribeDeliveries'], resources: ['*'] });
  grant({
    actions: ['logs:ListTagsForResource'],
    resources: [anyDelivery, sourceArn, destinationArn],
  });
  grant({
    actions: ['cloudfront:AllowVendedLogDeliveryForResource'],
    resources: [distribution.distributionArn],
  });

  // CDK's provider framework calls the handler and answers CloudFormation. It gets a role and log
  // group of its own, with nothing but its logs and the right to invoke the handler.
  const removalPolicy =
    config.removalPolicy === 'retain' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
  const frameworkLogs = new logs.LogGroup(scope, 'WebLogDeliveryProviderLogs', {
    logGroupName: `/muster/${config.environment}/weblogdeliveryprovider`,
    retention: retentionFor(config.logging.retentionDays),
    removalPolicy,
  });
  const frameworkRole = new iam.Role(scope, 'WebLogDeliveryProviderRole', {
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    description: 'Muster web log delivery custom resource provider',
    inlinePolicies: {
      logs: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
            resources: [frameworkLogs.logGroupArn],
          }),
        ],
      }),
    },
  });
  const provider = new cr.Provider(scope, 'WebLogDeliveryProvider', {
    onEventHandler: fn,
    frameworkOnEventRole: frameworkRole,
    logGroup: frameworkLogs,
  });
  const handlerId = stack.getLogicalId(fn.node.defaultChild as CfnElement);
  Validations.of(frameworkRole).acknowledge({
    id: `AwsSolutions-IAM5[Resource::<${handlerId}.Arn>:*]`,
    reason:
      "CDK's custom resource provider may invoke any version of the web log delivery handler, and nothing else.",
  });
  const frameworkFn = provider.node.findChild('framework-onEvent');
  Validations.of(frameworkFn).acknowledge({
    id: 'AwsSolutions-L1',
    reason: "CDK's custom resource provider pins its own runtime; it runs only during deployment.",
  });
  const handlerRole = Validations.of(fn.role!);
  handlerRole.acknowledge({
    id: 'AwsSolutions-IAM5[Resource::*]',
    reason: 'logs:DescribeDeliveries supports no resource restriction; it only lists deliveries.',
  });
  // cdk-nag prints the account itself when the stack has it.
  const account = Token.isUnresolved(stack.account) ? '<AWS::AccountId>' : stack.account;
  handlerRole.acknowledge({
    id: `AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:logs:${region}:${account}:delivery:*]`,
    reason:
      "Delivery IDs are generated by CloudWatch Logs, so no name can be written: creating one needs this stack's muster:stack-id tag in the request, updating or deleting one needs it on the delivery, and reading tags (to tell this stack's delivery from another's) changes nothing.",
  });

  const delivery = new CustomResource(scope, 'WebLogDeliveryResource', {
    serviceToken: provider.serviceToken,
    resourceType: 'Custom::MusterWebLogDelivery',
    properties: {
      Name: name,
      DistributionArn: distribution.distributionArn,
      DestinationArn: into,
      RecordFields: [...WEB_LOG_FIELDS],
      SuffixPath: WEB_LOG_SUFFIX,
      StackId: Aws.STACK_ID,
    },
  });
  // The bucket must admit the delivery service, and the handler hold its grants, first.
  delivery.node.addDependency(policy.policyDependable);
  delivery.node.addDependency(fn.role!);
  return delivery;
}
