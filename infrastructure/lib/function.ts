import { Duration, RemovalPolicy, Validations } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logGroupName, type DeploymentConfig } from './config.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND_SRC = join(HERE, '..', '..', 'backend', 'src');

/** A function's log group, kept as long as the configuration says. */
export function functionLogs(
  scope: Construct,
  id: string,
  suffix: string,
  config: DeploymentConfig,
  retention: logs.RetentionDays = retentionFor(config.logging.retentionDays),
): logs.LogGroup {
  return new logs.LogGroup(scope, id, {
    logGroupName: logGroupName(config, suffix),
    retention,
    removalPolicy: config.removalPolicy === 'retain' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
  });
}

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
  options: {
    /** It writes audit records, so its log group keeps them for the audit retention. */
    audit?: boolean;
    /** A log group the stack keeps whether or not the function is deployed, in place of its own. */
    logGroup?: logs.LogGroup;
  } = {},
): NodejsFunction {
  const logGroup =
    options.logGroup ??
    functionLogs(
      scope,
      `${id}Logs`,
      id.toLowerCase(),
      config,
      options.audit ? auditRetention(config) : undefined,
    );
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
  // Runtime.NODEJS_LATEST is CDK's newest Node.js runtime available in every region; CDK moves
  // it forward, and the functions follow on the next deploy. cdk-nag's L1 rule instead compares
  // against the newest runtime CDK lists anywhere, which some regions (GovCloud, new regions)
  // may not have yet. So acknowledge L1 when the function runs on exactly NODEJS_LATEST.
  //
  // CDK resolves NODEJS_LATEST per region from its regional facts (determineLatestNodeRuntime)
  // and gives the function that new, variable runtime object, so compare by value. Comparing
  // against the regional pick instead would also exempt a region whose fact lags behind (an
  // older, perhaps deprecated runtime); against the constant, such a region fails synth and a
  // person decides. A function pinned to a specific version (through `extra`) is not variable,
  // so it is still checked, even when pinned to the same version.
  //
  // The acknowledgement goes on the function's own CloudFormation resource, not the function
  // construct: cdk-nag honours acknowledgements on a resource's ancestors, and a function
  // built inside this one must not inherit it.
  const cfn = fn.node.defaultChild as lambda.CfnFunction;
  if (fn.runtime.isVariable && fn.runtime.runtimeEquals(lambda.Runtime.NODEJS_LATEST)) {
    Validations.of(cfn).acknowledge({
      id: 'AwsSolutions-L1',
      reason:
        "Runs on Runtime.NODEJS_LATEST, CDK's newest Node.js runtime available in every region; it moves forward with CDK.",
    });
  }
  return fn;
}

/**
 * How long a log group holding audit records keeps them: the longer of `logging.retentionDays` and
 * `retention.auditHotDays`. The audit records are log lines (the administration, read and export
 * functions' `audit` lines, the API access log and the people pool's sign-in events); they are not
 * in the evidence copy, and destroying the deployment deletes them.
 */
export function auditRetention(config: DeploymentConfig): logs.RetentionDays {
  return retentionFor(Math.max(config.logging.retentionDays, config.retention.auditHotDays));
}

/** The shortest retention CloudWatch offers that keeps `days`; the configuration refuses more than 3,653. */
export function retentionFor(days: number): logs.RetentionDays {
  const allowed = [
    1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922,
    3288, 3653,
  ];
  const pick = allowed.find((d) => d >= days) ?? 3653;
  return pick as unknown as logs.RetentionDays;
}
