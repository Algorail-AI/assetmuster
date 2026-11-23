import { App, Stack, Validations } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Fact, FactName } from 'aws-cdk-lib/region-info';
import { AwsSolutionsChecks } from 'cdk-nag';
import type { Construct } from 'constructs';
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

const ENTRY = 'archive/handler.ts';

/** A function in `scope`, optionally on a given runtime instead of the default. */
function make(scope: Construct, id: string, runtime?: lambda.Runtime): lambda.Function {
  return musterFunction(scope, id, ENTRY, config, {}, runtime ? { runtime } : {});
}

/**
 * Build `stack` with `build`, then return the construct paths of the resources cdk-nag's
 * latest-runtime rule (AwsSolutions-L1) flags, after acknowledgements.
 */
function latestRuntimeFindings(build: (stack: Stack) => void, region?: string): string[] {
  // No bundling: the rule reads only the runtime, and esbuild would add seconds per function.
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new Stack(app, 'FunctionTest', region ? { env: { region } } : {});
  build(stack);
  const nag = new AwsSolutionsChecks(app);
  Validations.of(app).addPlugins(nag);
  return nag
    .validateScope(stack)
    .violations.filter((v) => v.ruleName.endsWith('AwsSolutions-L1'))
    .flatMap((v) => v.violatingResources.map((r) => r.constructPath ?? r.locations.join('/')));
}

/** Whether `fn`'s own CloudFormation resource carries an acknowledgement of the L1 rule. */
function acknowledgesLatestRuntime(fn: lambda.Function): boolean {
  return JSON.stringify(fn.node.defaultChild!.node.metadata).includes('AwsSolutions-L1');
}

describe('musterFunction runtime check', () => {
  it('runs on NODEJS_LATEST, which the latest-runtime rule accepts', () => {
    let fn: lambda.Function | undefined;
    const findings = latestRuntimeFindings((stack) => {
      fn = make(stack, 'Latest');
    });
    expect(fn!.runtime.isVariable).toBe(true);
    expect(fn!.runtime.runtimeEquals(lambda.Runtime.NODEJS_LATEST)).toBe(true);
    expect(acknowledgesLatestRuntime(fn!)).toBe(true);
    expect(findings).toEqual([]);
  });

  it('still checks a function pinned to an older runtime', () => {
    const fns: Record<string, lambda.Function> = {};
    const findings = latestRuntimeFindings((stack) => {
      fns.Latest = make(stack, 'Latest');
      fns.Old = make(stack, 'Old', lambda.Runtime.NODEJS_20_X);
    });
    expect(acknowledgesLatestRuntime(fns.Old!)).toBe(false);
    expect(findings).toContain('FunctionTest/Old/Resource');
    expect(findings).not.toContain('FunctionTest/Latest/Resource');
  });

  it('does not exempt a function pinned to the same version as the latest runtime', () => {
    let same: lambda.Function | undefined;
    latestRuntimeFindings((stack) => {
      // Built from NODEJS_LATEST's own name, so it stays "the same version" when CDK moves
      // NODEJS_LATEST forward; only the variable flag differs.
      const latest = lambda.Runtime.NODEJS_LATEST;
      const pinned = new lambda.Runtime(latest.name, lambda.RuntimeFamily.NODEJS, {
        supportsInlineCode: true,
      });
      expect(pinned.isVariable).toBe(false);
      expect(pinned.runtimeEquals(latest)).toBe(true);
      same = make(stack, 'Same', pinned);
    });
    // Whether cdk-nag then flags it depends on the CDK release (it does once CDK lists a newer
    // runtime anywhere), so assert only that it is not exempted.
    expect(acknowledgesLatestRuntime(same!)).toBe(false);
  });

  it('does not exempt a variable runtime other than NODEJS_LATEST', () => {
    let other: lambda.Function | undefined;
    const findings = latestRuntimeFindings((stack) => {
      other = make(
        stack,
        'OtherVariable',
        new lambda.Runtime('nodejs20.x', lambda.RuntimeFamily.NODEJS, {
          supportsInlineCode: true,
          isVariable: true,
        }),
      );
    });
    expect(acknowledgesLatestRuntime(other!)).toBe(false);
    expect(findings).toContain('FunctionTest/OtherVariable/Resource');
  });

  it('does not pass the exemption to a function built inside an exempt one', () => {
    const findings = latestRuntimeFindings((stack) => {
      const parent = make(stack, 'Parent');
      make(parent, 'Child', lambda.Runtime.NODEJS_20_X);
    });
    expect(findings).toContain('FunctionTest/Parent/Child/Resource');
    expect(findings).not.toContain('FunctionTest/Parent/Resource');
  });

  it('fails closed in a region whose latest-runtime fact lags behind NODEJS_LATEST', () => {
    // A made-up region, so no real region's facts change for the rest of this file.
    const region = 'xx-lagging-1';
    Fact.register({ region, name: FactName.LATEST_NODE_RUNTIME, value: 'nodejs20.x' }, true);
    let fn: lambda.Function | undefined;
    const findings = latestRuntimeFindings((stack) => {
      fn = make(stack, 'Lagging');
    }, region);
    // CDK deploys the region's (older) pick, still marked variable; it must not be exempted.
    expect(fn!.runtime.name).toBe('nodejs20.x');
    expect(fn!.runtime.isVariable).toBe(true);
    expect(acknowledgesLatestRuntime(fn!)).toBe(false);
    expect(findings).toContain('FunctionTest/Lagging/Resource');
  });
});
