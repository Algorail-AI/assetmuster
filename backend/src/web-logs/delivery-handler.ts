/**
 * Lambda entry point for the web access-log delivery's custom resource (web-stack.ts), called by
 * CDK's custom resource provider. The delivery lives in the partition's global region, which the
 * web stack names in MUSTER_DELIVERY_REGION; its IAM grants are written for that region too. The
 * stack also tells the handler which stack, names and endpoints it serves (MUSTER_WEB_LOG_*), and
 * the handler refuses a request for any other before calling CloudWatch Logs. It carries out a
 * delete only while CloudFormation is deleting, rolling back or cleaning up that stack.
 */
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  CloudWatchLogsClient,
  CreateDeliveryCommand,
  DeleteDeliveryCommand,
  DeleteDeliveryDestinationCommand,
  DeleteDeliverySourceCommand,
  DescribeDeliveriesCommand,
  GetDeliveryDestinationCommand,
  GetDeliverySourceCommand,
  ListTagsForResourceCommand,
  PutDeliveryDestinationCommand,
  PutDeliverySourceCommand,
  UpdateDeliveryConfigurationCommand,
  type Delivery as SdkDelivery,
} from '@aws-sdk/client-cloudwatch-logs';
import { createLogger } from '../logging.js';
import {
  deploymentFrom,
  differences,
  ensure,
  parseProps,
  rawDifferences,
  remove,
  type Delivery,
  type DeliveryPorts,
  type Deployment,
  type Destination,
} from './delivery.js';

const REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/;

export function deliveryRegion(env: NodeJS.ProcessEnv = process.env): string {
  const r = env.MUSTER_DELIVERY_REGION ?? '';
  if (!REGION.test(r))
    throw new Error('MUSTER_DELIVERY_REGION is missing or does not look like an AWS region name');
  return r;
}

function notFound(err: unknown): boolean {
  return (err as { name?: string }).name === 'ResourceNotFoundException';
}

async function orUndefined<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    if (notFound(err)) return undefined;
    throw err;
  }
}

async function gone(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (err) {
    if (!notFound(err)) throw err;
  }
}

export function cloudWatchPorts(logs: CloudWatchLogsClient): DeliveryPorts {
  // The get and describe calls answer without tags (seen on CloudWatch Logs, December 2026), so
  // every ownership check reads them here. A resource without an ARN has no tags to read.
  const tagsOf = async (arn: string | undefined): Promise<Record<string, string>> => {
    if (!arn) return {};
    const r = await orUndefined(logs.send(new ListTagsForResourceCommand({ resourceArn: arn })));
    return r?.tags ?? {};
  };
  const delivery = async (d: SdkDelivery): Promise<Delivery> => ({
    id: d.id ?? '',
    deliverySourceName: d.deliverySourceName ?? '',
    deliveryDestinationArn: d.deliveryDestinationArn ?? '',
    tags: await tagsOf(d.arn),
  });
  return {
    async getSource(name) {
      const r = await orUndefined(logs.send(new GetDeliverySourceCommand({ name })));
      const s = r?.deliverySource;
      return s
        ? {
            name,
            arn: s.arn ?? '',
            resourceArns: s.resourceArns ?? [],
            tags: await tagsOf(s.arn),
          }
        : undefined;
    },
    async getDestination(name) {
      const r = await orUndefined(logs.send(new GetDeliveryDestinationCommand({ name })));
      const d = r?.deliveryDestination;
      return d ? destination(name, d, await tagsOf(d.arn)) : undefined;
    },
    async deliveries(sourceName, destinationArn) {
      // DescribeDeliveries can filter by source but not by destination, so read every page.
      const out: Delivery[] = [];
      let nextToken: string | undefined;
      do {
        const r = await logs.send(new DescribeDeliveriesCommand({ nextToken, limit: 50 }));
        for (const d of r.deliveries ?? [])
          if (
            d.deliverySourceName === sourceName ||
            (destinationArn !== undefined && d.deliveryDestinationArn === destinationArn)
          )
            out.push(await delivery(d));
        nextToken = r.nextToken;
      } while (nextToken);
      return out;
    },
    async putSource(name, resourceArn, tags) {
      await logs.send(
        new PutDeliverySourceCommand({ name, resourceArn, logType: 'ACCESS_LOGS', tags }),
      );
    },
    async putDestination(name, destinationResourceArn, outputFormat, tags) {
      const r = await logs.send(
        new PutDeliveryDestinationCommand({
          name,
          outputFormat: outputFormat as never,
          deliveryDestinationConfiguration: { destinationResourceArn },
          tags,
        }),
      );
      if (!r.deliveryDestination?.arn)
        throw new Error(`PutDeliveryDestination for ${name} returned no ARN`);
      return destination(name, r.deliveryDestination, tags);
    },
    async createDelivery(sourceName, destinationArn, config, tags) {
      const r = await logs.send(
        new CreateDeliveryCommand({
          deliverySourceName: sourceName,
          deliveryDestinationArn: destinationArn,
          recordFields: config.recordFields,
          fieldDelimiter: config.fieldDelimiter,
          s3DeliveryConfiguration: {
            suffixPath: config.suffixPath,
            enableHiveCompatiblePath: false,
          },
          tags,
        }),
      );
      if (!r.delivery?.id) throw new Error('CreateDelivery returned no delivery ID');
      return r.delivery.id;
    },
    async updateDelivery(id, config) {
      await logs.send(
        new UpdateDeliveryConfigurationCommand({
          id,
          recordFields: config.recordFields,
          fieldDelimiter: config.fieldDelimiter,
          s3DeliveryConfiguration: {
            suffixPath: config.suffixPath,
            enableHiveCompatiblePath: false,
          },
        }),
      );
    },
    deleteDelivery: (id) => gone(logs.send(new DeleteDeliveryCommand({ id }))),
    deleteSource: (name) => gone(logs.send(new DeleteDeliverySourceCommand({ name }))),
    deleteDestination: (name) => gone(logs.send(new DeleteDeliveryDestinationCommand({ name }))),
  };
}

