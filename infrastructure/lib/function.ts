import { Duration, RemovalPolicy, Validations } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeploymentConfig } from './config.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND_SRC = join(HERE, '..', '..', 'backend', 'src');

/**
 * One Muster Lambda function: its own log group, and its own role holding exactly the log
 * permissions it needs, instead of the AWSLambdaBasicExecutionRole managed policy (which is not
 * resource-scoped). Callers add data permissions to `fn.role` statement by statement.
 */
export function musterFunction(
  scope: Construct,
  id: string,
  entry: string,
  config: DeploymentConfig,
  environment: Record<string, string>,
  extra: Partial<lambda.FunctionProps> = {},
  /** Who may assume the role. Defaults to the Lambda service, unconditioned. */
  assumedBy: iam.IPrincipal = new iam.ServicePrincipal('lambda.amazonaws.com'),
): NodejsFunction {
  const removalPolicy =
    config.removalPolicy === 'retain' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
  const logGroup = new logs.LogGroup(scope, `${id}Logs`, {
    logGroupName: `/muster/${config.environment}/${id.toLowerCase()}`,
    retention: retentionFor(config.logging.retentionDays),
    removalPolicy,
  });
  const role = new iam.Role(scope, `${id}Role`, {
    assumedBy,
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
  const fn = new NodejsFunction(scope, id, {
    functionName: `${config.namePrefix}-${config.environment}-${id.toLowerCase()}`,
    entry: join(BACKEND_SRC, entry),
    handler: 'handler',
    runtime: lambda.Runtime.NODEJS_LATEST,
    architecture: lambda.Architecture.ARM_64,
    memorySize: 512,
    timeout: Duration.seconds(29),
    environment,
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
  // NODEJS_LATEST is CDK's newest Node.js runtime available in every region; CDK moves it
  // forward, and the functions follow on the next deploy. cdk-nag's L1 rule instead compares
  // against the newest runtime CDK lists anywhere, which can be one some regions (GovCloud,
  // new regions) do not have yet. Acknowledge L1 only for that moving runtime, so a function
  // pinned to a specific version (through `extra`) is still checked, even one pinned to the
  // same version (NODEJS_24_X is not variable). The function holds a copy of the runtime
  // object, not NODEJS_LATEST itself, so compare by value.
  if (fn.runtime.isVariable && fn.runtime.runtimeEquals(lambda.Runtime.NODEJS_LATEST)) {
    Validations.of(fn).acknowledge({
      id: 'AwsSolutions-L1',
      reason:
        "Runs on Runtime.NODEJS_LATEST, CDK's newest Node.js runtime available in every region; it moves forward with CDK.",
    });
  }
  return fn;
}

export function retentionFor(days: number): logs.RetentionDays {
  const allowed = [
    1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922,
    3288, 3653,
  ];
  const pick = allowed.find((d) => d >= days) ?? 3653;
  return pick as unknown as logs.RetentionDays;
}
