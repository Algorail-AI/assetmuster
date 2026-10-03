import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { ArchiveStack } from './archive-stack.js';
import type { DeploymentConfig } from './config.js';
import { IngestionStack } from './ingestion-stack.js';
import { StorageStack } from './storage-stack.js';

export interface MusterApp {
  app: App;
  storage: StorageStack;
  ingestion: IngestionStack;
  archive: ArchiveStack;
  /** The cdk-nag rule pack registered on the app; tests call `validateScope` on it. */
  nag: AwsSolutionsChecks;
}

/**
 * Build the whole Muster application for one deployment configuration.
 * Shared by the CDK entry point and the tests so both synthesize the same thing.
 */
/** Feature flags the stacks rely on. cdk.json carries the same set for the CLI; tests build a bare App. */
const REQUIRED_CONTEXT: Record<string, boolean> = {
  '@aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy': true,
  '@aws-cdk/aws-iam:minimizePolicies': true,
  '@aws-cdk/core:enablePartitionLiterals': false,
};

export function buildApp(config: DeploymentConfig, app = new App()): MusterApp {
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

  // cdk-nag: AWS Solutions rule pack on every stack. A violation fails synth.
  const nag = new AwsSolutionsChecks(app, { verbose: true });
  Validations.of(app).addPlugins(nag);

  return { app, storage, ingestion, archive, nag };
}