function destination(
  name: string,
  d: {
    arn?: string;
    outputFormat?: string;
    deliveryDestinationConfiguration?: { destinationResourceArn?: string };
  },
  tags: Record<string, string>,
): Destination {
  return {
    name,
    arn: d.arn ?? '',
    destinationResourceArn: d.deliveryDestinationConfiguration?.destinationResourceArn ?? '',
    outputFormat: d.outputFormat ?? '',
    tags,
  };
}

/**
 * The stack states in which CloudFormation deletes a resource: deleting the stack, rolling a
 * create or update back, or cleaning up after one. In any other (a stack at rest, or mid-update
 * before its cleanup) a delete request did not come from CloudFormation.
 */
const DELETING =
  /^(DELETE_IN_PROGRESS|(UPDATE_|IMPORT_)?ROLLBACK_IN_PROGRESS|UPDATE_(ROLLBACK_)?COMPLETE_CLEANUP_IN_PROGRESS)$/;

export interface HandlerContext {
  /** The stack's current status, from CloudFormation. */
  stackStatus(): Promise<string>;
  note?(message: string, fields: Record<string, unknown>): void;
}

/** The provider's event, as much of it as this handler reads. */
interface ProviderEvent {
  RequestType: 'Create' | 'Update' | 'Delete';
  PhysicalResourceId?: string;
  ResourceProperties?: Record<string, unknown>;
}

export async function handleEvent(
  event: ProviderEvent,
  ports: DeliveryPorts,
  deployed: Deployment,
  context: HandlerContext,
): Promise<{ PhysicalResourceId: string; Data?: Record<string, string> }> {
  if (event.RequestType === 'Delete') {
    // A delete for something this handler was not deployed for is not its to carry out. Left
    // alone, not failed: CloudFormation also sends one for a name a stack used before, in
    // properties this version may not accept, and a failed delete would block the stack's.
    const off = rawDifferences(event.ResourceProperties, deployed);
    if (off.length > 0) {
      context.note?.('delete left alone: not this deployment', { differs: off });
      return { PhysicalResourceId: event.PhysicalResourceId ?? deployed.name };
    }
    // Anyone allowed to invoke this function could send a delete; only CloudFormation sends one
    // while the stack is being deleted, rolled back or cleaned up.
    const status = await context.stackStatus();
    if (!DELETING.test(status))
      throw new Error(
        `web log delivery: refusing a delete while the stack is ${status.slice(0, 60)}: CloudFormation deletes only while deleting, rolling back or cleaning up`,
      );
    await remove(ports, deployed);
    return { PhysicalResourceId: event.PhysicalResourceId ?? deployed.name };
  }
  const props = parseProps(event.ResourceProperties);
  const off = differences(props, deployed);
  // Checked before any call, so a mistyped or forged request deletes nothing on its way to an
  // IAM refusal. A stack whose distribution or log bucket is replaced deploys the handler with
  // the new values first, so its own requests match.
  if (off.length > 0)
    throw new Error(
      `web log delivery: the request's ${off.join(', ')} differ from what this handler was deployed for; refusing`,
    );
  // The physical ID is the name, which rule 0 of the deployed-state check pins: it never
  // changes, so CloudFormation never replaces (and later deletes) the delivery on an update.
  const id = await ensure(ports, props, event.RequestType === 'Create');
  return { PhysicalResourceId: props.name, Data: { DeliveryId: id } };
}

/** The status of the stack with this ID, asked in the stack's own region. */
export async function stackStatus(stackId: string): Promise<string> {
  const cfn = new CloudFormationClient({ region: stackId.split(':')[3] });
  const r = await cfn.send(new DescribeStacksCommand({ StackName: stackId }));
  const status = r.Stacks?.[0]?.StackStatus;
  if (!status) throw new Error('web log delivery: CloudFormation gave no status for its stack');
  return status;
}

export async function handler(event: ProviderEvent) {
  const log = createLogger({ component: 'web-log-delivery' });
  const ports = cloudWatchPorts(new CloudWatchLogsClient({ region: deliveryRegion() }));
  try {
    const deployed = deploymentFrom(process.env);
    const r = await handleEvent(event, ports, deployed, {
      stackStatus: () => stackStatus(deployed.stackId),
      note: (m, f) => log.warn(m, { requestType: event.RequestType, ...f }),
    });
    log.info('done', { requestType: event.RequestType, physicalResourceId: r.PhysicalResourceId });
    return r;
  } catch (err) {
    log.error('failed', {
      requestType: event.RequestType,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
