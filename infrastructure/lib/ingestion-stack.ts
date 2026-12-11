import {
  CfnOutput,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  type StackProps,
  Tags,
  Validations,
} from 'aws-cdk-lib';
import { AccessLogFormat } from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import {
  HttpIamAuthorizer,
  HttpLambdaAuthorizer,
  HttpLambdaResponseType,
  HttpJwtAuthorizer,
} from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { clearanceVariable } from '@muster/shared';
import type { DeploymentConfig } from './config.js';
import { auditRetention, musterFunction } from './function.js';
import { People } from './people.js';
import type { StorageStack } from './storage-stack.js';
import { liveTables } from './tables.js';
import { evidenceGrant, evidenceSettings } from './evidence-access.js';

export interface IngestionStackProps extends StackProps {
  config: DeploymentConfig;
  storage: StorageStack;
}

/** The OAuth scope a collector's token must carry to submit observations. */
export const INGEST_RESOURCE_SERVER = 'muster-ingest';
export const INGEST_SCOPE_NAME = 'observations:write';
export const INGEST_SCOPE = `${INGEST_RESOURCE_SERVER}/${INGEST_SCOPE_NAME}`;

/** The administration routes, as served by the admin function (ADR-0010, ADR-0016). */
export const ADMIN_ROUTES = [
  ['/v1/sources', ['GET']],
  ['/v1/sources/{sourceId}', ['GET', 'PUT']],
  ['/v1/collectors', ['GET', 'POST']],
  ['/v1/collectors/{collectorId}', ['PUT', 'DELETE']],
  ['/v1/schema', ['GET', 'PUT']],
] as const;

/** A current record's attributes; must match CURRENT_ATTRIBUTES in backend/src/read/handler.ts. */
export const CURRENT_RECORD_ATTRIBUTES = [
  'pk',
  'sk',
  'assetId',
  'assetType',
  'curationState',
  'lastObservedAt',
  'updatedAt',
  'attributes',
  'artifacts',
  'sources',
  'blocked',
  'sizes',
  'schemaRevision',
  'schemaVersion',
  'registryVersion',
  'mergeEngineVersion',
];

/** A review item's attributes; must match REVIEW_ATTRIBUTES in backend/src/read/handler.ts. */
export const REVIEW_ITEM_ATTRIBUTES = [
  'pk',
  'sk',
  'kind',
  'reviewId',
  'status',
  'createdAt',
  'updatedAt',
  'occurrence',
  'parked',
];

/**
 * A report's attributes at its observation key, without the archive housekeeping; must match
 * REPORT_ATTRIBUTES in backend/src/read/handler.ts.
 */
export const REPORT_ITEM_ATTRIBUTES = ['pk', 'sk', 'instance', 'receivedAt', 'observation'];

/** A change-log item's attributes; must match CHANGE_ATTRIBUTES in backend/src/read/handler.ts. */
export const CHANGE_ITEM_ATTRIBUTES = [
  'pk',
  'sk',
  'assetId',
  'mergeGen',
  'part',
  'parts',
  'kind',
  'at',
  'runId',
  'assetType',
  'created',
  'blocked',
  'curationState',
  'sources',
  'artifacts',
  'rules',
  'fields',
  'truncated',
  'changedFields',
  'changedFieldsOmitted',
];

/**
 * Inventory read routes (ADR-0015) and the read-only review queue, served by the read function
 * with the same authorizers.
 */
export const READ_ROUTES = [
  ['/v1/assets', ['GET']],
  ['/v1/assets/{assetId}', ['GET']],
  ['/v1/assets/{assetId}/changes', ['GET']],
  ['/v1/review', ['GET']],
  ['/v1/review/{itemId}', ['GET']],
] as const;

/**
 * The CSV export, served by its own function with the read function's code. An export reads a
 * whole asset type and runs for seconds, so it gets its own reserved capacity: however many
 * exports run, the inventory pages keep all of the read function's.
 */
