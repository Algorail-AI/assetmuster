import { describe, expect, it } from 'vitest';
import {
  deploymentFrom,
  ensure,
  OWNER_TAG,
  parseProps,
  remove,
  type Delivery,
  type DeliveryConfig,
  type DeliveryPorts,
  type Deployment,
  type Destination,
  type Source,
  type WebLogProps,
} from '../src/web-logs/delivery.js';
import {
  cloudWatchPorts,
  deliveryRegion,
  handleEvent,
  type HandlerContext,
} from '../src/web-logs/delivery-handler.js';

const ACCOUNT = '111111111111';
const STACK = `arn:aws:cloudformation:eu-west-1:${ACCOUNT}:stack/muster-test-web/1a2b3c4d-0000-4000-8000-000000000001`;
const OTHER = `arn:aws:cloudformation:eu-west-1:${ACCOUNT}:stack/other-web/9f8e7d6c-0000-4000-8000-000000000002`;
const NAME = 'muster-test-web-1a2b3c4d';
const DIST = `arn:aws:cloudfront::${ACCOUNT}:distribution/E1EXAMPLE`;
const DIST2 = `arn:aws:cloudfront::${ACCOUNT}:distribution/E2EXAMPLE`;
const DEST = 'arn:aws:s3:::muster-test-web-logs/cloudfront-v2';
const DEST2 = 'arn:aws:s3:::muster-test-web-logs2/cloudfront-v2';

const props = (over: Partial<WebLogProps> = {}): WebLogProps => ({
  name: NAME,
  distributionArn: DIST,
  destinationArn: DEST,
  recordFields: ['date', 'time', 'cs-uri-stem', 'x-edge-request-id'],
  suffixPath: '{DistributionId}/{yyyy}/{MM}/{dd}/{HH}',
  stackId: STACK,
  ...over,
});

const mine = { [OWNER_TAG]: STACK };

class Conflict extends Error {
  override name = 'ConflictException';
}

/**
 * CloudWatch Logs' delivery resources, in memory, with the service's own refusals: a source or
 * destination in use cannot be deleted, a delivery needs both ends, one delivery per pair.
 */
class FakeLogs implements DeliveryPorts {
  sources = new Map<string, Source>();
  destinations = new Map<string, Destination>();
  list = new Map<string, Delivery & { config: DeliveryConfig }>();
  calls: string[] = [];
  private failing: (keyof DeliveryPorts)[] = [];
  /** Run after the next createDelivery has made its delivery, in place of its answer. */
  afterCreate?: () => void;
  private n = 0;

