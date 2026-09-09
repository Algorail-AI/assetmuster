import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { parseDocument } from 'yaml';
import { compileSchema, type CompiledSchema } from './compile.js';

/** Parse YAML or JSON text into a plain value without executing anything (no anchors merged, no custom tags). */
export function parseConfigText(text: string, filename = 'schema.yaml'): unknown {
  const ext = extname(filename).toLowerCase();
  if (ext === '.json') return JSON.parse(text) as unknown;
  const doc = parseDocument(text, { merge: false, customTags: [] });
  // Unknown tags (!!js/function and friends) come back as warnings, not errors; refuse both.
  const issues = [...doc.errors, ...doc.warnings];
  if (issues.length) {
    throw new Error(`${filename}: ${issues.map((i) => i.message.split('\n')[0]).join('; ')}`);
  }
  const value = doc.toJS({ maxAliasCount: 100 }) as unknown;
  // An alias that refers to its own ancestor yields a cyclic object; refuse it here so that
  // nothing downstream can loop or overflow on it.
  const cycle = findCycle(value);
  if (cycle) throw new Error(`${filename}: ${cycle}`);
  return value;
}

export function loadSchemaFile(path: string): CompiledSchema {
  const text = readFileSync(path, 'utf8');
  return compileSchema(parseConfigText(text, path));
}

const MAX_DOCUMENT_DEPTH = 32;

function findCycle(value: unknown, depth = 0, stack: Set<object> = new Set()): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if (stack.has(value)) return 'document contains a recursive alias';
  if (!Array.isArray(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return 'document contains a value that is not plain JSON data (a set, map, date, or binary tag)';
    }
  }
  if (depth > MAX_DOCUMENT_DEPTH)
    return `document is nested deeper than ${MAX_DOCUMENT_DEPTH} levels`;
  stack.add(value);
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  for (const child of children) {
    const p = findCycle(child, depth + 1, stack);
    if (p) return p;
  }
  stack.delete(value);
  return undefined;
}
