/**
 * The web interface's access-log delivery (CloudFront standard logging, version 2): a delivery
 * source for the distribution, a delivery destination in the log bucket, and the delivery that
 * joins them with a chosen field list, so the sign-in callback's query string never reaches a
 * log. CloudFront's delivery must live in the partition's global region, which the web stack's
 * own CloudFormation cannot reach, so a custom resource in the web stack keeps it (this module
 * is its logic; delivery-handler.ts is the Lambda entry).
 *
 * Ownership. The source and destination are named for the installation and this instance of the
 * web stack (`<prefix>-<environment>-web-<first 8 characters of the stack's ID>`), and they and
 * the delivery are tagged with the stack's ID. Nothing that exists under those names without this
 * stack's tag is overwritten, and no delivery without it is repointed or deleted: two stacks can
 * never take each other's logging over, and a retry after a lost answer finds its own work and
 * goes on. The handler is deployed knowing its stack, names and endpoints (deploymentFrom), and
 * refuses a request for any other, so a forged or mistyped request changes nothing.
 */
import { WEB_LOG_FIELDS } from '@muster/shared';

export const OWNER_TAG = 'muster:stack-id';

export interface WebLogProps {
  /** `<namePrefix>-<environment>-web-<8 hex>`: the source's and the destination's name. */
  name: string;
  /** The distribution whose access logs are delivered. */
  distributionArn: string;
  /** The log bucket's ARN followed by the key prefix, `arn:...:s3:::bucket/cloudfront-v2`. */
  destinationArn: string;
  recordFields: string[];
  /** Where in the prefix each file goes, from CloudWatch Logs' suffix variables. */
  suffixPath: string;
  /** The web stack's ID: the value of the owner tag. */
  stackId: string;
}

export interface Source {
  name: string;
  arn: string;
  resourceArns: string[];
  tags: Record<string, string>;
}

export interface Destination {
  name: string;
  arn: string;
  destinationResourceArn: string;
  outputFormat: string;
  tags: Record<string, string>;
}

export interface Delivery {
  id: string;
  deliverySourceName: string;
  deliveryDestinationArn: string;
  tags: Record<string, string>;
}

export interface DeliveryConfig {
  recordFields: string[];
  fieldDelimiter: string;
  suffixPath: string;
}

/** The CloudWatch Logs calls this needs, in the partition's global region. */
export interface DeliveryPorts {
  getSource(name: string): Promise<Source | undefined>;
  getDestination(name: string): Promise<Destination | undefined>;
  /** Every delivery from this source, or into this destination ARN. */
  deliveries(sourceName: string, destinationArn: string | undefined): Promise<Delivery[]>;
  putSource(name: string, resourceArn: string, tags: Record<string, string>): Promise<void>;
  putDestination(
    name: string,
    destinationResourceArn: string,
    outputFormat: string,
    tags: Record<string, string>,
  ): Promise<Destination>;
  createDelivery(
    sourceName: string,
    destinationArn: string,
    config: DeliveryConfig,
    tags: Record<string, string>,
  ): Promise<string>;
  updateDelivery(id: string, config: DeliveryConfig): Promise<void>;
  /** Each delete accepts a resource that is already gone. */
  deleteDelivery(id: string): Promise<void>;
  deleteSource(name: string): Promise<void>;
  deleteDestination(name: string): Promise<void>;
}

/** W3C text, tab-separated (the format's own separator; user agents contain spaces). */
export const OUTPUT_FORMAT = 'w3c';
export const FIELD_DELIMITER = '\t';

const SHAPE = {
  name: /^[a-z][a-z0-9-]{1,48}-web-[0-9a-f]{8}$/,
  distributionArn: /^arn:aws[a-z-]*:cloudfront::\d{12}:distribution\/[A-Z0-9]+$/,
  destinationArn: /^arn:aws[a-z-]*:s3:::[a-z0-9.-]{3,63}\/[a-z0-9-]+$/,
  stackId: /^arn:aws[a-z-]*:cloudformation:[a-z0-9-]+:\d{12}:stack\/[A-Za-z0-9-]+\/[0-9a-f-]{36}$/,
};

