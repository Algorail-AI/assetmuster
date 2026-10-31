import { Template } from 'aws-cdk-lib/assertions';
import type { Stack } from 'aws-cdk-lib';
import type { AwsSolutionsChecks } from 'cdk-nag';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

/**
 * Table generations for observations and control (ADR-0018 section 2): every table is found by
 * name, never through an export, and the stream consumers read the live generation's stream ARN
 * from SSM, so an evidence restore can switch generations without a stuck export.
 */
const base = {
  environment: 'dev',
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
  processing: { enabled: true },
};

function nagFindings(nag: AwsSolutionsChecks, stack: Stack): string[] {
  return nag.validateScope(stack).violations.map((v) => v.ruleName);
}

const imports = (stack: Stack) =>
  JSON.stringify(Template.fromStack(stack).toJSON()).match(/"Fn::ImportValue":"[^"]*"/g) ?? [];

describe('observations and control generations', () => {
  const built = buildApp(
    parseConfig({
      ...base,
      observations: { tableGeneration: 2, retainedGenerations: [1] },
      control: { tableGeneration: 3, retainedGenerations: [1] },
    }),
  );
  const storage = Template.fromStack(built.storage);
  const consumers = [built.ingestion, built.archive, built.processing!];

  it('keeps generation 1 under its original construct id and name, next to the live one', () => {
    const tables = storage.findResources('AWS::DynamoDB::Table');
    const byName = Object.fromEntries(
      Object.entries(tables).map(([id, t]) => [t.Properties.TableName as string, id]),
    );
    expect(byName['muster-dev-observations']).toMatch(/^Observations[0-9A-F]{8}$/);
    expect(byName['muster-dev-observations-g2']).toMatch(/^ObservationsG2/);
    expect(byName['muster-dev-control']).toMatch(/^Control[0-9A-F]{8}$/);
    expect(byName['muster-dev-control-g3']).toMatch(/^ControlG3/);
    // Every observations generation has its stream, ttl and indexes; every control one its index.
    for (const name of ['muster-dev-observations', 'muster-dev-observations-g2'])
      storage.hasResourceProperties('AWS::DynamoDB::Table', {
        TableName: name,
        StreamSpecification: { StreamViewType: 'NEW_IMAGE' },
        TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      });
    const indexes = (name: string) =>
      (
        Object.values(tables).find((t) => t.Properties.TableName === name)!.Properties
          .GlobalSecondaryIndexes as { IndexName: string }[]
      )
        .map((i) => i.IndexName)
        .sort();
    expect(indexes('muster-dev-observations-g2')).toEqual([
      'byArchivePending',
      'byAsset',
      'bySourceTime',
    ]);
    expect(indexes('muster-dev-control-g3')).toEqual(['byStatus']);
  });

  it('publishes each observations generation stream ARN in SSM', () => {
    const params = Object.values(storage.findResources('AWS::SSM::Parameter')).map(
      (p) => p.Properties as { Name: string; Value: unknown },
    );
    expect(params.map((p) => p.Name).sort()).toEqual([
      '/muster/dev/observations/g1/stream-arn',
      '/muster/dev/observations/g2/stream-arn',
    ]);
    const g2 = params.find((p) => p.Name.includes('/g2/'))!;
    expect(JSON.stringify(g2.Value)).toMatch(/ObservationsG2.*StreamArn/);
  });

  it('names the live generations in every consumer and imports no table', () => {
    for (const stack of consumers) {
      const json = JSON.stringify(Template.fromStack(stack).toJSON());
      expect(json).toContain('table/muster-dev-observations-g2');
      expect(json).toContain('table/muster-dev-control-g3');
      expect(json).toContain('"MUSTER_OBSERVATIONS_TABLE":"muster-dev-observations-g2"');
      expect(json).toContain('"MUSTER_CONTROL_TABLE":"muster-dev-control-g3"');
      // Only the evidence bucket's exports remain: it never changes generation.
      for (const i of imports(stack)) expect(i).toMatch(/evidence-bucket-arn|RefEvidence/);
    }
  });

  it('reads the live stream ARN from SSM, and grants reads only on the live table streams', () => {
    for (const stack of [built.archive, built.processing!]) {
      const mappings = Object.values(
        Template.fromStack(stack).findResources('AWS::Lambda::EventSourceMapping'),
      );
      expect(mappings).toHaveLength(1);
      expect(mappings[0]!.Properties.EventSourceArn).toBe(
        '{{resolve:ssm:/muster/dev/observations/g2/stream-arn}}',
      );
      // Reads are granted on the table's own streams, never on the parameter's value, so a
      // tampered parameter cannot widen what the role may read.
      const policies = JSON.stringify(Template.fromStack(stack).findResources('AWS::IAM::Policy'));
      expect(policies).not.toContain('resolve:ssm');
      expect(policies).toContain(':table/muster-dev-observations-g2/stream/*');
    }
  });

  it('passes every cdk-nag AwsSolutions rule', () => {
    for (const stack of [built.storage, ...consumers])
      expect(nagFindings(built.nag, stack)).toEqual([]);
  });
});