export const EXPORT_ROUTES = [['/v1/assets.csv', ['GET']]] as const;
/** Exports running at once, across every caller. */
export const EXPORT_CONCURRENCY = 2;
/** How often exports may start: a guard on the read cost of a caller looping on the route. */
export const EXPORT_THROTTLE = { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 3 };

/**
 * One JSON line per API request. The route is its template (`GET /v1/assets/{assetId}`), so no
 * asset id or query string is logged, and `integrationStatus` is Lambda's own answer: 429 when
 * Lambda refused to run the function, `-` when the gateway answered without calling it. No error
 * text. The environment is a fixed label for the gateway-refusals metric.
 *
 * Who made the request (#94): `personId` is the Cognito `sub` from a people token the gateway
 * verified, and no other claim (a username can be an email address). `iamCaller` is the IAM
 * principal id (`AROA…:<session>` or `AIDA…`), as CloudTrail records it. Not the ARN: an IAM
 * user's path may hold a quote, and AWS does not promise to escape values substituted into this
 * JSON.
 */
const accessLogFields = (environment: string) => ({
  requestId: '$context.requestId',
  ip: '$context.identity.sourceIp',
  personId: '$context.authorizer.claims.sub',
  iamCaller: '$context.identity.caller',
  requestTime: '$context.requestTime',
  httpMethod: '$context.httpMethod',
  routeKey: '$context.routeKey',
  status: '$context.status',
  integrationStatus: '$context.integrationStatus',
  protocol: '$context.protocol',
  responseLength: '$context.responseLength',
  environment,
});

/** Where the gateway-refusals count is published, beside Muster/Archive and Muster/Processing. */
export const READ_METRIC_NAMESPACE = 'Muster/Read';

/** The read function's routes as the access log names them, with their /iam twins. */
export const READ_ROUTE_KEYS = READ_ROUTES.flatMap(([path, methods]) =>
  methods.flatMap((m) => [`${m} ${path}`, `${m} /iam${path}`]),
);

/**
 * The API (ADR-0004, ADR-0007, ADR-0010, ADR-0016): a Cognito user pool that issues machine
 * credentials to collectors, a separate user pool for people, and an HTTP API. Observation
 * routes use the collector token authorizer. Administration routes take a people-pool access
 * token on /v1 and, when enabled, IAM on /iam/v1; the admin function then checks roles.
 */
export class IngestionStack extends Stack {
  readonly userPool: cognito.UserPool;
  readonly api: apigwv2.HttpApi;
  readonly ingestFunction: NodejsFunction;
  readonly adminFunction: NodejsFunction;
  readonly authorizerFunction: NodejsFunction;
  readonly readFunction: NodejsFunction;
  readonly exportFunction: NodejsFunction;
  readonly people: People;
  /** Where collectors get tokens (the collector pool's token endpoint). */
  readonly collectorTokenUrl: string;

