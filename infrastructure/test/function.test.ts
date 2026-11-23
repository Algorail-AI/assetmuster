import { App, Stack, Validations } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { AwsSolutionsChecks } from 'cdk-nag';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../lib/config.js';
import { musterFunction } from '../lib/function.js';

const config = parseConfig({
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
});

/** The functions in `stack` that cdk-nag's latest-runtime rule (AwsSolutions-L1) flags. */
function latestRuntimeFindings(build: (stack: Stack) => void): string[] {
  // No bundling: the rule reads only the runtime, and esbuild would add seconds per function.
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new Stack(app, 'FunctionTest');
  build(stack);
  const nag = new AwsSolutionsChecks(app);
  Validations.of(app).addPlugins(nag);
  return nag
    .validateScope(stack)
    .violations.filter((v) => v.ruleName.endsWith('AwsSolutions-L1'))
    .flatMap((v) => v.violatingResources.map((r) => r.constructPath ?? r.locations.join('/')));
}

/** Whether `fn` carries an acknowledgement of the latest-runtime rule. */
function acknowledgesLatestRuntime(fn: lambda.Function): boolean {
  return JSON.stringify(fn.node.metadata).includes('AwsSolutions-L1');
}

describe('musterFunction runtime check', () => {
  it('runs on NODEJS_LATEST, which the latest-runtime rule accepts', () => {
    let fn: lambda.Function | undefined;
    const findings = latestRuntimeFindings((stack) => {
      fn = musterFunction(stack, 'Latest', 'archive/handler.ts', config, {});
    });
    expect(fn!.runtime.isVariable).toBe(true);
    expect(fn!.runtime.runtimeEquals(lambda.Runtime.NODEJS_LATEST)).toBe(true);
    expect(acknowledgesLatestRuntime(fn!)).toBe(true);
    expect(findings).toEqual([]);
  });

  it('still checks a function pinned to a specific runtime, even the same version', () => {
    const fns: Record<string, lambda.Function> = {};
    const findings = latestRuntimeFindings((stack) => {
      fns.Latest = musterFunction(stack, 'Latest', 'archive/handler.ts', config, {});
      fns.Old = musterFunction(
        stack,
        'Old',
        'archive/handler.ts',
        config,
        {},
        {
          runtime: lambda.Runtime.NODEJS_20_X,
        },
      );
      fns.Same = musterFunction(
        stack,
        'Same',
        'archive/handler.ts',
        config,
        {},
        {
          runtime: lambda.Runtime.NODEJS_24_X,
        },
      );
    });
    expect(acknowledgesLatestRuntime(fns.Latest!)).toBe(true);
    expect(acknowledgesLatestRuntime(fns.Old!)).toBe(false);
    expect(acknowledgesLatestRuntime(fns.Same!)).toBe(false);
    // Whether Same is flagged depends on the CDK release (once CDK lists a newer runtime, it
    // is), so assert only the cases that hold on every release.
    expect(findings).toContain('FunctionTest/Old/Resource');
    expect(findings).not.toContain('FunctionTest/Latest/Resource');
  });
});
