import { fileURLToPath } from 'node:url';
import { App, Aspects, DefaultStackSynthesizer, Tags, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { AlarmNotifications } from './alarm-notifications.js';
import { ArchiveStack } from './archive-stack.js';
import { evidenceCopyStackName, type DeploymentConfig } from './config.js';
import { EvidenceCopyStack } from './evidence-copy-stack.js';
import { IngestionStack } from './ingestion-stack.js';
import { ProcessingStack } from './processing-stack.js';
import { StorageStack } from './storage-stack.js';
import { WebStack, webAssetPrefix } from './web-stack.js';

export interface MusterApp {
  app: App;
  storage: StorageStack;
  ingestion: IngestionStack;
  archive: ArchiveStack;
  /**
   * The evidence copy bucket (ADR-0020), when the copy is in the deployment's own account. A copy
   * in another account is deployed on its own by bin/evidence-copy.ts, with that account's
   * credentials, so `cdk deploy --all` here never needs access there.
   */
  evidenceCopy?: EvidenceCopyStack;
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
export const REQUIRED_CONTEXT: Record<string, boolean | string> = {
  '@aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy': true,
  '@aws-cdk/aws-iam:minimizePolicies': true,
  '@aws-cdk/core:enablePartitionLiterals': false,
  // The web stack reads the API and sign-in addresses from the ingestion stack. Strong references
  // (CloudFormation exports) stop the ingestion stack dropping them while the web stack uses them.
  '@aws-cdk/core:defaultCrossStackReferences': 'strong',
  // The web deployment helper's policy (web-stack.ts) is written for CDK's Python handler,
  // which copies with the AWS CLI. This flag would swap in another handler that needs other
  // permissions; its immutable role would make that fail, so keep it off.
  '@aws-cdk/aws-s3-deployment:modernResource': false,
};

/**
 * Every stack, and through it every resource, says which installation it belongs to: its name
 * prefix and environment. scripts/check-deployed.sh refuses to deploy over or destroy a stack whose
 * tags name another installation (rule 0), as two installations' names can coincide (prefix
 * `muster` with environment `qa-dev`, and prefix `muster-qa` with environment `dev`).
 */
function tagInstallation(app: App, config: DeploymentConfig) {
  Tags.of(app).add('muster:prefix', config.namePrefix);
  Tags.of(app).add('muster:environment', config.environment);
}

export interface BuildOptions {
  /** The built web interface. Defaults to frontend/dist in this repository. */
  webAssetsPath?: string;
  /** scripts/deploy.sh --refresh-site's marker: the web deployment copies the build again. */
  refreshSite?: string;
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

  // The copy bucket must exist before replication to it is configured.
  const copy = config.evidenceCopy;
  const evidenceCopy =
    copy && copy.account === config.account
      ? new EvidenceCopyStack(app, evidenceCopyStackName(config), {
          config,
          copy,
          env: { account: copy.account, region: copy.region },
        })
      : undefined;
  const storage = new StorageStack(app, stackName('storage'), { config, env });
  if (evidenceCopy) storage.addDependency(evidenceCopy);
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
      // The site build, config.json and this stack's function code go under their own prefix in
      // CDK's asset bucket, so the deployment helper can be allowed to read those and nothing
      // else there (web-stack.ts).
      synthesizer: new DefaultStackSynthesizer({ bucketPrefix: webAssetPrefix(config) }),
      ingestion,
      assetsPath:
        options.webAssetsPath ?? fileURLToPath(new URL('../../frontend/dist', import.meta.url)),
      ...(options.refreshSite === undefined ? {} : { refreshSite: options.refreshSite }),
    });
    web.addDependency(ingestion);
  }

  tagInstallation(app, config);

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
    ...(evidenceCopy ? { evidenceCopy } : {}),
    ...(processing ? { processing } : {}),
    ...(web ? { web } : {}),
    nag,
  };
}

/**
 * The evidence copy bucket alone, for a copy in another account (ADR-0020): deployed with that
 * account's own credentials, before the main deployment, by bin/evidence-copy.ts. Refused when the
 * configuration has no copy, or keeps it in the deployment's account (the main app deploys it).
 */
export function buildEvidenceCopyApp(
  config: DeploymentConfig,
  app = new App(),
): { app: App; evidenceCopy: EvidenceCopyStack; nag: AwsSolutionsChecks } {
  const copy = config.evidenceCopy;
  if (!copy) throw new Error('evidenceCopy is not enabled in this configuration');
  if (copy.account === config.account)
    throw new Error(
      "the copy is in the deployment's own account: the main app deploys it (cdk deploy --all)",
    );
  for (const [key, value] of Object.entries(REQUIRED_CONTEXT))
    if (app.node.tryGetContext(key) === undefined) app.node.setContext(key, value);
  const evidenceCopy = new EvidenceCopyStack(app, evidenceCopyStackName(config), {
    config,
    copy,
    env: { account: copy.account, region: copy.region },
  });
  tagInstallation(app, config);
  const nag = new AwsSolutionsChecks(app, { verbose: true });
  Validations.of(app).addPlugins(nag);
  return { app, evidenceCopy, nag };
}