  constructor(scope: Construct, id: string, props: IngestionStackProps) {
    super(scope, id, props);
    const { config, storage } = props;
    const removalPolicy =
      config.removalPolicy === 'retain' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const name = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;
    Tags.of(this).add('muster:environment', config.environment);
    Tags.of(this).add('muster:component', 'ingestion');

    // ----- Collector identity ----------------------------------------------------------
    this.userPool = new cognito.UserPool(this, 'CollectorPool', {
      userPoolName: name('collectors'),
      // No self-service accounts of any kind: collectors are app clients created by an administrator.
      selfSignUpEnabled: false,
      signInAliases: { username: true },
      passwordPolicy: {
        minLength: 16,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { sms: false, otp: true },
      featurePlan: cognito.FeaturePlan.PLUS,
      standardThreatProtectionMode: cognito.StandardThreatProtectionMode.FULL_FUNCTION,
      deletionProtection: config.removalPolicy === 'retain',
      removalPolicy,
    });
    const resourceServer = this.userPool.addResourceServer('IngestResourceServer', {
      identifier: INGEST_RESOURCE_SERVER,
      scopes: [
        new cognito.ResourceServerScope({
          scopeName: INGEST_SCOPE_NAME,
          scopeDescription: 'Submit observations',
        }),
      ],
    });
    // The token endpoint needs a hosted domain. The prefix is unique per region across all
    // AWS accounts, so a deployment can override the default in its configuration.
    const domain = this.userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: config.collectorAuthDomainPrefix ?? name('auth') },
    });

    // ----- People -----------------------------------------------------------------------
    this.people = new People(this, 'People', { config, removalPolicy, name });

    // ----- Functions -------------------------------------------------------------------
    // Tables by name, never by import: an evidence restore or rebuild switches generations.
    const tables = liveTables(this, config);
    const commonEnv = {
      MUSTER_ENVIRONMENT: config.environment,
      MUSTER_OBSERVATIONS_TABLE: tables.observations.tableName,
      MUSTER_CONTROL_TABLE: tables.control.tableName,
      ...evidenceSettings(storage.evidenceBucket.bucketName),
      MUSTER_USER_POOL_ID: this.userPool.userPoolId,
      MUSTER_INGEST_SCOPE: INGEST_SCOPE,
      MUSTER_OBSERVATION_HOT_DAYS: String(config.retention.observationHotDays),
      NODE_OPTIONS: '--enable-source-maps',
      // FIPS-validated SDK endpoints where the partition requires them (GovCloud).
      ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
    };
    // The administration, read and export functions write the audit records (their `audit`
    // lines), so their log groups keep them for the audit retention.
    const fn = (
      id: string,
      entry: string,
      extra: Partial<lambda.FunctionProps> = {},
      audit = false,
    ) => musterFunction(this, id, entry, config, commonEnv, extra, undefined, { audit });

    // The pause switches (ADR-0018 section 5): the function answers 503 before doing anything.
    this.ingestFunction = fn('Ingest', 'ingest/handler.ts', {
      reservedConcurrentExecutions: config.ingestConcurrency,
      ...(config.maintenance.ingestion
        ? { environment: { ...commonEnv, MUSTER_MAINTENANCE_INGESTION: 'true' } }
        : {}),
    });
    // Each role's ceiling (ADR-0012): only the functions that serve inventory values or the schema
    // get it, and they refuse to start without it.
    const clearance = clearanceVariable(config.clearance);
    // Reserved capacity: administrators can always revoke, whatever collectors are doing.
    this.adminFunction = fn(
      'Admin',
      'admin/handler.ts',
      {
        reservedConcurrentExecutions: 5,
        environment: {
          ...commonEnv,
          MUSTER_CLEARANCE: clearance,
          MUSTER_PEOPLE_ISSUER: this.people.issuer,
          MUSTER_PEOPLE_CLIENT_IDS: Fn.join(
            ',',
            this.people.clients.map((c) => c.userPoolClientId),
          ),
          ...(config.maintenance.configuration ? { MUSTER_MAINTENANCE_CONFIGURATION: 'true' } : {}),
        },
      },
      true,
    );
    // Inventory reads (ADR-0015) and the review queue: read-only access to asset records, the
    // schema, review items and reports, each limited to its own keys and attributes.
    const liveInventory = tables.inventory.tableName;
    const liveInventoryArn = tables.inventory.tableArn;
    const readEnvironment = {
      ...commonEnv,
      MUSTER_CLEARANCE: clearance,
      MUSTER_INVENTORY_TABLE: liveInventory,
      MUSTER_PEOPLE_ISSUER: this.people.issuer,
      MUSTER_PEOPLE_CLIENT_IDS: Fn.join(
        ',',
        this.people.clients.map((c) => c.userPoolClientId),
      ),
    };
    this.readFunction = fn(
      'Read',
      'read/handler.ts',
      { reservedConcurrentExecutions: 5, environment: readEnvironment },
      true,
    );
    // The CSV export: the same code, its own capacity, and only the inventory grants below.
    // 2 GB: a window of 100 records, each up to about 10 MB once read (export.ts).
    this.exportFunction = fn(
      'Export',
      'read/handler.ts',
      {
        reservedConcurrentExecutions: EXPORT_CONCURRENCY,
        memorySize: 2048,
        environment: readEnvironment,
      },
      true,
    );
    // Only the type listings' asset ids, and only a current record's own attributes: the roles
    // cannot fetch source views or ledger entries, which hold unmasked values. Select must be
    // SPECIFIC_ATTRIBUTES, so a request without a projection (which would return everything) is
    // refused. Both the read and the export function get these three.
    for (const reader of [this.readFunction, this.exportFunction]) {
      reader.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'ListTypes',
          actions: ['dynamodb:Query'],
          resources: [liveInventoryArn],
          conditions: {
            'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['TYPE#*'] },
            Null: { 'dynamodb:LeadingKeys': 'false' },
            'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'sk', 'assetId'] },
            StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
          },
        }),
      );
      reader.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'ReadCurrentRecords',
          actions: ['dynamodb:BatchGetItem'],
          resources: [liveInventoryArn],
          conditions: {
            'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['ASSET#*'] },
            Null: { 'dynamodb:LeadingKeys': 'false' },
            'ForAllValues:StringEquals': { 'dynamodb:Attributes': CURRENT_RECORD_ATTRIBUTES },
            StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
          },
        }),
      );
      reader.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'ReadSchema',
          actions: ['dynamodb:GetItem'],
          resources: [tables.control.tableArn],
          conditions: {
            'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SCHEMA'] },
            Null: { 'dynamodb:LeadingKeys': 'false' },
          },
        }),
      );
    }
    // The review queue: one review item by key, never sources, collectors or other control
    // items. Strict StringEquals on dynamodb:Select, never IfExists: an unprojected read must fail.
    this.readFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadReviews',
        actions: ['dynamodb:GetItem'],
        resources: [tables.control.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['REVIEW#*'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': REVIEW_ITEM_ATTRIBUTES },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      }),
    );
    // The queue itself: the byStatus index's `open` partition (on an index, the leading key is the
    // index's partition key), never `enabled` or `disabled`, which list sources and collectors.
    // Same attribute list and strict Select as above.
    this.readFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ListOpenReviews',
        actions: ['dynamodb:Query'],
        resources: [`${tables.control.tableArn}/index/byStatus`],
        conditions: {
          'ForAllValues:StringEquals': {
            'dynamodb:LeadingKeys': ['open'],
            'dynamodb:Attributes': REVIEW_ITEM_ATTRIBUTES,
          },
          Null: { 'dynamodb:LeadingKeys': 'false' },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      }),
    );
    // Reports, one item at a time at their observation keys (SRC#), for the review item page:
    // never decisions, to-dos, assignments or batch receipts, and no query, so no listing of a
    // source's reports. IAM cannot tell a held-back report from any other, so this reaches any
    // report still in the table, unmasked, by key; the code asks only for a review item's own
    // report and masks it (accepted 2026-10-25; ADR-0015). Like the review statement above,
    // the strict StringEquals on dynamodb:Select is load-bearing: with IfExists an unprojected
    // GetItem would pass and return the whole item. Never loosen it.
    this.readFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadReports',
        actions: ['dynamodb:GetItem'],
        resources: [tables.observations.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': REPORT_ITEM_ATTRIBUTES },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      }),
    );
    // Search (data-model 6.5): the field index's keys, which name an asset and one field's value
    // folded to lower case. The code refuses a search on a masked field before it queries, and
    // re-reads each asset's current record, masked, before showing anything. The export role
    // does not get this.
    this.readFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'SearchFieldIndex',
        actions: ['dynamodb:Query'],
        resources: [liveInventoryArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['IDX#*'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'sk', 'assetId'] },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      }),
    );
    // An asset's change history (ADR-0017 section 8): its own `CHANGE#<assetId>` partition, so
    // listing history lists nothing else of the asset (not its source views or ledger). Values
    // are masked by the read code, as for current records. The export role does not get this.
    this.readFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadChangeLog',
        actions: ['dynamodb:Query'],
        resources: [liveInventoryArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['CHANGE#*'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': CHANGE_ITEM_ATTRIBUTES },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      }),
    );
    // The authorizer only verifies tokens; it gets no data-store access at all.
    this.authorizerFunction = fn('Authorizer', 'auth/authorizer.ts', {
      memorySize: 256,
      timeout: Duration.seconds(10),
      environment: {
        MUSTER_USER_POOL_ID: this.userPool.userPoolId,
        MUSTER_INGEST_SCOPE: INGEST_SCOPE,
        NODE_OPTIONS: '--enable-source-maps',
        ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
      },
    });

    // Least privilege (ADR-0017 section 11; INV-D1: the ingest role can create observations, never
    // change or delete them). Observations and their to-dos only inside the one transaction that
    // writes both, and without reading anything back on a failed condition.
    this.ingestFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ObservationAndTodoInTransaction',
        actions: ['dynamodb:PutItem'],
        resources: [tables.observations.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*', 'TODO#*'] },
          // Fail closed if a request ever reaches IAM without a leading key.
          Null: { 'dynamodb:LeadingKeys': 'false' },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
          StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
        },
      }),
    );
    this.ingestFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'BatchReceipts',
        actions: ['dynamodb:PutItem'],
        resources: [tables.observations.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['BATCH#*'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
        },
      }),
    );
    // Read back a committed observation to repair a missing archive.
    this.ingestFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadObservations',
        actions: ['dynamodb:GetItem'],
        resources: [tables.observations.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
        },
      }),
    );
    // Reads of registrations and the schema only; writes only to source health (its own
    // partition), so the function that parses untrusted bodies cannot alter its own authorization.
    this.ingestFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem'],
        resources: [tables.control.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': [
              'SOURCE#*',
              'COLLECTOR#*',
              'CLIENT#*',
              'SCHEMA',
              'SOURCEREGISTRY',
            ],
          },
        },
      }),
    );
    this.ingestFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:UpdateItem'],
        resources: [tables.control.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['HEALTH#*'] } },
      }),
    );
    // Prefix-scoped object writes. The bucket ARN is imported by its fixed export name so the
    // resulting policy resource strings (and the cdk-nag finding ids below) are stable.
    const evidenceArn = Fn.importValue(storage.evidenceBucketArnExportName);
    this.ingestFunction.addToRolePolicy(
      evidenceGrant({
        actions: ['s3:PutObject'],
        resources: [`${evidenceArn}/raw/*`, `${evidenceArn}/observations/*`],
        // Write-once is an IAM guarantee, not just application behavior: a write without
        // If-None-Match (one that could overwrite evidence) is refused (ADR-0011).
        conditions: { StringEquals: { 's3:if-none-match': '*' } },
      }),
    );
    for (const prefix of ['raw/*', 'observations/*']) {
      // The finding lands on the role's default policy, a child of the role, not of the function.
      Validations.of(this.ingestFunction.role as unknown as Construct).acknowledge({
        id: `AwsSolutions-IAM5[Resource::${storage.evidenceBucketArnExportName}/${prefix}]`,
        reason: `Object writes require an object-level wildcard; it is limited to the ${prefix} prefix of the evidence bucket and the only action is s3:PutObject.`,
      });
    }
    // Under a customer-managed key, DynamoDB reads and writes and S3 object writes all need the
    // key: DynamoDB decrypts the table key as the calling principal. Explicit actions, no wildcards.
    if (storage.key) {
      const kmsActions = ['kms:Encrypt', 'kms:Decrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'];
      this.ingestFunction.addToRolePolicy(
        new iam.PolicyStatement({ actions: kmsActions, resources: [storage.key.keyArn] }),
      );
      this.adminFunction.addToRolePolicy(
        new iam.PolicyStatement({ actions: kmsActions, resources: [storage.key.keyArn] }),
      );
      for (const reader of [this.readFunction, this.exportFunction])
        reader.addToRolePolicy(
          new iam.PolicyStatement({
            actions: ['kms:Decrypt', 'kms:DescribeKey'],
            resources: [storage.key.keyArn],
          }),
        );
    }

    this.adminFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:Query'],
        resources: [tables.control.tableArn, `${tables.control.tableArn}/index/byStatus`],
      }),
    );
    // An administrator cannot fake merge-engine activation, sweep progress or rebuild state
    // (ADR-0017 section 11). ForAnyValue, so a transaction mixing allowed and denied keys is
    // denied too. Narrowing this role to exact prefixes is a follow-up.
    this.adminFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'DenyPipelineBookkeeping',
        effect: iam.Effect.DENY,
        actions: [
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
          'dynamodb:BatchWriteItem',
          'dynamodb:ConditionCheckItem',
        ],
        resources: [tables.control.tableArn],
        conditions: {
          'ForAnyValue:StringLike': {
            'dynamodb:LeadingKeys': ['MERGEENGINE', 'SWEEP#*', 'REBUILD#*'],
          },
        },
      }),
    );
    this.adminFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:CreateUserPoolClient', 'cognito-idp:DeleteUserPoolClient'],
        resources: [this.userPool.userPoolArn],
      }),
    );

    // ----- API -------------------------------------------------------------------------
    // Who called what, for every request: kept as an audit record.
    const accessLogs = new logs.LogGroup(this, 'ApiAccessLogs', {
      logGroupName: `/muster/${config.environment}/api-access`,
      retention: auditRetention(config),
      removalPolicy,
    });
    this.api = new apigwv2.HttpApi(this, 'Api', {
      apiName: name('api'),
      description: 'Muster ingestion and administration API',
      createDefaultStage: false,
      // Browsers may call the API only from the configured web origins. Credentials travel in
      // the Authorization header, never in cookies.
      ...(config.web.allowedOrigins.length
        ? {
            corsPreflight: {
              allowOrigins: config.web.allowedOrigins,
              allowHeaders: ['authorization', 'content-type', 'x-request-id'],
              allowMethods: [
                apigwv2.CorsHttpMethod.GET,
                apigwv2.CorsHttpMethod.PUT,
                apigwv2.CorsHttpMethod.POST,
                apigwv2.CorsHttpMethod.DELETE,
              ],
              // The CSV export names its file in content-disposition.
              exposeHeaders: ['x-request-id', 'content-disposition'],
              allowCredentials: false,
              maxAge: Duration.hours(1),
            },
          }
        : {}),
    });
    const stage = new apigwv2.HttpStage(this, 'Stage', {
      httpApi: this.api,
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: 100, burstLimit: 200 },
      accessLogSettings: {
        destination: new apigwv2.LogGroupLogDestination(accessLogs),
        format: AccessLogFormat.custom(JSON.stringify(accessLogFields(config.environment))),
      },
    });
    // Verifies the collector's Cognito access token (signature, issuer, expiry, scope) and
    // passes the client id to the ingest function. No result cache: the gateway never sees a
    // token's expiry, so a cached allow could outlive the token; every request is checked.
    const jwt = new HttpLambdaAuthorizer('CollectorToken', this.authorizerFunction, {
      responseTypes: [HttpLambdaResponseType.SIMPLE],
      identitySource: ['$request.header.Authorization'],
      resultsCacheTtl: Duration.seconds(0),
    });
    const ingestIntegration = new HttpLambdaIntegration('IngestIntegration', this.ingestFunction);
    this.api.addRoutes({
      path: '/v1/observations',
      methods: [apigwv2.HttpMethod.POST],
      integration: ingestIntegration,
      authorizer: jwt,
    });
    this.api.addRoutes({
      path: '/v1/observations/batch',
      methods: [apigwv2.HttpMethod.POST],
      integration: ingestIntegration,
      authorizer: jwt,
    });

    // People: the gateway checks the access token's signature, issuer, expiry and client; the
    // admin function then insists on an access token and checks roles (ADR-0016 decision 3).
    const peopleAuth = new HttpJwtAuthorizer('PeopleToken', this.people.issuer, {
      jwtAudience: this.people.clients.map((c) => c.userPoolClientId),
      identitySource: ['$request.header.Authorization'],
    });
    const iamAuth = new HttpIamAuthorizer();
    const adminIntegration = new HttpLambdaIntegration('AdminIntegration', this.adminFunction);
    const readIntegration = new HttpLambdaIntegration('ReadIntegration', this.readFunction);
    const exportIntegration = new HttpLambdaIntegration('ExportIntegration', this.exportFunction);
    const adminRouteKeys: string[] = [];
    const prefixes: [string, apigwv2.IHttpRouteAuthorizer][] = [['', peopleAuth]];
    if (config.adminApi.iamRoutes) prefixes.push(['/iam', iamAuth]);
    const routeTable: [
      readonly [string, readonly ('GET' | 'PUT' | 'POST' | 'DELETE')[]][],
      HttpLambdaIntegration,
    ][] = [
      [
        ADMIN_ROUTES as unknown as [string, ('GET' | 'PUT' | 'POST' | 'DELETE')[]][],
        adminIntegration,
      ],
      [READ_ROUTES as unknown as [string, 'GET'[]][], readIntegration],
      [EXPORT_ROUTES as unknown as [string, 'GET'[]][], exportIntegration],
    ];
    for (const [prefix, authorizer] of prefixes) {
      for (const [table, integration] of routeTable)
        for (const [path, methods] of table) {
          const routes = this.api.addRoutes({
            path: `${prefix}${path}`,
            methods: methods.map((m) => apigwv2.HttpMethod[m]),
            integration,
            authorizer,
          });
          // The stage's per-route settings below name these routes by key, and API Gateway rejects
          // a stage that names a route which does not exist yet, so the routes must exist first.
          for (const route of routes) stage.node.addDependency(route);
          for (const m of methods) adminRouteKeys.push(`${m} ${prefix}${path}`);
        }
    }

    // Administration routes get their own throttle bucket, so a noisy or compromised collector
    // cannot lock administrators out by exhausting the stage-wide limit.
    const cfnStage = stage.node.defaultChild as apigwv2.CfnStage;
    const adminRouteSettings: Record<
      string,
      { ThrottlingRateLimit: number; ThrottlingBurstLimit: number }
    > = {};
    for (const key of adminRouteKeys) {
      adminRouteSettings[key] = EXPORT_ROUTES.some(([path]) => key.endsWith(path))
        ? EXPORT_THROTTLE
        : { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 };
    }
    cfnStage.addPropertyOverride('RouteSettings', adminRouteSettings);

    Validations.of(this).acknowledge({
      id: 'AwsSolutions-APIG4',
      reason:
        'Every route has an authorizer (collector token verifier, people-pool JWT, or IAM); the default stage has none because it has no routes without one.',
    });
    Validations.of(this).acknowledge({
      id: 'AwsSolutions-COG3',
      reason:
        'Threat protection is enabled with the PLUS feature plan; the rule predates the featurePlan property.',
    });

    // ----- Alarms: read requests refused, and heavy reading.
    // A caller fast enough to hit a read route's gateway allowance (10 a second, burst 20, shared
    // by everyone) is refused before the read function runs, so its throttles stay at 0: count
    // those refusals from the access log. Published only when one happens.
    new logs.MetricFilter(this, 'ReadGatewayRefusals', {
      logGroup: accessLogs,
      metricNamespace: READ_METRIC_NAMESPACE,
      metricName: 'GatewayRefusals',
      filterPattern: logs.FilterPattern.literal(
        `{ $.status = "429" && $.integrationStatus = "-" && (${READ_ROUTE_KEYS.map((k) => `$.routeKey = "${k}"`).join(' || ')}) }`,
      ),
      metricValue: '1',
      dimensions: { Environment: '$.environment' },
    });
    new cloudwatch.Alarm(this, 'AlarmReadGatewayRefusals', {
      alarmName: name('read-gateway-refusals'),
      alarmDescription:
        "The API gateway refused list, search, asset or review requests before the read function ran: at the route's allowance (10 a second, burst 20, shared by everyone), or at the account's API Gateway limit.",
      metric: new cloudwatch.Metric({
        namespace: READ_METRIC_NAMESPACE,
        metricName: 'GatewayRefusals',
        dimensionsMap: { Environment: config.environment },
        statistic: 'Sum',
        period: Duration.minutes(5),
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    new cloudwatch.Alarm(this, 'AlarmReadThrottles', {
      alarmName: name('read-throttles'),
      alarmDescription:
        "Lambda refused to run the read function for a request: its 5 slots were busy, or requests came faster than Lambda's rate limit. People's list, search, asset or review requests failed.",
      metric: this.readFunction.metricThrottles({
        statistic: 'Sum',
        period: Duration.minutes(5),
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    // The live generation's table by name, so a rebuild's switch moves the alarm with it. The
    // table's own reads only: index reads are reported apart, and only the re-merge pass's are
    // large enough to matter (its byHead index).
    new cloudwatch.Alarm(this, 'AlarmReadInventoryUnits', {
      alarmName: name('read-inventory-units'),
      alarmDescription: `The live inventory table used more than ${config.alarms.inventoryReadUnitsPerHour} read units in 60 minutes (alarms.inventoryReadUnitsPerHour).`,
      metric: new cloudwatch.Metric({
        namespace: 'AWS/DynamoDB',
        metricName: 'ConsumedReadCapacityUnits',
        dimensionsMap: { TableName: liveInventory },
        statistic: 'Sum',
        period: Duration.hours(1), // any 60 minutes: alarms use a sliding window
      }),
      threshold: config.alarms.inventoryReadUnitsPerHour,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // ----- Outputs ---------------------------------------------------------------------
    new CfnOutput(this, 'ApiUrl', { value: stage.url });
    this.collectorTokenUrl = `${domain.baseUrl({ fips: config.fipsEndpoints })}/oauth2/token`;
    new CfnOutput(this, 'TokenUrl', { value: this.collectorTokenUrl });
    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new CfnOutput(this, 'IngestScope', { value: INGEST_SCOPE });
    new CfnOutput(this, 'PeopleUserPoolId', { value: this.people.userPool.userPoolId });
    new CfnOutput(this, 'PeopleWebClientId', { value: this.people.webClient.userPoolClientId });
    new CfnOutput(this, 'PeopleSignInUrl', {
      value: this.people.domain.baseUrl({ fips: config.fipsEndpoints }),
    });
    new CfnOutput(this, 'IamRoutes', { value: String(config.adminApi.iamRoutes) });
    // For scripts/verify-archiver-iam.sh, which copies these roles' policies to probe them live.
    new CfnOutput(this, 'IngestRoleName', { value: this.ingestFunction.role!.roleName });
    new CfnOutput(this, 'AdminRoleName', { value: this.adminFunction.role!.roleName });
    new CfnOutput(this, 'ReadRoleName', { value: this.readFunction.role!.roleName });
    new CfnOutput(this, 'ExportRoleName', { value: this.exportFunction.role!.roleName });
    // For make smoke, which checks the read alarms watch this function.
    new CfnOutput(this, 'ReadFunctionName', { value: this.readFunction.functionName });
    if (this.people.testClient)
      new CfnOutput(this, 'PeopleTestClientId', {
        value: this.people.testClient.userPoolClientId,
      });
    void resourceServer;
  }
}
