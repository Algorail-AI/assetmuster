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
  return doc.toJS({ maxAliasCount: 100 }) as unknown;
}

export function loadSchemaFile(path: string): CompiledSchema {
  const text = readFileSync(path, 'utf8');
  return compileSchema(parseConfigText(text, path));
}
