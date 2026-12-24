import { partition } from '@aws-sdk/core/client';
import { WEB_LOG_FIELDS } from '@muster/shared';
import {
  ArnFormat,
  Aws,
  CustomResource,
  Duration,
  Fn,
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
import { logGroupName, type DeploymentConfig } from './config.js';
import { musterFunction, retentionFor } from './function.js';

// The fields each record keeps, and those it must never carry: shared with the handler, which
// refuses any other field.
export { WEB_LOG_FIELDS, WEB_LOG_LEFT_OUT } from '@muster/shared';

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
 * `<log bucket>/cloudfront-v2/` with the shared field list. CloudFormation cannot create the
 * delivery in another region, so a custom resource does (backend/src/web-logs).
 *
 * The source and destination are named for this instance of the stack, so no other stack's
 * share a name, and the handler's role may touch only them: the source only for this
 * distribution, the destination only into this bucket and prefix, each made only with this
 * stack's tag and deleted only while it carries it. A delivery's ID is generated, so for
 * deliveries the tag does the binding: one is created only with this stack's tag, which may be
 * written only as it is created, and updated or deleted only while it carries it.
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
  // The stack ID ends in a UUID; its first 8 characters tell this stack instance from any other
  // of the same name, so a stack made again later never meets its predecessor's leftovers, and a
  // retained bucket's grant names a source no later stack will have.
  const instance = Fn.select(0, Fn.split('-', Fn.select(2, Fn.split('/', Aws.STACK_ID))));
  const name = `${config.namePrefix}-${config.environment}-web-${instance}`;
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
  // A delivery being created has no ID yet: CloudWatch Logs checks the tagging that comes with
  // the create against the literal name `delivery:*`, which IAM's ${*} matches and nothing else
  // does (measured on the dev account, December 2026). So tags go on as a delivery is made, and
  // never onto one that exists.
  const newDelivery = logsArn('delivery', '${*}');
  const into = `${bucket.bucketArn}/${WEB_LOG_PREFIX}`;
  const ownedBy = (key: 'aws:RequestTag' | 'aws:ResourceTag') => ({
    StringEquals: { [`${key}/${OWNER_TAG}`]: Aws.STACK_ID },
  });
  // A request that writes tags must write this stack's, and no other key.
  const taggedAsOwn = {
    ...ownedBy('aws:RequestTag'),
    'ForAllValues:StringEquals': { 'aws:TagKeys': [OWNER_TAG] },
  };
  // A named source or destination that exists must already be this stack's: one being created
  // has no tags yet. (A delivery has no name to be taken over by: see newDelivery.)
  const notAnother = {
    StringEqualsIfExists: { [`aws:ResourceTag/${OWNER_TAG}`]: Aws.STACK_ID },
  };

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
    {
      MUSTER_DELIVERY_REGION: region,
      // What the handler serves: it refuses a request for anything else.
      MUSTER_WEB_LOG_NAME: name,
      MUSTER_WEB_LOG_STACK_ID: Aws.STACK_ID,
      MUSTER_WEB_LOG_DISTRIBUTION_ARN: distribution.distributionArn,
      MUSTER_WEB_LOG_DESTINATION_ARN: into,
      ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
    },
    // One request at a time: two overlapping requests could otherwise undo each other's work.
    { timeout: Duration.minutes(2), reservedConcurrentExecutions: 1 },
  );
  const grant = (s: iam.PolicyStatementProps) => fn.addToRolePolicy(new iam.PolicyStatement(s));
  grant({
    actions: ['logs:PutDeliverySource'],
    resources: [sourceArn],
    conditions: {
      ...taggedAsOwn,
      ...notAnother,
      'ForAllValues:ArnEquals': {
        'logs:LogGeneratingResourceArns': [distribution.distributionArn],
      },
      Null: { 'logs:LogGeneratingResourceArns': 'false' },
    },
  });
  grant({
    actions: ['logs:PutDeliveryDestination'],
    resources: [destinationArn],
    conditions: {
      ...taggedAsOwn,
      ...notAnother,
      ArnEquals: { 'logs:DeliveryDestinationResourceArn': into },
    },
  });
  grant({
    actions: ['logs:GetDeliverySource', 'logs:GetDeliveryDestination'],
    resources: [sourceArn, destinationArn],
  });
  grant({
    actions: ['logs:DeleteDeliverySource', 'logs:DeleteDeliveryDestination'],
    resources: [sourceArn, destinationArn],
    conditions: ownedBy('aws:ResourceTag'),
  });
  // Creating anything with tags is a tagging call too.
  grant({ actions: ['logs:TagResource'], resources: [newDelivery], conditions: taggedAsOwn });
  grant({
    actions: ['logs:TagResource'],
    resources: [sourceArn, destinationArn],
    conditions: { ...taggedAsOwn, ...notAnother },
  });
  // A delivery is made only with this stack's tag, and only between this stack's source and
  // destination, which must carry it already.
  grant({ actions: ['logs:CreateDelivery'], resources: [anyDelivery], conditions: taggedAsOwn });
  grant({
    actions: ['logs:CreateDelivery'],
    resources: [sourceArn, destinationArn],
    conditions: {
      ...taggedAsOwn,
      StringEquals: {
        ...taggedAsOwn.StringEquals,
        ...ownedBy('aws:ResourceTag').StringEquals,
      },
    },
  });
  // Changing a delivery is checked against it, its source and its destination: all this stack's.
  grant({
    actions: ['logs:UpdateDeliveryConfiguration'],
    resources: [anyDelivery, sourceArn, destinationArn],
    conditions: ownedBy('aws:ResourceTag'),
  });
  grant({
    actions: ['logs:DeleteDelivery'],
    resources: [anyDelivery],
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
  // The handler carries out a delete only while CloudFormation is deleting, rolling back or
  // cleaning up this stack: it reads the stack's status, and nothing else.
  grant({ actions: ['cloudformation:DescribeStacks'], resources: [Aws.STACK_ID] });

  // CDK's provider framework calls the handler and answers CloudFormation. It gets a role and log
  // group of its own, with nothing but its logs and the right to invoke the handler.
  const removalPolicy =
    config.removalPolicy === 'retain' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
  const frameworkLogs = new logs.LogGroup(scope, 'WebLogDeliveryProviderLogs', {
    logGroupName: logGroupName(config, 'weblogdeliveryprovider'),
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
  handlerRole.acknowledge({
    id: `AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:logs:${region}:${account}:delivery:<*>]`,
    reason:
      "Not a wildcard: ${*} is IAM's literal asterisk, the name CloudWatch Logs checks the tagging of a delivery being created against. It admits no existing delivery.",
  });

  // Never rename this construct. A new logical ID makes CloudFormation create the new resource,
  // which takes the stack's existing delivery over, and then delete the old one, which would
  // remove that delivery from under it (test: web-logs.test.ts pins the ID).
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
