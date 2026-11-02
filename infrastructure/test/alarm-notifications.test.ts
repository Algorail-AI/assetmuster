import { Aspects, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { AlarmNotifications } from '../lib/alarm-notifications.js';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

/**
 * Alarm notifications (#93): with alarms.topicArn set, every alarm in every stack sends its ALARM
 * and OK changes to that topic and nowhere else; without it, no alarm has an action.
 */
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:muster-dev-alarms';
const base = {
  environment: 'dev',
  namePrefix: 'muster',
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

interface AlarmProps {
  AlarmName: string;
  ActionsEnabled?: boolean;
  AlarmActions?: unknown;
  OKActions?: unknown;
  InsufficientDataActions?: unknown;
}

function build(extra: Record<string, unknown>) {
  const built = buildApp(parseConfig({ ...base, ...extra }));
  const stacks = built.app.node.children.filter((c): c is Stack => c instanceof Stack);
  const alarms = stacks.flatMap((stack) =>
    Object.values(Template.fromStack(stack).findResources('AWS::CloudWatch::Alarm')).map(
      (r) => r.Properties as AlarmProps,
    ),
  );
  const findings = stacks.flatMap((stack) =>
    built.nag.validateScope(stack).violations.map((v) => `${stack.stackName} ${v.ruleName}`),
  );
  return { built, alarms, findings };
}

function expectAllNotify(alarms: AlarmProps[], count: number) {
  expect(alarms).toHaveLength(count);
  for (const a of alarms) {
    expect(a.AlarmActions, a.AlarmName).toEqual([TOPIC]);
    expect(a.OKActions, a.AlarmName).toEqual([TOPIC]);
    expect(a.InsufficientDataActions, a.AlarmName).toBeUndefined();
    expect(a.ActionsEnabled ?? true, a.AlarmName).toBe(true);
  }
}

describe('alarm notifications', () => {
  it('sends the archive and read alarms to the topic when processing is off', () => {
    const { alarms, findings } = build({ alarms: { topicArn: TOPIC } });
    expectAllNotify(alarms, 7);
    expect(alarms.map((a) => a.AlarmName).sort()).toEqual([
      'muster-dev-archive-backlog-age',
      'muster-dev-archive-content-mismatch',
      'muster-dev-archive-heartbeat',
      'muster-dev-archive-incomplete-pass',
      'muster-dev-read-gateway-refusals',
      'muster-dev-read-inventory-units',
      'muster-dev-read-throttles',
    ]);
    expect(findings).toEqual([]);
  });

  it('sends all 20 alarms to the topic when processing is on', () => {
    const { alarms, findings } = build({
      alarms: { topicArn: TOPIC },
      processing: { enabled: true },
    });
    expectAllNotify(alarms, 20);
    expect(findings).toEqual([]);
  });

  it('still covers all 20 while processing is paused for a rebuild (the runner adds none)', () => {
    const { built, alarms, findings } = build({
      alarms: { topicArn: TOPIC },
      processing: { enabled: true, paused: true },
      rebuild: { enabled: true, targetGeneration: 2 },
    });
    expect(built.processing?.rebuildFunction).toBeDefined();
    expectAllNotify(alarms, 20);
    expect(findings).toEqual([]);
  });

  it('gives no alarm an action when the setting is off', () => {
    const { alarms } = build({ processing: { enabled: true } });
    expect(alarms).toHaveLength(20);
    for (const a of alarms) {
      expect(a.AlarmActions, a.AlarmName).toBeUndefined();
      expect(a.OKActions, a.AlarmName).toBeUndefined();
    }
  });

  it('adds the topic once per alarm, however often CDK runs the aspect', () => {
    const built = buildApp(parseConfig({ ...base, alarms: { topicArn: TOPIC } }));
    // A forced synthesis runs the aspects again; so does visiting an alarm directly.
    built.app.synth({ force: true });
    built.app.synth({ force: true });
    const aspect = Aspects.of(built.app).all.find((a) => a instanceof AlarmNotifications);
    expect(aspect).toBeDefined();
    aspect!.visit(built.archive.alarms.heartbeat);
    const alarms = Object.values(
      Template.fromStack(built.archive).findResources('AWS::CloudWatch::Alarm'),
    ).map((r) => r.Properties as AlarmProps);
    expectAllNotify(alarms, 4);
  });

  it('refuses an alarm built from the low-level resource, which it could not reach', () => {
    const { built } = withBareAlarm();
    expect(() => Template.fromStack(built.archive)).toThrow(
      /Bare: build alarms with cloudwatch.Alarm or cloudwatch.CompositeAlarm/,
    );
  });
});

function withBareAlarm() {
  const built = buildApp(parseConfig({ ...base, alarms: { topicArn: TOPIC } }));
  new cloudwatch.CfnAlarm(built.archive, 'Bare', {
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    threshold: 0,
    namespace: 'Muster/Test',
    metricName: 'Bare',
    period: 60,
    statistic: 'Sum',
  });
  return { built };
}
