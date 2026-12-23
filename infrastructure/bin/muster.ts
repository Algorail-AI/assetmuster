#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { buildApp } from '../lib/app.js';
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
// scripts/deploy.sh --refresh-site sets this, so the web deployment copies the build again.
const refreshSite = process.env.MUSTER_REFRESH_SITE;
buildApp(loadConfig(configPath), app, refreshSite === undefined ? {} : { refreshSite });
