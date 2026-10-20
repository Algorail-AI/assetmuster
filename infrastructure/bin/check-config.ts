/**
 * Validate deployment configuration files exactly as the CDK app would, without synthesizing.
 * scripts/restore.sh checks every stage's configuration with it before the first deploy.
 *
 *   pnpm --dir infrastructure -s exec tsx bin/check-config.ts <config.json>...
 *
 * Prints one line per file. Exit codes: 0 every file is valid, 1 one is not, 2 no files named.
 */
import { basename } from 'node:path';
import { loadConfig } from '../lib/config.js';

export function main(paths: string[], print: (line: string) => void): number {
  if (paths.length === 0) {
    print('usage: check-config.ts <config.json>...');
    return 2;
  }
  let status = 0;
  for (const path of paths) {
    try {
      loadConfig(path);
      print(`${path}: valid`);
    } catch (err) {
      print(`${path}: ${(err as Error).message}`);
      status = 1;
    }
  }
  return status;
}

/* v8 ignore start: process wiring */
if (basename(process.argv[1] ?? '') === 'check-config.ts') {
  process.exit(main(process.argv.slice(2), console.log));
}
/* v8 ignore stop */
