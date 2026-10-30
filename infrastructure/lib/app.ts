import { fileURLToPath } from 'node:url';
import { App, Aspects, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { AlarmNotifications } from './alarm-notifications.js';
import { ArchiveStack } from './archive-stack.js';
import type { DeploymentConfig } from './config.js';
import { IngestionStack } from './ingestion-stack.js';
import { ProcessingStack } from './processing-stack.js';
import { StorageStack } from './storage-stack.js';
import { WebStack } from './web-stack.js';

export interface MusterApp {
  app: App;
  storage: StorageStack;
  ingestion: IngestionStack;
  archive: ArchiveStack;
  /** The processing pipeline; present only when processing.enabled is on. */
  processing?: ProcessingStack;
  /** The web interface's hosting; present only when web.hosting is on. */
  web?: WebStack;
  /** The cdk-nag rule pack registered on the app; tests call `validateScope` on it. */
  nag: AwsSolutionsChecks;
}

/**
 * Build the whole Muster application for one deployment configuration.
 * Shared by the CDK entry point and the tests so both synthesize the same thing.
 */
/** Feature flags the stacks rely on. cdk.json carries the same set for the CLI; tests build a bare App. */
const REQUIRED_CONTEXT: Record<string, boolean | string> = {
  '@aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy': true,
  '@aws-cdk/aws-iam:minimizePolicies': true,
  '@aws-cdk/core:enablePartitionLiterals': false,
  // The web stack reads the API and sign-in addresses from the ingestion stack. Strong references
  // (CloudFormation exports) stop the ingestion stack dropping them while the web stack uses them.
  '@aws-cdk/core:defaultCrossStackReferences': 'strong',
};

export interface BuildOptions {
  /** The built web interface. Defaults to frontend/dist in this repository. */
  webAssetsPath?: string;
}

export function buildApp(
  config: DeploymentConfig,
  app = new App(),
  options: BuildOptions = {},
): MusterApp {
  if (app.node.children.length === 0) {
    for (const [key, value] of Object.entries(REQUIRED_CONTEXT)) {
      if (app.node.tryGetContext(key) === undefined) app.node.setContext(key, value);
    }
  }
  const env = {
    ...(config.account ? { account: config.account } : {}),
    ...(config.region ? { region: config.region } : {}),
  };
  const stackName = (suffix: string) => `${config.namePrefix}-${config.environment}-${suffix}`;

  const storage = new StorageStack(app, stackName('storage'), { config, env });
  const ingestion = new IngestionStack(app, stackName('ingestion'), { config, env, storage });
  ingestion.addDependency(storage);
  const archive = new ArchiveStack(app, stackName('archive'), { config, env, storage });
  archive.addDependency(storage);
  let processing: ProcessingStack | undefined;
  if (config.processing.enabled) {
    processing = new ProcessingStack(app, stackName('processing'), { config, env, storage });
    processing.addDependency(storage);
  }
  let web: WebStack | undefined;
  if (config.web.hosting) {
    web = new WebStack(app, stackName('web'), {
      config,
      env,
      ingestion,
      assetsPath:
        options.webAssetsPath ?? fileURLToPath(new URL('../../frontend/dist', import.meta.url)),
    });
    web.addDependency(ingestion);
  }

  // Every alarm in every stack sends its ALARM and OK changes to the operator's topic (#93).
  if (config.alarms.topicArn !== undefined)
    Aspects.of(app).add(new AlarmNotifications(config.alarms.topicArn));

  // cdk-nag: AWS Solutions rule pack on every stack. A violation fails synth.
  const nag = new AwsSolutionsChecks(app, { verbose: true });
  Validations.of(app).addPlugins(nag);

  return {
    app,
    storage,
    ingestion,
    archive,
    ...(processing ? { processing } : {}),
    ...(web ? { web } : {}),
    nag,
  };
}