  /** Throw on the next call of each of these methods. */
  fail(...names: (keyof DeliveryPorts)[]) {
    this.failing.push(...names);
  }
  private step(name: keyof DeliveryPorts) {
    this.calls.push(name);
    const i = this.failing.indexOf(name);
    if (i >= 0) {
      this.failing.splice(i, 1);
      throw new Error(`injected failure in ${name}`);
    }
  }
  async getSource(name: string) {
    this.step('getSource');
    return this.sources.get(name);
  }
  async getDestination(name: string) {
    this.step('getDestination');
    return this.destinations.get(name);
  }
  async deliveries(sourceName: string, destinationArn: string | undefined) {
    this.step('deliveries');
    return [...this.list.values()].filter(
      (d) => d.deliverySourceName === sourceName || d.deliveryDestinationArn === destinationArn,
    );
  }
  async putSource(name: string, resourceArn: string, tags: Record<string, string>) {
    this.step('putSource');
    const s = this.sources.get(name);
    if (s && [...this.list.values()].some((d) => d.deliverySourceName === name))
      throw new Conflict('source in use');
    this.sources.set(name, {
      name,
      arn: `arn:aws:logs:us-east-1:${ACCOUNT}:delivery-source:${name}`,
      resourceArns: [resourceArn],
      tags: s?.tags ?? tags,
    });
  }
  async putDestination(
    name: string,
    destinationResourceArn: string,
    outputFormat: string,
    tags: Record<string, string>,
  ) {
    this.step('putDestination');
    const d: Destination = {
      name,
      arn: `arn:aws:logs:us-east-1:${ACCOUNT}:delivery-destination:${name}`,
      destinationResourceArn,
      outputFormat,
      tags: this.destinations.get(name)?.tags ?? tags,
    };
    this.destinations.set(name, d);
    return d;
  }
  async createDelivery(
    sourceName: string,
    destinationArn: string,
    config: DeliveryConfig,
    tags: Record<string, string>,
  ) {
    this.step('createDelivery');
    if (!this.sources.has(sourceName)) throw new Error('no such source');
    if (![...this.destinations.values()].some((d) => d.arn === destinationArn))
      throw new Error('no such destination');
    if (
      [...this.list.values()].some(
        (d) => d.deliverySourceName === sourceName && d.deliveryDestinationArn === destinationArn,
      )
    )
      throw new Conflict('delivery exists');
    const id = `d${++this.n}`;
    this.list.set(id, {
      id,
      deliverySourceName: sourceName,
      deliveryDestinationArn: destinationArn,
      tags,
      config,
    });
    const after = this.afterCreate;
    this.afterCreate = undefined;
    after?.();
    return id;
  }
  async updateDelivery(id: string, config: DeliveryConfig) {
    this.step('updateDelivery');
    const d = this.list.get(id);
    if (!d) throw new Error('no such delivery');
    d.config = config;
  }
  async deleteDelivery(id: string) {
    this.step('deleteDelivery');
    this.list.delete(id);
  }
  async deleteSource(name: string) {
    this.step('deleteSource');
    if ([...this.list.values()].some((d) => d.deliverySourceName === name))
      throw new Conflict('source in use');
    this.sources.delete(name);
  }
  async deleteDestination(name: string) {
    this.step('deleteDestination');
    const arn = this.destinations.get(name)?.arn;
    if ([...this.list.values()].some((d) => d.deliveryDestinationArn === arn))
      throw new Conflict('destination in use');
    this.destinations.delete(name);
  }

  /** Something another stack, or a person, made under the same names. */
  seedSource(tags: Record<string, string>, resourceArn = DIST) {
    this.sources.set(NAME, {
      name: NAME,
      arn: `arn:aws:logs:us-east-1:${ACCOUNT}:delivery-source:muster-test-web`,
      resourceArns: [resourceArn],
      tags,
    });
  }
  seedDelivery(source: string, destinationArn: string, tags: Record<string, string>) {
    const id = `x${++this.n}`;
    this.list.set(id, {
      id,
      deliverySourceName: source,
      deliveryDestinationArn: destinationArn,
      tags,
      config: { recordFields: [], fieldDelimiter: '\t', suffixPath: '' },
    });
    return id;
  }
}

const writes = (f: FakeLogs) => f.calls.filter((c) => !/^(get|deliveries)/.test(c));

