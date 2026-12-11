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

type Resources = Record<string, { Type: string; Properties: Record<string, unknown> }>;

/**
 * Every IAM policy document in a template, with the roles that hold it: the policy resources
 * (attached to roles by `Roles`) and the inline policies written into a role itself.
 */
function policyDocuments(resources: Resources): { roles: string; statements: Statement[] }[] {
  const found: { roles: string; statements: Statement[] }[] = [];
  for (const [id, r] of Object.entries(resources)) {
    if (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy')
      found.push({
        roles: JSON.stringify(r.Properties.Roles ?? []),
        statements: (r.Properties.PolicyDocument as { Statement: Statement[] }).Statement,
      });
    if (r.Type === 'AWS::IAM::Role')
      for (const inline of (r.Properties.Policies ?? []) as {
        PolicyDocument: { Statement: Statement[] };
      }[])
        found.push({
          roles: JSON.stringify([{ Ref: id }]),
          statements: inline.PolicyDocument.Statement,
        });
  }
  return found;
}

/**
 * Every IAM Allow, across every stack of the main app, that names the live evidence bucket: by
 * its exported ARN outside the storage stack, by its own resource inside it. With the roles that
 * hold them.
 */
function evidenceAllows(withKey: boolean, config: Record<string, unknown> = base) {
  const built = buildApp(
    parseConfig({
      ...config,
      encryption: { customerManagedKey: withKey },
      evidenceCopy: withKey ? undefined : config.evidenceCopy,
    }),
  );
  const storage = built.storage;
  const bucketId = storage.getLogicalId(storage.evidenceBucket.node.defaultChild as s3.CfnBucket);
  const exportName = storage.evidenceBucketArnExportName;
  const found: { stack: string; roles: string; statement: Statement; resources: Resources }[] = [];
  for (const stack of built.app.node.children.filter((c): c is Stack => c instanceof Stack)) {
    const template = built.app.synth().getStackByName(stack.stackName).template as {
      Resources: Resources;
    };
    for (const doc of policyDocuments(template.Resources)) {
      for (const s of doc.statements) {
        const resource = JSON.stringify(s.Resource ?? '');
        // By its own resource, the named export, or any export CDK generates for it: those
        // carry the bucket's logical ID in their names.
        const names = resource.includes(exportName) || resource.includes(bucketId);
        if (s.Effect === 'Allow' && names)
          found.push({
            stack: stack.stackName,
            roles: doc.roles,
            statement: s,
            resources: template.Resources,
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

  it('tells every function that holds a grant on it the bucket and the account that owns it', () => {
    // By identity: each function whose role holds an application grant on the bucket, found
    // through the role, must carry both settings. A function that lost both is still found.
    const functions = new Map<string, Record<string, unknown>>();
    for (const a of evidenceAllows(false).filter((x) => !SERVICE_ROLES.test(x.roles))) {
      const roles = (JSON.parse(a.roles) as { Ref?: string }[]).map((r) => r.Ref);
      for (const [id, r] of Object.entries(a.resources)) {
        if (r.Type !== 'AWS::Lambda::Function') continue;
        const role = (r.Properties.Role as { 'Fn::GetAtt'?: string[] })['Fn::GetAtt']?.[0];
        if (!roles.includes(role)) continue;
        const vars =
          (r.Properties.Environment as { Variables?: Record<string, unknown> } | undefined)
            ?.Variables ?? {};
        functions.set(`${a.stack}/${id}`, vars);
      }
    }
    const names = [...functions.keys()].map((k) => k.replace(/^.*\/|[0-9A-F]{8}$/g, ''));
    for (const fn of [
      'Ingest',
      'ProcessWorker',
      'Archiver',
      'TodoSweep',
      'DecisionArchive',
      'Remerge',
      'ProjectionSweep',
      'Rebuild',
      'EvidenceCopyCheck',
    ])
      expect(names, `${fn} in ${names.join(' ')}`).toContain(fn);
    for (const [fn, vars] of functions) {
      expect(vars.MUSTER_EVIDENCE_BUCKET, fn).toBeDefined();
      expect(vars.MUSTER_EVIDENCE_BUCKET_OWNER, fn).toEqual({ Ref: 'AWS::AccountId' });
    }
  });
});