function text(raw: Record<string, unknown>, key: string, shape: RegExp): string {
  const v = raw[key];
  if (typeof v !== 'string' || !shape.test(v))
    throw new Error(`web log delivery: ${key} is missing or malformed`);
  return v;
}

const ALLOWED = new Set<string>(WEB_LOG_FIELDS);

/**
 * The custom resource's properties, checked: CloudFormation passes every value as text. Every
 * field must be one of WEB_LOG_FIELDS, so no request can add the query string, the referrer or
 * cookies back.
 */
export function parseProps(raw: Record<string, unknown> | undefined): WebLogProps {
  if (!raw) throw new Error('web log delivery: no properties');
  const fields = raw.RecordFields;
  if (!Array.isArray(fields) || fields.length === 0)
    throw new Error('web log delivery: RecordFields is missing or malformed');
  for (const f of fields)
    if (typeof f !== 'string' || !ALLOWED.has(f))
      throw new Error(
        `web log delivery: RecordFields holds ${JSON.stringify(f).slice(0, 40)}, which is not an allowed field`,
      );
  if (new Set(fields).size !== fields.length)
    throw new Error('web log delivery: RecordFields names a field twice');
  return {
    name: text(raw, 'Name', SHAPE.name),
    distributionArn: text(raw, 'DistributionArn', SHAPE.distributionArn),
    destinationArn: text(raw, 'DestinationArn', SHAPE.destinationArn),
    recordFields: fields as string[],
    suffixPath: text(raw, 'SuffixPath', /^[A-Za-z0-9{}/_-]+$/),
    stackId: text(raw, 'StackId', SHAPE.stackId),
  };
}

/** What the handler was deployed for: its stack, its names and the two endpoints. */
export type Deployment = Pick<
  WebLogProps,
  'name' | 'stackId' | 'distributionArn' | 'destinationArn'
>;

/** The handler's deployment, from the environment the web stack gives it. */
export function deploymentFrom(env: Record<string, string | undefined>): Deployment {
  const get = (key: string, shape: RegExp) => {
    const v = env[key];
    if (v === undefined || !shape.test(v))
      throw new Error(`web log delivery: ${key} is missing or malformed`);
    return v;
  };
  return {
    name: get('MUSTER_WEB_LOG_NAME', SHAPE.name),
    stackId: get('MUSTER_WEB_LOG_STACK_ID', SHAPE.stackId),
    distributionArn: get('MUSTER_WEB_LOG_DISTRIBUTION_ARN', SHAPE.distributionArn),
    destinationArn: get('MUSTER_WEB_LOG_DESTINATION_ARN', SHAPE.destinationArn),
  };
}

/** Which of the request's names, stack or endpoints differ from the deployment's. */
export function differences(props: WebLogProps, deployed: Deployment): string[] {
  return (['name', 'stackId', 'distributionArn', 'destinationArn'] as const).filter(
    (k) => props[k] !== deployed[k],
  );
}

const PROPERTY = {
  name: 'Name',
  stackId: 'StackId',
  distributionArn: 'DistributionArn',
  destinationArn: 'DestinationArn',
} as const;

/**
 * The same comparison on raw properties, for a delete: nothing else in them matters to it, and
 * they may come from an older version whose names or fields this one would refuse.
 */
export function rawDifferences(
  raw: Record<string, unknown> | undefined,
  deployed: Deployment,
): string[] {
  return (Object.keys(PROPERTY) as (keyof Deployment)[]).filter(
    (k) => raw?.[PROPERTY[k]] !== deployed[k],
  );
}

/** Whose things these are: the names they go by and the stack whose tag they carry. */
type Owner = Pick<WebLogProps, 'name' | 'stackId'>;

const owned = (tags: Record<string, string>, props: Owner) => tags[OWNER_TAG] === props.stackId;

function whose(tags: Record<string, string>): string {
  return tags[OWNER_TAG] === undefined ? 'no owner tag' : `${OWNER_TAG} ${tags[OWNER_TAG]}`;
}

