import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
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
  it.each([
    // ingest, admin, read, authorizer, archiver.
    ['without processing', base, 5],
    // ... plus the stream consumer, the to-do, decision-archive and projection sweeps, and the
    // re-merge pass.
    ['with processing', { ...base, environment: 'dev', processing: { enabled: true } }, 10],
  ] as const)(
    'load as ES modules and export a handler (%s)',
    async (_label, cfg, count) => {
      // An isolated output directory: an inherited CDK_OUTDIR could hold bundles from earlier
      // synths, and this test must see exactly the functions this synth produced.
      const outdir = mkdtempSync(join(tmpdir(), 'muster-bundle-'));
      const { app } = buildApp(parseConfig(cfg), new App({ outdir }));
      const assembly = app.synth();
      // Every bundled function is staged as `asset.<hash>/index.mjs` in the assembly directory.
      const assetPaths = readdirSync(assembly.directory).filter(
        (d) => d.startsWith('asset.') && existsSync(join(assembly.directory, d, 'index.mjs')),
      );
      expect(assetPaths).toHaveLength(count);
      for (const assetPath of assetPaths) {
        const file = join(assembly.directory, assetPath, 'index.mjs');
        // A real Node process, not the test runner's module loader (which quietly provides
        // `require` and would hide exactly the failure this test exists to catch).
        // Flags and environment as the Lambda runtime sets them: source maps on (the function's
        // NODE_OPTIONS), require(esm) off. The host Node is what CI provides; the deployed runtime
        // is NODEJS_LATEST, so keep CI's Node at or above the runtime's major version.
        const result = spawnSync(
          process.execPath,
          [
            '--no-experimental-require-module',
            '--input-type=module',
            '-e',
            `const m = await import(${JSON.stringify(pathToFileURL(file).href)}); if (typeof m.handler !== 'function') { console.error('no handler export'); process.exit(2); }`,
          ],
          {
            encoding: 'utf8',
            timeout: 30_000,
            env: { PATH: process.env.PATH ?? '', NODE_OPTIONS: '--enable-source-maps' },
          },
        );
        expect(result.error, `${file}: child process did not run`).toBeUndefined();
        expect(result.status, `${file}\n${result.stderr}`).toBe(0);
      }
      rmSync(outdir, { recursive: true, force: true });
    },
    120_000,
  );
});