describe('web access-log delivery', () => {
  it('creates the source, destination and delivery, each tagged with the stack', async () => {
    const f = new FakeLogs();
    const id = await ensure(f, props(), true);
    expect(f.sources.get(NAME)).toMatchObject({ resourceArns: [DIST], tags: mine });
    expect(f.destinations.get(NAME)).toMatchObject({
      destinationResourceArn: DEST,
      outputFormat: 'w3c',
      tags: mine,
    });
    expect(f.list.get(id)).toMatchObject({
      deliverySourceName: NAME,
      tags: mine,
      config: {
        recordFields: props().recordFields,
        fieldDelimiter: '\t',
        suffixPath: props().suffixPath,
      },
    });
  });

  it('finds its own work on a retry after a lost answer, and makes nothing twice', async () => {
    const f = new FakeLogs();
    const first = await ensure(f, props(), true);
    f.calls = [];
    const again = await ensure(f, props(), true);
    expect(again).toBe(first);
    expect(f.list.size).toBe(1);
    expect(writes(f)).toEqual(['updateDelivery']);
  });

  it('removes what a failed create made, then reports the failure', async () => {
    const f = new FakeLogs();
    f.fail('createDelivery');
    await expect(ensure(f, props(), true)).rejects.toThrow(/injected failure in createDelivery/);
    expect(f.sources.size).toBe(0);
    expect(f.destinations.size).toBe(0);
    expect(f.list.size).toBe(0);
    // A failed create half way, at the destination.
    f.fail('putDestination');
    await expect(ensure(f, props(), true)).rejects.toThrow(/putDestination/);
    expect(f.sources.size).toBe(0);
  });

  it('cleans up a delivery whose create succeeded but lost its answer', async () => {
    const f = new FakeLogs();
    f.afterCreate = () => {
      throw new Error('connection reset');
    };
    await expect(ensure(f, props(), true)).rejects.toThrow(/^connection reset$/);
    expect(f.sources.size + f.destinations.size + f.list.size).toBe(0);
  });

  it('names what a failed create had to leave behind', async () => {
    // Something else began writing into the new destination before the create failed.
    const f = new FakeLogs();
    f.afterCreate = () => {
      f.seedDelivery('someone-else', f.destinations.get(NAME)!.arn, {});
      throw new Error('throttled');
    };
    await expect(ensure(f, props(), true)).rejects.toThrow(
      /^throttled; left behind: delivery destination muster-test-web-1a2b3c4d$/,
    );
    expect(f.sources.size).toBe(0);

    const g = new FakeLogs();
    g.fail('createDelivery', 'deleteSource');
    await expect(ensure(g, props(), true)).rejects.toThrow(
      /^injected failure in createDelivery; left behind: \(the cleanup failed too: injected failure in deleteSource\), delivery source muster-test-web-1a2b3c4d$/,
    );
  });

  it('keeps what an earlier attempt made when a retried create fails', async () => {
    // The first create succeeded but CloudFormation never heard; its retry fails part way.
    const f = new FakeLogs();
    const id = await ensure(f, props(), true);
    f.fail('updateDelivery');
    await expect(ensure(f, props(), true)).rejects.toThrow(/^injected failure in updateDelivery$/);
    expect([...f.list.keys()]).toEqual([id]);
    expect(f.sources.size + f.destinations.size).toBe(2);
  });

  it('removes only the new part of a create that found some of its work done', async () => {
    const f = new FakeLogs();
    await f.putSource(NAME, DIST, mine);
    f.fail('createDelivery');
    await expect(ensure(f, props(), true)).rejects.toThrow(/^injected failure in createDelivery$/);
    expect(f.sources.has(NAME)).toBe(true);
    expect(f.destinations.size + f.list.size).toBe(0);
  });

  it.each([
    [
      'its source logging another distribution',
      (f: FakeLogs) => ensure(f, props({ distributionArn: DIST2 }), true),
      /\(delivery source muster-test-web-1a2b3c4d logs another distribution\)/,
    ],
    [
      'its destination delivering into another bucket',
      (f: FakeLogs) => ensure(f, props({ destinationArn: DEST2 }), true),
      /\(delivery destination muster-test-web-1a2b3c4d delivers elsewhere or in another format\)/,
    ],
    [
      'a delivery of its source into another destination',
      async (f: FakeLogs) => {
        await f.putSource(NAME, DIST, mine);
        f.seedDelivery(NAME, `arn:aws:logs:us-east-1:${ACCOUNT}:delivery-destination:old`, mine);
      },
      /\(delivery x\d+ goes from muster-test-web-1a2b3c4d to arn:aws:logs:us-east-1:\d+:delivery-destination:old\)/,
    ],
  ])(
    'a create that finds %s refuses to change it, so it never leaves a replacement',
    async (_, setUp, why) => {
      const f = new FakeLogs();
      await setUp(f);
      const was = JSON.stringify([...f.sources, ...f.destinations, ...f.list]);
      f.calls = [];
      const err = ensure(f, props(), true);
      await expect(err).rejects.toThrow(/^a create found this stack's logging set up differently /);
      await expect(err).rejects.toThrow(why);
      expect(writes(f)).toEqual([]);
      expect(JSON.stringify([...f.sources, ...f.destinations, ...f.list])).toBe(was);
    },
  );

  it('says what is left even when it cannot clean up or look', async () => {
    // The create succeeds and loses its answer; then every read of the destination fails.
    const f = new FakeLogs();
    f.afterCreate = () => {
      f.fail('getDestination', 'getDestination');
      throw new Error('connection reset');
    };
    await expect(ensure(f, props(), true)).rejects.toThrow(
      /^connection reset; left behind: \(the cleanup failed too: injected failure in getDestination\), \(what is left cannot be read: injected failure in getDestination\)$/,
    );
  });

  it('leaves a failed update for the rollback, which puts it back', async () => {
    const f = new FakeLogs();
    await ensure(f, props(), true);
    f.fail('createDelivery');
    await expect(ensure(f, props({ distributionArn: DIST2 }), false)).rejects.toThrow();
    // Nothing was removed as a failed create would be; the rollback's update restores it.
    expect(f.sources.get(NAME)?.resourceArns).toEqual([DIST2]);
    const id = await ensure(f, props(), false);
    expect(f.sources.get(NAME)?.resourceArns).toEqual([DIST]);
    expect([...f.list.keys()]).toEqual([id]);
  });

  it('follows a changed distribution and back again (an update, then its reversal)', async () => {
    const f = new FakeLogs();
    await ensure(f, props(), true);
    const moved = await ensure(f, props({ distributionArn: DIST2 }), false);
    expect(f.sources.get(NAME)).toMatchObject({ resourceArns: [DIST2], tags: mine });
    expect([...f.list.keys()]).toEqual([moved]);
    const back = await ensure(f, props(), false);
    expect(f.sources.get(NAME)).toMatchObject({ resourceArns: [DIST], tags: mine });
    expect([...f.list.keys()]).toEqual([back]);
  });

  it('follows a changed bucket by re-making the destination', async () => {
    const f = new FakeLogs();
    await ensure(f, props(), true);
    const id = await ensure(f, props({ destinationArn: DEST2 }), false);
    expect(f.destinations.get(NAME)).toMatchObject({
      destinationResourceArn: DEST2,
      tags: mine,
    });
    expect([...f.list.keys()]).toEqual([id]);
  });

  it('updates a changed field list in place', async () => {
    const f = new FakeLogs();
    const id = await ensure(f, props(), true);
    f.calls = [];
    const fields = ['date', 'time', 'sc-status'];
    expect(await ensure(f, props({ recordFields: fields }), false)).toBe(id);
    expect(f.list.get(id)?.config.recordFields).toEqual(fields);
    expect(writes(f)).toEqual(['updateDelivery']);
  });

  it.each([
    ['another stack', { [OWNER_TAG]: OTHER }],
    ['no owner', {}],
  ])('refuses a delivery source of %s, before changing anything', async (_, tags) => {
    const f = new FakeLogs();
    f.seedSource(tags);
    await expect(ensure(f, props(), true)).rejects.toThrow(/delivery source .* not this stack's/);
    expect(writes(f)).toEqual([]);
    expect(f.sources.get(NAME)?.tags).toEqual(tags);
  });

  it('refuses a delivery destination of another stack', async () => {
    const f = new FakeLogs();
    await f.putDestination(NAME, DEST, 'w3c', { [OWNER_TAG]: OTHER });
    f.calls = [];
    await expect(ensure(f, props(), true)).rejects.toThrow(
      /delivery destination .* not this stack's/,
    );
    expect(writes(f)).toEqual([]);
  });

  it.each([
    ['untagged', {}],
    ['foreign', { [OWNER_TAG]: OTHER }],
  ])('refuses to repoint an %s delivery on its source', async (_, tags) => {
    const f = new FakeLogs();
    f.seedSource(mine);
    f.seedDelivery(NAME, 'arn:aws:logs:us-east-1:1:delivery-destination:x', tags);
    await expect(ensure(f, props({ distributionArn: DIST2 }), false)).rejects.toThrow(
      /not this stack's.*refusing to repoint/,
    );
    expect(writes(f)).toEqual([]);
  });

  it('refuses when another delivery writes into its destination', async () => {
    const f = new FakeLogs();
    await ensure(f, props(), true);
    const into = f.destinations.get(NAME)!.arn;
    f.seedDelivery('someone-else', into, {});
    f.calls = [];
    await expect(ensure(f, props(), false)).rejects.toThrow(/not this stack's/);
    expect(writes(f)).toEqual([]);
  });

  it('deletes everything it owns, and a second delete finds nothing to do', async () => {
    const f = new FakeLogs();
    await ensure(f, props(), true);
    await remove(f, props());
    expect(f.sources.size + f.destinations.size + f.list.size).toBe(0);
    f.calls = [];
    await remove(f, props());
    expect(writes(f)).toEqual([]);
  });

  it('on delete, keeps what it does not own and what another delivery still uses', async () => {
    const f = new FakeLogs();
    await ensure(f, props(), true);
    const into = f.destinations.get(NAME)!.arn;
    const foreign = f.seedDelivery('someone-else', into, {});
    await remove(f, props());
    expect(f.sources.size).toBe(0);
    expect(f.destinations.has(NAME)).toBe(true);
    expect([...f.list.keys()]).toEqual([foreign]);

    const g = new FakeLogs();
    g.seedSource({ [OWNER_TAG]: OTHER });
    await remove(g, props());
    expect(g.sources.size).toBe(1);
  });
});

/** CloudFormation in the middle of deleting the stack: a delete may be carried out. */
const deleting: HandlerContext = { stackStatus: async () => 'DELETE_IN_PROGRESS' };

const deployed: Deployment = {
  name: NAME,
  stackId: STACK,
  distributionArn: DIST,
  destinationArn: DEST,
};

describe('the custom resource handler', () => {
  const raw = {
    ServiceToken: 'arn:aws:lambda:eu-west-1:111111111111:function:x',
    Name: NAME,
    DistributionArn: DIST,
    DestinationArn: DEST,
    RecordFields: ['date', 'cs(User-Agent)'],
    SuffixPath: '{DistributionId}/{yyyy}/{MM}/{dd}/{HH}',
    StackId: STACK,
  };

  it('keeps the name as the physical ID, and deletes by it', async () => {
    const f = new FakeLogs();
    const made = await handleEvent(
      { RequestType: 'Create', ResourceProperties: raw },
      f,
      deployed,
      deleting,
    );
    expect(made.PhysicalResourceId).toBe(NAME);
    expect(made.Data?.DeliveryId).toMatch(/^d\d+$/);
    const updated = await handleEvent(
      { RequestType: 'Update', PhysicalResourceId: NAME, ResourceProperties: raw },
      f,
      deployed,
      deleting,
    );
    expect(updated.PhysicalResourceId).toBe(NAME);
    const gone = await handleEvent(
      { RequestType: 'Delete', PhysicalResourceId: NAME, ResourceProperties: raw },
      f,
      deployed,
      deleting,
    );
    expect(gone.PhysicalResourceId).toBe(NAME);
    expect(f.list.size + f.sources.size + f.destinations.size).toBe(0);
  });

  it.each([
    ['a missing name', { Name: undefined }],
    ['a name for another kind of resource', { Name: 'muster-test-api-1a2b3c4d' }],
    ['a name without the stack instance', { Name: 'muster-test-web' }],
    ['a distribution that is not one', { DistributionArn: 'arn:aws:s3:::bucket' }],
    ['a destination outside a prefix', { DestinationArn: 'arn:aws:s3:::muster-test-web-logs' }],
    ['no fields', { RecordFields: [] }],
    ['a field that is not a name', { RecordFields: ['date;rm'] }],
    ['the query string', { RecordFields: ['date', 'cs-uri-query'] }],
    ['the referrer', { RecordFields: ['cs(Referer)'] }],
    ['cookies', { RecordFields: ['date', 'cs(Cookie)'] }],
    ['a field CloudFront may add later', { RecordFields: ['date', 'cs-new-field'] }],
    ['a field twice', { RecordFields: ['date', 'time', 'date'] }],
    ['a stack ID that is not one', { StackId: 'muster' }],
  ])('refuses %s', (_, over) => {
    expect(() => parseProps({ ...raw, ...over })).toThrow(/web log delivery/);
  });

  it.each([
    ['Create', 'the query string', { RecordFields: ['date', 'cs-uri-query'] }],
    ['Update', 'the query string', { RecordFields: ['date', 'cs-uri-query'] }],
    ['Update', 'another stack', { StackId: OTHER }],
    ['Update', 'another name', { Name: 'muster-test-web-9f8e7d6c' }],
    ['Update', 'a mistyped distribution', { DistributionArn: DIST2 }],
    ['Update', 'a mistyped bucket', { DestinationArn: DEST2 }],
  ] as const)('refuses a %s with %s before calling CloudWatch Logs', async (type, _, over) => {
    const f = new FakeLogs();
    const id = await ensure(f, props(), true);
    f.calls = [];
    await expect(
      handleEvent(
        { RequestType: type, PhysicalResourceId: NAME, ResourceProperties: { ...raw, ...over } },
        f,
        deployed,
        deleting,
      ),
    ).rejects.toThrow(/web log delivery/);
    expect(f.calls).toEqual([]);
    expect([...f.list.keys()]).toEqual([id]);
  });

  it('leaves alone a delete for something it was not deployed for', async () => {
    const f = new FakeLogs();
    await ensure(f, props(), true);
    f.calls = [];
    const notes: unknown[] = [];
    for (const over of [
      { Name: 'muster-test-web-9f8e7d6c' },
      { StackId: OTHER },
      // A name an earlier version used, which this one would not accept.
      { Name: 'muster-test-web' },
      { DistributionArn: DIST2, DestinationArn: 'not an ARN' },
    ]) {
      const r = await handleEvent(
        {
          RequestType: 'Delete',
          PhysicalResourceId: 'old',
          ResourceProperties: { ...raw, ...over },
        },
        f,
        deployed,
        { ...deleting, note: (m, fields) => notes.push([m, fields]) },
      );
      expect(r.PhysicalResourceId).toBe('old');
    }
    expect(f.calls).toEqual([]);
    expect(f.list.size).toBe(1);
    expect(notes).toEqual([
      ['delete left alone: not this deployment', { differs: ['name'] }],
      ['delete left alone: not this deployment', { differs: ['stackId'] }],
      ['delete left alone: not this deployment', { differs: ['name'] }],
      [
        'delete left alone: not this deployment',
        { differs: ['distributionArn', 'destinationArn'] },
      ],
    ]);
    // No properties at all: nothing to go by, so nothing is deleted.
    const r = await handleEvent(
      { RequestType: 'Delete', PhysicalResourceId: 'x' },
      f,
      deployed,
      deleting,
    );
    expect(r.PhysicalResourceId).toBe('x');
    expect(f.list.size).toBe(1);
  });

  it('deletes its own delivery whatever the fields, which an older version may have set', async () => {
    const f = new FakeLogs();
    await ensure(f, props(), true);
    await handleEvent(
      {
        RequestType: 'Delete',
        PhysicalResourceId: NAME,
        ResourceProperties: { ...raw, RecordFields: ['date', 'cs-uri-query'] },
      },
      f,
      deployed,
      deleting,
    );
    expect(f.sources.size + f.destinations.size + f.list.size).toBe(0);
  });

  it.each([
    'DELETE_IN_PROGRESS',
    'ROLLBACK_IN_PROGRESS',
    'UPDATE_ROLLBACK_IN_PROGRESS',
    'IMPORT_ROLLBACK_IN_PROGRESS',
    'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS',
    'UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS',
  ])('carries out its own delete while the stack is %s', async (status) => {
    const f = new FakeLogs();
    await ensure(f, props(), true);
    await handleEvent(
      { RequestType: 'Delete', PhysicalResourceId: NAME, ResourceProperties: raw },
      f,
      deployed,
      { stackStatus: async () => status },
    );
    expect(f.sources.size + f.destinations.size + f.list.size).toBe(0);
  });

  it.each([
    'CREATE_COMPLETE',
    'UPDATE_COMPLETE',
    'UPDATE_ROLLBACK_COMPLETE',
    'UPDATE_IN_PROGRESS',
    'CREATE_IN_PROGRESS',
    'DELETE_COMPLETE',
  ])('refuses its own delete while the stack is %s: not from CloudFormation', async (status) => {
    const f = new FakeLogs();
    const id = await ensure(f, props(), true);
    f.calls = [];
    await expect(
      handleEvent(
        { RequestType: 'Delete', PhysicalResourceId: NAME, ResourceProperties: raw },
        f,
        deployed,
        { stackStatus: async () => status },
      ),
    ).rejects.toThrow(`refusing a delete while the stack is ${status}`);
    expect(f.calls).toEqual([]);
    expect([...f.list.keys()]).toEqual([id]);
  });

  it('reads its deployment from its environment, and needs all of it', () => {
    const env = {
      MUSTER_WEB_LOG_NAME: NAME,
      MUSTER_WEB_LOG_STACK_ID: STACK,
      MUSTER_WEB_LOG_DISTRIBUTION_ARN: DIST,
      MUSTER_WEB_LOG_DESTINATION_ARN: DEST,
    };
    expect(deploymentFrom(env)).toEqual(deployed);
    for (const key of Object.keys(env)) {
      expect(() => deploymentFrom({ ...env, [key]: undefined })).toThrow(key);
      expect(() => deploymentFrom({ ...env, [key]: 'x' })).toThrow(key);
    }
  });

  it('needs the delivery region named, and well formed', () => {
    expect(deliveryRegion({ MUSTER_DELIVERY_REGION: 'us-east-1' })).toBe('us-east-1');
    for (const bad of [undefined, '', 'us-east', 'US-EAST-1', 'us-east-1 '])
      expect(() => deliveryRegion({ MUSTER_DELIVERY_REGION: bad })).toThrow(
        /MUSTER_DELIVERY_REGION/,
      );
  });
});

/**
 * CloudWatch Logs as it answers: the get and describe calls carry no tags, and only
 * ListTagsForResource returns them (seen on the dev account). Commands are told apart by name.
 */
class AwsLikeLogs {
  sources = new Map<string, { name: string; arn: string; resourceArns: string[] }>();
  destinations = new Map<
    string,
    {
      name: string;
      arn: string;
      outputFormat: string;
      deliveryDestinationConfiguration: { destinationResourceArn: string };
    }
  >();
  deliveries = new Map<
    string,
    { id: string; arn: string; deliverySourceName: string; deliveryDestinationArn: string }
  >();
  tags = new Map<string, Record<string, string>>();
  private n = 0;

  async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
    const i = command.input as unknown as {
      name: string;
      id: string;
      resourceArn: string;
      outputFormat: string;
      deliveryDestinationConfiguration: { destinationResourceArn: string };
      deliverySourceName: string;
      deliveryDestinationArn: string;
      tags?: Record<string, string>;
    };
    const missing = () =>
      Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
    switch (command.constructor.name) {
      case 'GetDeliverySourceCommand': {
        const s = this.sources.get(i.name);
        if (!s) throw missing();
        return { deliverySource: { ...s } };
      }
      case 'GetDeliveryDestinationCommand': {
        const d = this.destinations.get(i.name);
        if (!d) throw missing();
        return { deliveryDestination: { ...d } };
      }
      case 'DescribeDeliveriesCommand':
        return { deliveries: [...this.deliveries.values()].map((d) => ({ ...d })) };
      case 'ListTagsForResourceCommand':
        return { tags: this.tags.get(i.resourceArn) ?? {} };
      case 'PutDeliverySourceCommand': {
        const arn = `arn:aws:logs:us-east-1:${ACCOUNT}:delivery-source:${i.name}`;
        this.sources.set(i.name, { name: i.name, arn, resourceArns: [i.resourceArn] });
        if (i.tags && !this.tags.has(arn)) this.tags.set(arn, i.tags);
        return {};
      }
      case 'PutDeliveryDestinationCommand': {
        const arn = `arn:aws:logs:us-east-1:${ACCOUNT}:delivery-destination:${i.name}`;
        const d = {
          name: i.name,
          arn,
          outputFormat: i.outputFormat,
          deliveryDestinationConfiguration: i.deliveryDestinationConfiguration,
        };
        this.destinations.set(i.name, d);
        if (i.tags && !this.tags.has(arn)) this.tags.set(arn, i.tags);
        return { deliveryDestination: { ...d } };
      }
      case 'CreateDeliveryCommand': {
        const id = `live${++this.n}`;
        const arn = `arn:aws:logs:us-east-1:${ACCOUNT}:delivery:${id}`;
        this.deliveries.set(id, {
          id,
          arn,
          deliverySourceName: i.deliverySourceName,
          deliveryDestinationArn: i.deliveryDestinationArn,
        });
        if (i.tags) this.tags.set(arn, i.tags);
        return { delivery: { ...this.deliveries.get(id) } };
      }
      case 'UpdateDeliveryConfigurationCommand':
        if (!this.deliveries.has(i.id)) throw missing();
        return {};
      case 'DeleteDeliveryCommand':
        if (!this.deliveries.delete(i.id)) throw missing();
        return {};
      case 'DeleteDeliverySourceCommand':
        if (!this.sources.delete(i.name)) throw missing();
        return {};
      case 'DeleteDeliveryDestinationCommand':
        if (!this.destinations.delete(i.name)) throw missing();
        return {};
      default:
        throw new Error(`unexpected ${command.constructor.name}`);
    }
  }
}

describe('the CloudWatch Logs calls', () => {
  const raw = {
    Name: NAME,
    DistributionArn: DIST,
    DestinationArn: DEST,
    RecordFields: ['date', 'cs(User-Agent)'],
    SuffixPath: '{DistributionId}/{yyyy}/{MM}/{dd}/{HH}',
    StackId: STACK,
  };

  it('read ownership from the tags, which the get and describe answers leave out', async () => {
    const aws = new AwsLikeLogs();
    const ports = cloudWatchPorts(aws as never);
    const made = await handleEvent(
      { RequestType: 'Create', ResourceProperties: raw },
      ports,
      deployed,
      deleting,
    );
    // The next deploy's update, and a create retried after a lost answer, find their own work.
    const updated = await handleEvent(
      { RequestType: 'Update', PhysicalResourceId: NAME, ResourceProperties: raw },
      ports,
      deployed,
      deleting,
    );
    expect(updated.Data?.DeliveryId).toBe(made.Data?.DeliveryId);
    const retried = await handleEvent(
      { RequestType: 'Create', ResourceProperties: raw },
      ports,
      deployed,
      deleting,
    );
    expect(retried.Data?.DeliveryId).toBe(made.Data?.DeliveryId);
    expect(aws.deliveries.size).toBe(1);
    // A source someone else tagged under this name is still refused, read through the tags.
    const sourceArn = aws.sources.get(NAME)!.arn;
    aws.tags.set(sourceArn, { [OWNER_TAG]: OTHER });
    await expect(
      handleEvent({ RequestType: 'Update', ResourceProperties: raw }, ports, deployed, deleting),
    ).rejects.toThrow(/delivery source .* not this stack's/);
    aws.tags.set(sourceArn, { [OWNER_TAG]: STACK });
    await handleEvent(
      { RequestType: 'Delete', PhysicalResourceId: NAME, ResourceProperties: raw },
      ports,
      deployed,
      deleting,
    );
    expect(aws.sources.size + aws.destinations.size + aws.deliveries.size).toBe(0);
  });
});
