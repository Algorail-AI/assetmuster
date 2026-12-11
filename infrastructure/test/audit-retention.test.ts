import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

const BACKEND_SRC = fileURLToPath(new URL('../../backend/src', import.meta.url));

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

/**
 * Where the audit records are written: each backend file holding an `audit` log line, with the
 * functions that run it. A new file writing audit lines fails the first test below until it is
 * listed here, with its functions given the audit retention.
 */
const AUDIT_WRITERS: Record<string, string[]> = {
  'admin/service.ts': ['admin'],
  'read/handler.ts': ['read', 'export'],
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith('.ts')
        ? [join(dir, e.name)]
        : [],
  );
}

function retentions(config: Record<string, unknown>): Record<string, number> {
  const { ingestion } = buildApp(parseConfig(config));
  const groups = Template.fromStack(ingestion).findResources('AWS::Logs::LogGroup');
  return Object.fromEntries(
    Object.values(groups).map((g) => [
      String(g.Properties.LogGroupName),
      Number(g.Properties.RetentionInDays),
    ]),
  );
}

describe('audit records are kept for the audit retention', () => {
  it('knows every file that writes an audit line, info and warn alike', () => {
    const writers = sources(BACKEND_SRC)
      .filter((f) => /\.(info|warn|error)\(\s*'audit'/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(BACKEND_SRC, f).split('\\').join('/'))
      .sort();
    expect(writers).toEqual(Object.keys(AUDIT_WRITERS).sort());
  });

  it("keeps the audit groups for retention.auditHotDays, and the others for logging's days", () => {
    const days = retentions(base);
    const audited = [
      ...new Set(
        Object.values(AUDIT_WRITERS)
          .flat()
          .map((f) => `/muster/qa-dev/${f}`),
      ),
      // Who called what, for every request; and every person's sign-in.
      '/muster/qa-dev/api-access',
      '/aws/vendedlogs/muster/qa-dev/people-auth-events',
    ];
    for (const g of audited) expect(days[g], g).toBe(400);
    // Not an audit record: the ingest function's own log.
    expect(days['/muster/qa-dev/ingest']).toBe(90);
  });

  it('is where the API and the people pool deliver their records', () => {
    const t = Template.fromStack(buildApp(parseConfig(base)).ingestion);
    const groups = t.findResources('AWS::Logs::LogGroup');
    const idOf = (name: string) =>
      Object.entries(groups).find(([, g]) => g.Properties.LogGroupName === name)![0];
    const stages = Object.values(t.findResources('AWS::ApiGatewayV2::Stage'));
    expect(stages.length).toBeGreaterThan(0);
    for (const stage of stages)
      expect(stage.Properties.AccessLogSettings.DestinationArn).toEqual({
        'Fn::GetAtt': [idOf('/muster/qa-dev/api-access'), 'Arn'],
      });
    const delivery = Object.values(t.findResources('AWS::Cognito::LogDeliveryConfiguration'));
    expect(delivery).toHaveLength(1);
    // Cognito is given the group's ARN built from its name.
    expect(JSON.stringify(delivery[0]!.Properties.LogConfigurations)).toContain(
      JSON.stringify({
        Ref: idOf('/aws/vendedlogs/muster/qa-dev/people-auth-events'),
      }),
    );
  });

  it('keeps them for logging.retentionDays when that is longer', () => {
    const days = retentions({ ...base, logging: { retentionDays: 731 } });
    expect(days['/muster/qa-dev/admin']).toBe(731);
    expect(days['/muster/qa-dev/api-access']).toBe(731);
    expect(days['/muster/qa-dev/ingest']).toBe(731);
  });

  it('refuses a retention CloudWatch Logs cannot keep, instead of cutting it', () => {
    expect(
      retentions({ ...base, retention: { ...base.retention, auditHotDays: 3653 } })[
        '/muster/qa-dev/read'
      ],
    ).toBe(3653);
    expect(() =>
      parseConfig({ ...base, retention: { ...base.retention, auditHotDays: 3654 } }),
    ).toThrow('retention.auditHotDays must be an integer from 1 to 3653');
    expect(() => parseConfig({ ...base, logging: { retentionDays: 3654 } })).toThrow(
      'logging.retentionDays must be an integer from 1 to 3653',
    );
  });
});
