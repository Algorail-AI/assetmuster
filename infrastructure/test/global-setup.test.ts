import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import setup from './global-setup.js';

// The test runs' cleanup removes only the directory its own run created: another project's CDK
// output in the shared temp directory, made while the tests ran, survives.
describe('infrastructure test cleanup', () => {
  const saved = process.env.TMPDIR;
  let shared = '';
  afterEach(() => {
    process.env.TMPDIR = saved;
    if (shared) rmSync(shared, { recursive: true, force: true });
  });

  it('removes its own run directory and nothing beside it', () => {
    shared = mkdtempSync(join(tmpdir(), 'muster-shared-'));
    process.env.TMPDIR = shared;
    const teardown = setup();
    const root = process.env.TMPDIR!;
    expect(root.startsWith(join(shared, 'muster-infra-test-'))).toBe(true);
    // A synth inside the run, and another project's synth beside it, both after setup.
    mkdirSync(join(root, 'cdk.outAAAAAA'));
    writeFileSync(join(root, 'cdk.outAAAAAA', 'manifest.json'), '{}');
    const other = join(shared, 'cdk.outBBBBBB');
    mkdirSync(other);
    teardown();
    expect(existsSync(root)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(process.env.TMPDIR).toBe(shared);
  });
});
