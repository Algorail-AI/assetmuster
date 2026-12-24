import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REQUIRED_CONTEXT } from '../lib/app.js';

const infra = fileURLToPath(new URL('..', import.meta.url));

// buildApp sets a required value only where the context has none, and the CLI's context, read
// from cdk.json, comes first. Unless cdk.json carries the same values, what the CLI deploys could
// differ from what the tests build (the web deployment helper's handler, for one).
describe('cdk.json', () => {
  it('carries every setting the app requires, with the same value', () => {
    const context = (
      JSON.parse(readFileSync(join(infra, 'cdk.json'), 'utf8')) as {
        context: Record<string, unknown>;
      }
    ).context;
    expect(Object.keys(REQUIRED_CONTEXT)).toContain('@aws-cdk/aws-s3-deployment:modernResource');
    for (const [key, value] of Object.entries(REQUIRED_CONTEXT))
      expect(context[key], key).toEqual(value);
  });
});
