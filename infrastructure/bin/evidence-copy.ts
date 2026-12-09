#!/usr/bin/env node
/**
 * The evidence copy bucket on its own, for a copy kept in another AWS account (ADR-0020). Deploy
 * it with that account's credentials, before the main deployment, from the top of the repository:
 *
 *   scripts/deploy.sh --copy infrastructure/config/prod.json deploy
 *
 * A copy in the deployment's own account is part of the main app (bin/muster.ts) instead.
 */
import { App } from 'aws-cdk-lib';
import { buildEvidenceCopyApp } from '../lib/app.js';
import { loadConfig } from '../lib/config.js';

// No version reporting: stack templates carry no CDK metadata resource (README, "Nothing phones home").
const app = new App({ analyticsReporting: false });
const configPath =
  process.env.MUSTER_CONFIG ?? (app.node.tryGetContext('config') as string | undefined);
if (!configPath) {
  throw new Error(
    'No deployment configuration. Set MUSTER_CONFIG=<path> or pass -c config=<path>. See infrastructure/config/dev.example.json.',
  );
}
buildEvidenceCopyApp(loadConfig(configPath), app);
