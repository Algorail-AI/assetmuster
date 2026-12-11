import { fileURLToPath } from 'node:url';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

const assets = fileURLToPath(new URL('./fixtures/web', import.meta.url));

const base = {
  environment: 'qa-dev',
  namePrefix: 'muster',
  account: '123456789012',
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
  web: { hosting: true },
  evidenceCopy: { enabled: true, region: 'us-west-2' },
};

// CDK makes each bucket policy a resource of its own, deleted by default: a kept bucket would
// lose its policy with its stack, or when the policy's ID changes.
describe('bucket policies follow the deployment removal policy', () => {
  for (const [mode, want] of [
    ['retain', 'Retain'],
    ['destroy', 'Delete'],
  ] as const)
    it(`${mode}: every bucket policy in the storage, copy and web stacks is ${want}, for deletion and replacement`, () => {
      const built = buildApp(parseConfig({ ...base, removalPolicy: mode }), undefined, {
        webAssetsPath: assets,
      });
      const stacks = { storage: built.storage, copy: built.evidenceCopy!, web: built.web! };
      for (const [name, stack] of Object.entries(stacks)) {
        const policies = Template.fromStack(stack).findResources('AWS::S3::BucketPolicy');
        // The evidence bucket and its log bucket; the copy and its log bucket; the site bucket.
        expect(Object.keys(policies).length, name).toBeGreaterThanOrEqual(name === 'web' ? 1 : 2);
        for (const [id, p] of Object.entries(policies)) {
          expect(p.DeletionPolicy, `${name} ${id}`).toBe(want);
          expect(p.UpdateReplacePolicy, `${name} ${id}`).toBe(want);
        }
      }
    });
});
