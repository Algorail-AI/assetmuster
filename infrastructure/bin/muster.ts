#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { buildApp } from '../lib/app.js';
import { loadConfig } from '../lib/config.js';

const app = new App();
const configPath =
  process.env.MUSTER_CONFIG ?? (app.node.tryGetContext('config') as string | undefined);
if (!configPath) {
  throw new Error(
    'No deployment configuration. Set MUSTER_CONFIG=<path> or pass -c config=<path>. See infrastructure/config/dev.example.json.',
  );
}
buildApp(loadConfig(configPath), app);
