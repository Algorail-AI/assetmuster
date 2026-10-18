/**
 * Every CDK synth in these tests writes a throwaway assembly under the system temp directory
 * (`cdk.outXXXXXX`), and the bundle test writes `muster-bundle-XXXXXX`. Nothing removes them, and
 * at about 40 MB each they filled /tmp on the dev box within a day. This removes exactly the
 * folders that appeared during this run, owned by this user; anything older is left alone.
 */
import { readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PATTERN = /^(cdk\.out|muster-bundle-)[A-Za-z0-9]{6}$/;

function scratch(): string[] {
  return readdirSync(tmpdir())
    .filter((n) => PATTERN.test(n))
    .map((n) => join(tmpdir(), n));
}

export default function setup() {
  const before = new Set(scratch());
  const startedMs = Date.now();
  const uid = process.getuid?.();
  return () => {
    for (const dir of scratch()) {
      if (before.has(dir)) continue;
      const st = statSync(dir, { throwIfNoEntry: false });
      if (
        !st?.isDirectory() ||
        (uid !== undefined && st.uid !== uid) ||
        st.birthtimeMs < startedMs - 1000
      )
        continue;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