/** What of this stack's existed when a create began: a failed create removes only the rest. */
interface Before {
  source: boolean;
  destination: boolean;
  deliveries: Set<string>;
}

/**
 * Create or update the delivery. Returns the delivery's ID. On a failed create, removes what the
 * attempt made before failing (CloudFormation sends no delete for a resource whose create
 * failed), and keeps what was there before it: an earlier attempt's work, which may be serving.
 */
export async function ensure(
  ports: DeliveryPorts,
  props: WebLogProps,
  creating: boolean,
): Promise<string> {
  const tags = { [OWNER_TAG]: props.stackId };
  const config: DeliveryConfig = {
    recordFields: props.recordFields,
    fieldDelimiter: FIELD_DELIMITER,
    suffixPath: props.suffixPath,
  };
  let before: Before | undefined;
  try {
    // 1. Whatever holds these names must already be this stack's.
    const source = await ports.getSource(props.name);
    if (source && !owned(source.tags, props))
      throw new Error(
        `delivery source ${props.name} exists but is not this stack's (${whose(source.tags)}): refusing to take it over`,
      );
    let destination = await ports.getDestination(props.name);
    if (destination && !owned(destination.tags, props))
      throw new Error(
        `delivery destination ${props.name} exists but is not this stack's (${whose(destination.tags)}): refusing to take it over`,
      );

    // 2. So must every delivery from the source or into the destination.
    const existing = await ports.deliveries(props.name, destination?.arn);
    for (const d of existing)
      if (!owned(d.tags, props))
        throw new Error(
          `delivery ${d.id} (from ${d.deliverySourceName} to ${d.deliveryDestinationArn}) is not this stack's (${whose(d.tags)}): refusing to repoint the logging it uses`,
        );

    const sourceMoved =
      source !== undefined &&
      (source.resourceArns.length !== 1 || source.resourceArns[0] !== props.distributionArn);
    const destinationMoved =
      destination !== undefined &&
      (destination.destinationResourceArn !== props.destinationArn ||
        destination.outputFormat !== OUTPUT_FORMAT);

    // 3. A create moves nothing it finds: only an earlier attempt of this same create can have
    // left anything, with these same endpoints. A source, destination or delivery that points
    // elsewhere is an update's to change, so a failed create never has a replacement to account
    // for. It only reapplies the record settings to a delivery from this source to this
    // destination.
    if (creating) {
      const changes = [
        ...(sourceMoved ? [`delivery source ${props.name} logs another distribution`] : []),
        ...(destinationMoved
          ? [`delivery destination ${props.name} delivers elsewhere or in another format`]
          : []),
        ...existing
          .filter(
            (d) =>
              d.deliverySourceName !== props.name || d.deliveryDestinationArn !== destination?.arn,
          )
          .map(
            (d) =>
              `delivery ${d.id} goes from ${d.deliverySourceName} to ${d.deliveryDestinationArn}`,
          ),
      ];
      if (changes.length > 0)
        throw new Error(
          `a create found this stack's logging set up differently (${changes.join('; ')}): refusing to change it; remove it, then deploy again`,
        );
    }

    before = {
      source: source !== undefined,
      destination: destination !== undefined,
      deliveries: new Set(existing.map((d) => d.id)),
    };

    // 4. A source or destination in use cannot be repointed. If the distribution, the bucket
    // or the format changed, delete this stack's deliveries first, then re-make what moved.
    let current = existing;
    if (sourceMoved || destinationMoved) {
      for (const d of existing) await ports.deleteDelivery(d.id);
      current = [];
      if (sourceMoved) await ports.deleteSource(props.name);
      if (destinationMoved) {
        await ports.deleteDestination(props.name);
        destination = undefined;
      }
    }

    // 5. The source and the destination, created with the owner tag.
    if (!source || sourceMoved) await ports.putSource(props.name, props.distributionArn, tags);
    let into = destination?.arn;
    if (into === undefined) {
      const made = await ports.putDestination(
        props.name,
        props.destinationArn,
        OUTPUT_FORMAT,
        tags,
      );
      into = made.arn;
    }

    // 6. The delivery: this stack's delivery from the source to the destination is updated in
    // place; any other of its deliveries on the source (a destination since replaced) goes.
    const mine = current.find(
      (d) => d.deliverySourceName === props.name && d.deliveryDestinationArn === into,
    );
    for (const d of current) if (d !== mine) await ports.deleteDelivery(d.id);
    if (mine) {
      await ports.updateDelivery(mine.id, config);
      return mine.id;
    }
    return await ports.createDelivery(props.name, into, config, tags);
  } catch (err) {
    // An update's failure is CloudFormation's to roll back; before the first write there is
    // nothing of this attempt's to remove.
    if (!creating || before === undefined) throw err;
    const left = await undoCreate(ports, props, before);
    if (left.length === 0) throw err;
    throw new Error(`${message(err)}; left behind: ${left.join(', ')}`, { cause: err });
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Remove what a failed create made, from what is there now rather than what the attempt believes
 * it made (a call can succeed and lose its answer). Returns what of the attempt's is still there,
 * read afresh even when the cleanup failed.
 */
async function undoCreate(ports: DeliveryPorts, props: WebLogProps, before: Before) {
  const problems: string[] = [];
  try {
    const destination = await ports.getDestination(props.name);
    const all = await ports.deliveries(props.name, destination?.arn);
    const made = all.filter((d) => owned(d.tags, props) && !before.deliveries.has(d.id));
    for (const d of made) await ports.deleteDelivery(d.id);
    const kept = all.filter((d) => !made.includes(d));
    if (
      destination &&
      owned(destination.tags, props) &&
      !before.destination &&
      !kept.some((d) => d.deliveryDestinationArn === destination.arn)
    )
      await ports.deleteDestination(props.name);
    const source = await ports.getSource(props.name);
    if (
      source &&
      owned(source.tags, props) &&
      !before.source &&
      !kept.some((d) => d.deliverySourceName === props.name)
    )
      await ports.deleteSource(props.name);
  } catch (cleanup) {
    problems.push(`(the cleanup failed too: ${message(cleanup)})`);
  }
  try {
    problems.push(...(await leftover(ports, props, before)));
  } catch (read) {
    problems.push(`(what is left cannot be read: ${message(read)})`);
  }
  return problems;
}

/** What of this stack's is there, other than what existed before an attempt began. */
export async function leftover(
  ports: DeliveryPorts,
  props: Owner,
  before?: Before,
): Promise<string[]> {
  const source = await ports.getSource(props.name);
  const destination = await ports.getDestination(props.name);
  const all = await ports.deliveries(props.name, destination?.arn);
  return [
    ...all
      .filter((d) => owned(d.tags, props) && !before?.deliveries.has(d.id))
      .map((d) => `delivery ${d.id}`),
    ...(destination && owned(destination.tags, props) && !before?.destination
      ? [`delivery destination ${props.name}`]
      : []),
    ...(source && owned(source.tags, props) && !before?.source
      ? [`delivery source ${props.name}`]
      : []),
  ];
}

/**
 * Remove the delivery, then the destination and the source: each only if it carries this
 * stack's tag and no other delivery uses it. Anything already gone is accepted.
 */
export async function remove(ports: DeliveryPorts, props: Owner): Promise<void> {
  const source = await ports.getSource(props.name);
  const destination = await ports.getDestination(props.name);
  const all = await ports.deliveries(props.name, destination?.arn);
  const mine = all.filter((d) => owned(d.tags, props));
  for (const d of mine) await ports.deleteDelivery(d.id);
  const others = all.filter((d) => !owned(d.tags, props));
  if (
    destination &&
    owned(destination.tags, props) &&
    !others.some((d) => d.deliveryDestinationArn === destination.arn)
  )
    await ports.deleteDestination(props.name);
  if (
    source &&
    owned(source.tags, props) &&
    !others.some((d) => d.deliverySourceName === props.name)
  )
    await ports.deleteSource(props.name);
}
