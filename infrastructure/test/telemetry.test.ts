import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

// Nothing phones home (README): the CDK command line sends no usage data, and stack templates
// carry no AWS::CDK::Metadata resource (CDK's version and construct reporting).
const infra = fileURLToPath(new URL('..', import.meta.url));
const config = {
  environment: 'dev',
  namePrefix: 'muster',
  removalPolicy: 'destroy',
  account: '111111111111',
  region: 'us-east-1',
  encryption: { customerManagedKey: false },
  retention: {
    observationHotDays: 400,
    rawArchiveAfterDays: 90,
    auditHotDays: 400,
    exportExpiryDays: 7,
  },
  backups: { pointInTimeRecovery: true },
  logging: { retentionDays: 90 },
  evidenceCopy: { enabled: true, account: '222222222222', region: 'us-west-2' },
};
const work = mkdtempSync(join(tmpdir(), 'muster-telemetry-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const configPath = join(work, 'config.json');
writeFileSync(configPath, JSON.stringify(config));

/** The resource types in every stack template of a cloud assembly directory. */
function resourceTypes(dir: string): string[] {
  const templates = readdirSync(dir).filter((f) => f.endsWith('.template.json'));
  expect(templates.length).toBeGreaterThan(0);
  return templates.flatMap((f) =>
    Object.values(
      (
        JSON.parse(readFileSync(join(dir, f), 'utf8')) as {
          Resources?: Record<string, { Type: string }>;
        }
      ).Resources ?? {},
    ).map((r) => r.Type),
  );
}

describe('CDK usage and version reporting', () => {
  it('is off in cdk.json, for the command line and the templates', () => {
    const cdkJson = JSON.parse(readFileSync(join(infra, 'cdk.json'), 'utf8')) as {
      versionReporting?: unknown;
      context?: Record<string, unknown>;
    };
    expect(cdkJson.versionReporting).toBe(false);
    expect(cdkJson.context?.['cli-telemetry']).toBe(false);
  });

  it('would add metadata without the apps’ setting (so the checks below can fail)', () => {
    const outdir = join(work, 'control');
    const { app } = buildApp(
      parseConfig(config),
      new App({ outdir, context: { 'aws:cdk:version-reporting': true } }),
    );
    app.synth();
    expect(resourceTypes(outdir)).toContain('AWS::CDK::Metadata');
  }, 120_000);

  it.each([
    ['bin/muster.ts', 'main'],
    ['bin/evidence-copy.ts', 'evidence-copy'],
  ])(
    '%s adds no metadata, even when the command line asks for it',
    (entry, label) => {
      const outdir = join(work, label);
      // What `cdk synth --version-reporting` hands the app: the context, and where to write.
      // The rest of this process's environment goes too, without any CDK, Muster or AWS
      // setting, or the file CDK reads further context from: bundling the functions runs
      // pnpm, which must find its own settings as they were when the packages were installed
      // (in CI, it would otherwise try to reinstall).
      const inherited = Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) =>
            !/^(CDK_|MUSTER_|AWS_)/i.test(name) && name !== 'CONTEXT_OVERFLOW_LOCATION_ENV',
        ),
      );
      const result = spawnSync(join(infra, 'node_modules', '.bin', 'tsx'), [entry], {
        cwd: infra,
        encoding: 'utf8',
        timeout: 110_000,
        env: {
          ...inherited,
          MUSTER_CONFIG: configPath,
          CDK_OUTDIR: outdir,
          CDK_CONTEXT_JSON: JSON.stringify({ 'aws:cdk:version-reporting': true }),
        },
      });
      expect(result.error, 'the app did not run').toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(join(outdir, 'manifest.json'))).toBe(true);
      expect(resourceTypes(outdir)).not.toContain('AWS::CDK::Metadata');
    },
    120_000,
  );
});
