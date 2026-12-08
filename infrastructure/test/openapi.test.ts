import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ADMIN_ROUTES, EXPORT_ROUTES, READ_ROUTES } from '../lib/ingestion-stack.js';

// A small line walk over docs/api/openapi.yaml: path keys, method keys and x-muster-iam.
const text = readFileSync(new URL('../../docs/api/openapi.yaml', import.meta.url), 'utf8');

describe('the published API contract and the deployed routes', () => {
  it('marks exactly the operations the stack mirrors under /iam, each with its exact path', () => {
    const marked: string[] = [];
    let path = '';
    let method = '';
    for (const line of text.split('\n')) {
      const p = /^ {2}(\/\S+):\s*$/.exec(line);
      if (p) path = p[1]!;
      const m = /^ {4}(get|put|post|delete):\s*$/.exec(line);
      if (m) method = m[1]!.toUpperCase();
      const i = /^ {6}x-muster-iam: (\S+)\s*$/.exec(line);
      if (i) {
        expect(i[1], `${method} ${path}`).toBe(`/iam${path}`);
        marked.push(`${method} ${path}`);
      }
    }
    // The stack adds every route of these three tables again under /iam when adminApi.iamRoutes
    // is on (ingestion-stack.ts, the route table); collector submissions are not among them.
    const mirrored = [...ADMIN_ROUTES, ...READ_ROUTES, ...EXPORT_ROUTES].flatMap(([p, methods]) =>
      methods.map((m) => `${m} ${p}`),
    );
    expect(mirrored).toHaveLength(15);
    expect(marked.sort()).toEqual(mirrored.sort());
  });

  it('uses placeholder addresses under example.com, never a real-looking endpoint', () => {
    const tokenUrl = /^\s+tokenUrl: (\S+)\s*$/m.exec(text)?.[1];
    const servers = [...text.matchAll(/^\s+- url: (\S+)\s*$/gm)].map((s) => s[1]!);
    expect(servers.length).toBeGreaterThan(0);
    for (const url of [tokenUrl!, ...servers]) {
      expect(new URL(url).hostname, url).toMatch(/(^|\.)example\.com$/);
    }
    expect(text).not.toMatch(/amazoncognito\.com|amazonaws\.com/);
  });
});
