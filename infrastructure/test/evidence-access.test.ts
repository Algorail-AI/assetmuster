import { Stack } from 'aws-cdk-lib';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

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
  // Every function that touches the evidence bucket: processing and its sweeps, the rebuild
  // runner, the archiver and the copy check.
  processing: { enabled: true, paused: true },
  rebuild: { enabled: true, targetGeneration: 2 },
  evidenceCopy: { enabled: true, region: 'us-west-2' },
};

type Statement = {
  Sid?: string;
  Effect: string;
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};

/**
 * Every IAM Allow, across every stack of the main app, that names the live evidence bucket: by
 * its exported ARN outside the storage stack, by its own resource inside it. With the roles that
 * hold them.
 */
function evidenceAllows(withKey: boolean) {
  const built = buildApp(
    parseConfig({
      ...base,
      encryption: { customerManagedKey: withKey },
      evidenceCopy: withKey ? undefined : base.evidenceCopy,
    }),
  );
  const storage = built.storage;
  const bucketId = storage.getLogicalId(storage.evidenceBucket.node.defaultChild as s3.CfnBucket);
  const exportName = storage.evidenceBucketArnExportName;
  const found: { stack: string; roles: string; statement: Statement }[] = [];
  for (const stack of built.app.node.children.filter((c): c is Stack => c instanceof Stack)) {
    const template = built.app.synth().getStackByName(stack.stackName).template as {
      Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
    };
    for (const r of Object.values(template.Resources)) {
      if (r.Type !== 'AWS::IAM::Policy' && r.Type !== 'AWS::IAM::ManagedPolicy') continue;
      const doc = r.Properties.PolicyDocument as { Statement: Statement[] };
      for (const s of doc.Statement) {
        const resource = JSON.stringify(s.Resource ?? '');
        const names =
          resource.includes(exportName) ||
          (stack === storage && new RegExp(`"${bucketId}"`).test(resource));
        if (s.Effect === 'Allow' && names)
          found.push({
            stack: stack.stackName,
            roles: JSON.stringify(r.Properties.Roles),
            statement: s,
          });
      }
    }
  }
  return found;
}

const SERVICE_ROLES = /"EvidenceCopyRole[0-9A-F]{8}"|"EvidenceBackfillRole[0-9A-F]{8}"/;

describe('access to the live evidence bucket is bound to this account', () => {
  for (const withKey of [false, true])
    it(`every application Allow on it requires the bucket to be this account's (${withKey ? 'with' : 'without'} a customer-managed key)`, () => {
      const allows = evidenceAllows(withKey);
      const application = allows.filter((a) => !SERVICE_ROLES.test(a.roles));
      // Ingest; the worker, to-do sweep, decision archive, re-merge and projection sweep; the
      // rebuild runner; the archiver; and, with a copy, its check.
      expect(application.length).toBeGreaterThanOrEqual(withKey ? 14 : 17);
      for (const a of application)
        expect(
          a.statement.Condition?.StringEquals?.['aws:ResourceAccount'],
          `${a.stack} ${a.statement.Sid ?? ''}`,
        ).toEqual({
          Ref: 'AWS::AccountId',
        });
      // The replication and backfill service roles stay as ADR-0020 item 6 decided: they are
      // S3's own, and the copy role's writes are bound to the copy's account already.
      const service = allows.filter((a) => SERVICE_ROLES.test(a.roles));
      expect(service.length).toBe(withKey ? 0 : 4);
      for (const a of service)
        expect(a.statement.Condition?.StringEquals?.['aws:ResourceAccount']).toBeUndefined();
    });

  it('tells every function on it the account that owns it', () => {
    const built = buildApp(parseConfig(base));
    let functions = 0;
    for (const stack of built.app.node.children.filter((c): c is Stack => c instanceof Stack)) {
      const template = built.app.synth().getStackByName(stack.stackName).template as {
        Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
      };
      for (const r of Object.values(template.Resources)) {
        if (r.Type !== 'AWS::Lambda::Function') continue;
        const vars =
          (r.Properties.Environment as { Variables?: Record<string, unknown> } | undefined)
            ?.Variables ?? {};
        if (!('MUSTER_EVIDENCE_BUCKET' in vars)) continue;
        functions++;
        expect(vars.MUSTER_EVIDENCE_BUCKET_OWNER, `${stack.stackName}`).toEqual({
          Ref: 'AWS::AccountId',
        });
      }
    }
    expect(functions).toBeGreaterThanOrEqual(9);
  });
});
