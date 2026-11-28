/**
 * Every CDK synth in these tests writes a throwaway assembly under the system temp directory
 * (`cdk.outXXXXXX`), and the bundle test writes `muster-bundle-XXXXXX`. At about 40 MB each they
 * filled /tmp on the dev box within a day. So each run gets its own private temp directory: the
 * workers inherit it as TMPDIR, and teardown removes that one directory and nothing else. Another
 * project's CDK output in the shared temp directory is never touched.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup() {
  const root = mkdtempSync(join(tmpdir(), 'muster-infra-test-'));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(root, { recursive: true, force: true });
  };
}
