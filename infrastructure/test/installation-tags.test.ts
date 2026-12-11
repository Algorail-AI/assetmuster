import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildApp, buildEvidenceCopyApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

const assets = fileURLToPath(new URL('./fixtures/web', import.meta.url));

const base = {
  environment: 'qa-dev',
  namePrefix: 'muster',
  account: '123456789012',
  region: 'us-east-1',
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

// scripts/check-deployed.sh's rule 0 reads these stack tags to tell installations apart.
describe('installation tags', () => {
  it('tags every stack of the main app with its name prefix and environment', () => {
    const { app } = buildApp(
      parseConfig({
        ...base,
        web: { hosting: true },
        processing: { enabled: true },
        evidenceCopy: { enabled: true, region: 'us-west-2' },
      }),
      undefined,
      { webAssetsPath: assets },
    );
    const stacks = app.synth().stacks;
    expect(stacks.map((s) => s.stackName).sort()).toEqual([
      'muster-qa-dev-archive',
      'muster-qa-dev-evidence-copy',
      'muster-qa-dev-ingestion',
      'muster-qa-dev-processing',
      'muster-qa-dev-storage',
      'muster-qa-dev-web',
    ]);
    for (const stack of stacks)
      expect(stack.tags, stack.stackName).toMatchObject({
        'muster:prefix': 'muster',
        'muster:environment': 'qa-dev',
      });
  }, 120_000);

  it('tags the evidence copy in another account the same way', () => {
    const { app } = buildEvidenceCopyApp(
      parseConfig({
        ...base,
        namePrefix: 'muster-qa',
        environment: 'dev',
        evidenceCopy: { enabled: true, account: '210987654321', region: 'us-west-2' },
      }),
    );
    const [stack] = app.synth().stacks;
    expect(stack!.tags).toMatchObject({
      'muster:prefix': 'muster-qa',
      'muster:environment': 'dev',
    });
  }, 120_000);
});
