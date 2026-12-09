import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ADMIN_ROUTES, EXPORT_ROUTES, READ_ROUTES } from '../lib/ingestion-stack.js';

// docs/api/openapi.yaml, read as text and parsed as YAML: each x-muster-iam is found on its own
// path and operation, as an OpenAPI tool reads it.
const text = readFileSync(new URL('../../docs/api/openapi.yaml', import.meta.url), 'utf8');
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

describe('the published API contract and the deployed routes', () => {
  it('marks exactly the operations the stack mirrors under /iam, each with its exact path', () => {
    const paths = (parse(text) as { paths: Record<string, Record<string, unknown>> }).paths;
    const marked: string[] = [];

    for (const [path, item] of Object.entries(paths)) {
      for (const [key, op] of Object.entries(item)) {
        const iam = (op as Record<string, unknown> | null)?.['x-muster-iam'];
        if (iam === undefined) continue;
        expect(METHODS, `x-muster-iam on ${key} ${path}, not on an operation`).toContain(key);
        expect(iam, `${key} ${path}`).toBe(`/iam${path}`);
        marked.push(`${key.toUpperCase()} ${path}`);
      }
    }
    // Every marker in the file is one of those found on an operation.
    const markers = [...text.matchAll(/^\s*x-muster-iam:/gm)].length;
    expect(markers).toBe(marked.length);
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