describe('upgrading from before ADR-0018', () => {
  const exportsOf = (stack: Stack) =>
    Object.values(Template.fromStack(stack).toJSON().Outputs ?? {})
      .map((o) => (o as { Export?: { Name?: string } }).Export?.Name)
      .filter((n): n is string => !!n)
      .sort();

  it("keeps generation 1's former automatic exports while it exists, under the same names", () => {
    const built = buildApp(parseConfig(base));
    // The names CDK generated when the other stacks imported these values (main before ADR-0018).
    expect(exportsOf(built.storage)).toEqual([
      'muster-dev-evidence-bucket-arn',
      'muster-dev-storage:ExportsOutputFnGetAttControl42E771B2Arn36F9D12E',
      'muster-dev-storage:ExportsOutputFnGetAttObservations1668FC94Arn50927DE5',
      'muster-dev-storage:ExportsOutputFnGetAttObservations1668FC94StreamArnE7FACD03',
      'muster-dev-storage:ExportsOutputRefControl42E771B2E2E087E0',
      'muster-dev-storage:ExportsOutputRefEvidence4CC26D68749B0E12',
      'muster-dev-storage:ExportsOutputRefObservations1668FC9457DA99F4',
    ]);
    for (const stack of [built.ingestion, built.archive, built.processing!])
      for (const i of imports(stack)) expect(i).toMatch(/evidence-bucket-arn|RefEvidence/);
  });

  it('drops them once generation 1 is gone', () => {
    const built = buildApp(
      parseConfig({
        ...base,
        observations: { tableGeneration: 2 },
        control: { tableGeneration: 2 },
      }),
    );
    expect(exportsOf(built.storage).join(' ')).not.toMatch(/Observations|Control/);
  });
});

describe('pause switches (ADR-0018 section 5)', () => {
  // One synth per configuration: each bundles every function, so building again per lookup is slow.
  const built = new Map<string, ReturnType<typeof buildApp>>();
  const env = (config: Record<string, unknown>, fn: 'Ingest' | 'Admin') => {
    const key = JSON.stringify(config);
    if (!built.has(key)) built.set(key, buildApp(parseConfig({ ...base, ...config })));
    const functions = Template.fromStack(built.get(key)!.ingestion).findResources(
      'AWS::Lambda::Function',
    );
    const [, f] = Object.entries(functions).find(([id]) => id.startsWith(fn))!;
    return (f.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
  };

  it('are off by default', () => {
    expect(env({}, 'Ingest').MUSTER_MAINTENANCE_INGESTION).toBeUndefined();
    expect(env({}, 'Admin').MUSTER_MAINTENANCE_CONFIGURATION).toBeUndefined();
  });

  it('reach only the function each one pauses', () => {
    const on = { maintenance: { ingestion: true, configuration: true } };
    expect(env(on, 'Ingest')).toMatchObject({
      MUSTER_MAINTENANCE_INGESTION: 'true',
      MUSTER_OBSERVATIONS_TABLE: 'muster-dev-observations',
    });
    expect(env(on, 'Ingest').MUSTER_MAINTENANCE_CONFIGURATION).toBeUndefined();
    expect(env(on, 'Admin').MUSTER_MAINTENANCE_CONFIGURATION).toBe('true');
    expect(env(on, 'Admin').MUSTER_MAINTENANCE_INGESTION).toBeUndefined();
  });
});
