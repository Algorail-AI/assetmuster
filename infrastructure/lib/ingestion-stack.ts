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
import {
  HttpIamAuthorizer,
  HttpLambdaAuthorizer,
  HttpLambdaResponseType,
} from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { DeploymentConfig } from './config.js';
import type { StorageStack } from './storage-stack.js';

export interface IngestionStackProps extends StackProps {
  config: DeploymentConfig;
  storage: StorageStack;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND_SRC = join(HERE, '..', '..', 'backend', 'src');

/** The OAuth scope a collector's token must carry to submit observations. */
export const INGEST_RESOURCE_SERVER = 'muster-ingest';
export const INGEST_SCOPE_NAME = 'observations:write';
export const INGEST_SCOPE = `${INGEST_RESOURCE_SERVER}/${INGEST_SCOPE_NAME}`;

/**
 * The ingestion API (ADR-0004, ADR-0007, ADR-0010): a Cognito user pool that issues
 * machine credentials to collectors, an HTTP API with a JWT authorizer for the
 * observation routes and IAM authorization for the administration routes, the
 * Lambda functions behind them, and the processing queue.
 */
export class IngestionStack extends Stack {
  readonly userPool: cognito.UserPool;
  readonly api: apigwv2.HttpApi;
  readonly ingestFunction: NodejsFunction;
  readonly adminFunction: NodejsFunction;
  readonly authorizerFunction: NodejsFunction;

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

