import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

const base = {
  environment: 'test',
  namePrefix: 'muster',
  removalPolicy: 'destroy',
  encryption: { customerManagedKey: false },
  retention: {
    observationHotDays: 400,
    rawArchiveAfterDays: 90,
    auditHotDays: 400,
    exportExpiryDays: 7,
  },
  backups: { pointInTimeRecovery: true },
  logging: { retentionDays: 90 },
};

/**
 * Load every bundled function the way the Lambda runtime does. A bundle that passes the type
 * checker can still fail at load time (a CommonJS dependency calling `require` inside an ES
 * module, for one), and that failure only shows up as a 500 after a deploy.
 */
describe('function bundles', () => {
  it('load as ES modules and export a handler', async () => {
    const { app } = buildApp(parseConfig(base));
    const assembly = app.synth();
    // Every bundled function is staged as `asset.<hash>/index.mjs` in the assembly directory.
    const assetPaths = readdirSync(assembly.directory).filter(
      (d) => d.startsWith('asset.') && existsSync(join(assembly.directory, d, 'index.mjs')),
    );
    expect(assetPaths).toHaveLength(3);
    for (const assetPath of assetPaths) {
      const file = join(assembly.directory, assetPath, 'index.mjs');
      // A real Node process, not the test runner's module loader (which quietly provides
      // `require` and would hide exactly the failure this test exists to catch).
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const m = await import(${JSON.stringify(pathToFileURL(file).href)}); if (typeof m.handler !== 'function') { console.error('no handler export'); process.exit(2); }`,
        ],
        { encoding: 'utf8', timeout: 30_000 },
      );
      expect(result.status, `${file}\n${result.stderr}`).toBe(0);
    }
  }, 120_000);
});