    // ----- Functions -------------------------------------------------------------------
    const commonEnv = {
      MUSTER_ENVIRONMENT: config.environment,
      MUSTER_OBSERVATIONS_TABLE: storage.observationsTable.tableName,
      MUSTER_CONTROL_TABLE: storage.controlTable.tableName,
      MUSTER_EVIDENCE_BUCKET: storage.evidenceBucket.bucketName,
      MUSTER_USER_POOL_ID: this.userPool.userPoolId,
      MUSTER_INGEST_SCOPE: INGEST_SCOPE,
      MUSTER_OBSERVATION_HOT_DAYS: String(config.retention.observationHotDays),
      NODE_OPTIONS: '--enable-source-maps',
      // FIPS-validated SDK endpoints where the partition requires them (GovCloud).
      ...(config.fipsEndpoints ? { AWS_USE_FIPS_ENDPOINT: 'true' } : {}),
    };
    const fn = (id: string, entry: string, extra: Partial<lambda.FunctionProps> = {}) => {
      const logGroup = new logs.LogGroup(this, `${id}Logs`, {
        logGroupName: `/muster/${config.environment}/${id.toLowerCase()}`,
        retention: retentionFor(config.logging.retentionDays),
        removalPolicy,
      });
      // An explicit role with exactly the log permissions this function needs, instead of
      // the AWSLambdaBasicExecutionRole managed policy (which is not resource-scoped).
      const role = new iam.Role(this, `${id}Role`, {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        description: `Muster ${id} function execution role`,
        inlinePolicies: {
          logs: new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
                resources: [logGroup.logGroupArn],
              }),
            ],
          }),
        },
      });
      return new NodejsFunction(this, id, {
        functionName: name(id.toLowerCase()),
        entry: join(BACKEND_SRC, entry),
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_LATEST,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 512,
        timeout: Duration.seconds(29),
        environment: commonEnv,
        logGroup,
        role,
        bundling: {
          format: OutputFormat.ESM,
          sourceMap: true,
          minify: false,
          target: 'node22',
          mainFields: ['module', 'main'],
          // CommonJS dependencies (the yaml parser, for one) call `require` at load time, which
          // does not exist in an ES module. Give the bundle one built from the module's own URL.
          banner:
            "import { createRequire as __muster_createRequire } from 'node:module'; const require = __muster_createRequire(import.meta.url);",
        },
        ...extra,
      });
    };

    this.ingestFunction = fn('Ingest', 'ingest/handler.ts', {
      reservedConcurrentExecutions: config.ingestConcurrency,
    });
    // Reserved capacity: administrators can always revoke, whatever collectors are doing.
    this.adminFunction = fn('Admin', 'admin/handler.ts', { reservedConcurrentExecutions: 5 });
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

    // Least privilege (INV-D1: the ingest role can create observations, never change or delete them).
    // Create, and read back a committed observation to repair a missing archive. Never update or delete (INV-D1).
    this.ingestFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:PutItem', 'dynamodb:GetItem'],
        resources: [storage.observationsTable.tableArn],
      }),
    );
    // Reads of registrations and the schema only; writes only to source health (its own
    // partition), so the function that parses untrusted bodies cannot alter its own authorization.
    this.ingestFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem'],
        resources: [storage.controlTable.tableArn],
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
        resources: [storage.controlTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['HEALTH#*'] } },
      }),
    );
    // Prefix-scoped object writes. The bucket ARN is imported by its fixed export name so the
    // resulting policy resource strings (and the cdk-nag finding ids below) are stable.
    const evidenceArn = Fn.importValue(storage.evidenceBucketArnExportName);
    this.ingestFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: [`${evidenceArn}/raw/*`, `${evidenceArn}/observations/*`],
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
    }

    this.adminFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:Query'],
        resources: [
          storage.controlTable.tableArn,
          `${storage.controlTable.tableArn}/index/byStatus`,
        ],
      }),
    );
    this.adminFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:CreateUserPoolClient', 'cognito-idp:DeleteUserPoolClient'],
        resources: [this.userPool.userPoolArn],
      }),
    );

    // ----- API -------------------------------------------------------------------------
    const accessLogs = new logs.LogGroup(this, 'ApiAccessLogs', {
      logGroupName: `/muster/${config.environment}/api-access`,
      retention: retentionFor(config.logging.retentionDays),
      removalPolicy,
    });
    this.api = new apigwv2.HttpApi(this, 'Api', {
      apiName: name('api'),
      description: 'Muster ingestion and administration API',
      createDefaultStage: false,
    });
    const stage = new apigwv2.HttpStage(this, 'Stage', {
      httpApi: this.api,
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: 100, burstLimit: 200 },
      accessLogSettings: {
        destination: new apigwv2.LogGroupLogDestination(accessLogs),
        format: AccessLogFormat.jsonWithStandardFields({
          caller: false,
          httpMethod: true,
          ip: true,
          protocol: true,
          requestTime: true,
          resourcePath: true,
          responseLength: true,
          status: true,
          user: false,
        }),
      },
    });
    // Verifies the collector's Cognito access token (signature, issuer, expiry, scope) and
    // passes the client id to the ingest function. Cached per token for five minutes.
    const jwt = new HttpLambdaAuthorizer('CollectorToken', this.authorizerFunction, {
      responseTypes: [HttpLambdaResponseType.SIMPLE],
      identitySource: ['$request.header.Authorization'],
      resultsCacheTtl: Duration.minutes(5),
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

    const iamAuth = new HttpIamAuthorizer();
    const adminIntegration = new HttpLambdaIntegration('AdminIntegration', this.adminFunction);
    for (const [path, methods] of [
      ['/v1/sources', [apigwv2.HttpMethod.GET]],
      ['/v1/sources/{sourceId}', [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.PUT]],
      ['/v1/collectors', [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.POST]],
      ['/v1/collectors/{collectorId}', [apigwv2.HttpMethod.PUT, apigwv2.HttpMethod.DELETE]],
      ['/v1/schema', [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.PUT]],
    ] as const) {
      const routes = this.api.addRoutes({
        path,
        methods: [...methods],
        integration: adminIntegration,
        authorizer: iamAuth,
      });
      // The stage's per-route settings below name these routes by key, and API Gateway rejects a
      // stage that names a route which does not exist yet, so the routes must be created first.
      for (const route of routes) stage.node.addDependency(route);
    }

    // Administration routes get their own throttle bucket, so a noisy or compromised collector
    // cannot lock administrators out by exhausting the stage-wide limit.
    const cfnStage = stage.node.defaultChild as apigwv2.CfnStage;
    const adminRouteSettings: Record<
      string,
      { ThrottlingRateLimit: number; ThrottlingBurstLimit: number }
    > = {};
    for (const key of [
      'GET /v1/sources',
      'GET /v1/sources/{sourceId}',
      'PUT /v1/sources/{sourceId}',
      'GET /v1/collectors',
      'POST /v1/collectors',
      'PUT /v1/collectors/{collectorId}',
      'DELETE /v1/collectors/{collectorId}',
      'GET /v1/schema',
      'PUT /v1/schema',
    ]) {
      adminRouteSettings[key] = { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 };
    }
    cfnStage.addPropertyOverride('RouteSettings', adminRouteSettings);

    Validations.of(this).acknowledge({
      id: 'AwsSolutions-APIG4',
      reason:
        'Every route has an authorizer (Lambda token verifier or IAM); the default stage has none because it has no routes without one.',
    });
    Validations.of(this).acknowledge({
      id: 'AwsSolutions-COG3',
      reason:
        'Threat protection is enabled with the PLUS feature plan; the rule predates the featurePlan property.',
    });

    // ----- Outputs ---------------------------------------------------------------------
    new CfnOutput(this, 'ApiUrl', { value: stage.url });
    new CfnOutput(this, 'TokenUrl', {
      value: `${domain.baseUrl({ fips: config.fipsEndpoints })}/oauth2/token`,
    });
    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new CfnOutput(this, 'IngestScope', { value: INGEST_SCOPE });
    void resourceServer;
  }
}

function retentionFor(days: number): logs.RetentionDays {
  const allowed = [
    1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922,
    3288, 3653,
  ];
  const pick = allowed.find((d) => d >= days) ?? 3653;
  return pick as unknown as logs.RetentionDays;
}
