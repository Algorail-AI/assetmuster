#!/usr/bin/env node
/**
 * muster-config: validate inventory schema files and observations from the shell.
 *
 *   muster-config validate <schema.yaml>
 *   muster-config validate-observations --schema <schema.yaml> [--source <id>] [--mode snapshot|patch] <obs.json>...
 *     (--source pins the submitting source; without it each envelope's own sourceId is trusted)
 *   muster-config json-schema [--observation]
 *   muster-config json <schema.yaml|json>
 *     (the schema as the JSON body PUT /v1/schema takes, after validating it; nothing on stdout
 *     when it is invalid)
 *
 * Exit codes: 0 valid, 1 invalid input, 2 usage or file error.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// pnpm runs package scripts inside the package directory; INIT_CWD is where the user typed the
// command, so repository-relative paths work from anywhere.
const BASE = process.env.INIT_CWD ?? process.cwd();
const at = (p: string) => resolve(BASE, p);
import { inventorySchemaJsonSchema } from './schema/definition.js';
import { admissionProblems, compileSchema } from './schema/compile.js';
import { parseConfigText } from './schema/load.js';
import { observationEnvelopeJsonSchema } from './observation/envelope.js';
import { validateObservation, type SourceRegistration } from './observation/validate.js';

function usage(): never {
  process.stderr.write(
    [
      'usage:',
      '  muster-config validate <schema.yaml|json>',
      '  muster-config validate-observations --schema <schema.yaml> [--source <id>] [--mode snapshot|patch] <observation.json>...',
      '  muster-config json-schema [--observation]',
      '  muster-config json <schema.yaml|json>',
      '',
    ].join('\n'),
  );
  process.exit(2);
}

function readText(path: string): string {
  try {
    return readFileSync(at(path), 'utf8');
  } catch (err) {
    process.stderr.write(`cannot read ${path}: ${(err as Error).message}\n`);
    process.exit(2);
  }
}

function cmdValidate(args: string[]): number {
  const [path] = args;
  if (!path || args.length !== 1) usage();
  let raw: unknown;
  try {
    raw = parseConfigText(readText(path), path);
  } catch (err) {
    process.stdout.write(`${path}: cannot parse: ${(err as Error).message}\n`);
    return 1;
  }
  // The same rules activation applies (PUT /v1/schema), admission rules included.
  const parsed = admissionProblems(raw);
  const problems = parsed.problems;
  if (problems.length) {
    process.stdout.write(
      `${path}: INVALID (${problems.length} problem${problems.length === 1 ? '' : 's'})\n`,
    );
    for (const p of problems) process.stdout.write(`  ${p.path}: ${p.message}\n`);
    return 1;
  }
  const doc = parsed.document!;
  process.stdout.write(
    `${path}: valid (schema ${doc.schemaVersion}: ${doc.assetTypes.length} asset types, ${doc.identifierTypes.length} identifier types, ${doc.fields.length} fields, ${doc.correlation.rules.length} correlation rules)\n`,
  );
  return 0;
}

function cmdValidateObservations(args: string[]): number {
  let schemaPath: string | undefined;
  let sourceId: string | undefined;
  let mode: 'snapshot' | 'patch' = 'snapshot';
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--schema') schemaPath = args[++i];
    else if (a === '--source') sourceId = args[++i] ?? sourceId;
    else if (a === '--mode') {
      const m = args[++i];
      if (m !== 'snapshot' && m !== 'patch') usage();
      mode = m;
    } else if (a.startsWith('-')) usage();
    else files.push(a);
  }
  if (!schemaPath || files.length === 0) usage();
  let schema;
  try {
    schema = compileSchema(parseConfigText(readText(schemaPath), schemaPath));
  } catch (err) {
    process.stdout.write(`${schemaPath}: ${(err as Error).message}\n`);
    return 1;
  }
  // Without --source, trust each envelope's own sourceId (a registration with no restrictions).
  const sourceFor = (item: unknown): SourceRegistration => ({
    sourceId:
      sourceId ??
      (typeof item === 'object' &&
      item !== null &&
      typeof (item as { sourceId?: unknown }).sourceId === 'string'
        ? (item as { sourceId: string }).sourceId
        : 'unknown'),
    enabled: true,
    defaultObservationMode: mode,
    allowedAssetTypes: [],
    allowedFields: [],
    // A local check has no registry; say so explicitly rather than pretending.
    registryVersion: 'local-cli',
  });
  // "Received" now, by this machine's clock: an observedAt more than 5 minutes ahead of it is
  // refused, as the API refuses one ahead of its own receipt time.
  const context = { receivedAt: new Date().toISOString(), schemaRevision: 'local-cli' };
  let failures = 0;
  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(readText(file));
    } catch (err) {
      process.stdout.write(`${file}: cannot parse JSON: ${(err as Error).message}\n`);
      failures++;
      continue;
    }
    const items = Array.isArray(raw) ? raw : [raw];
    items.forEach((item, idx) => {
      const label = items.length > 1 ? `${file}[${idx}]` : file;
      const result = validateObservation(schema, sourceFor(item), item, context);
      if (result.ok) {
        const o = result.observation!;
        process.stdout.write(
          `${label}: valid (${o.assetType}, ${o.identifiers.length} identifiers, ${Object.keys(o.attributes).length} attributes, ${o.observationMode})\n`,
        );
      } else {
        failures++;
        process.stdout.write(
          `${label}: INVALID (${result.problems.length} problem${result.problems.length === 1 ? '' : 's'})\n`,
        );
        for (const p of result.problems) process.stdout.write(`  ${p.path}: ${p.message}\n`);
      }
    });
  }
  return failures ? 1 : 0;
}

/** The schema file as the JSON body PUT /v1/schema takes. Invalid: the problems on stderr, exit 1. */
function cmdJson(args: string[]): number {
  const [path] = args;
  if (!path || args.length !== 1) usage();
  let raw: unknown;
  try {
    raw = parseConfigText(readText(path), path);
  } catch (err) {
    process.stderr.write(`${path}: cannot parse: ${(err as Error).message}\n`);
    return 1;
  }
  const { problems } = admissionProblems(raw);
  if (problems.length) {
    process.stderr.write(`${path}: INVALID\n`);
    for (const p of problems) process.stderr.write(`  ${p.path}: ${p.message}\n`);
    return 1;
  }
  process.stdout.write(JSON.stringify(raw) + '\n');
  return 0;
}

function cmdJsonSchema(args: string[]): number {
  const which =
    args[0] === '--observation' ? observationEnvelopeJsonSchema() : inventorySchemaJsonSchema();
  process.stdout.write(JSON.stringify(which, null, 2) + '\n');
  return 0;
}

const [command, ...rest] = process.argv.slice(2);
let code: number;
switch (command) {
  case 'validate':
    code = cmdValidate(rest);
    break;
  case 'validate-observations':
    code = cmdValidateObservations(rest);
    break;
  case 'json-schema':
    code = cmdJsonSchema(rest);
    break;
  case 'json':
    code = cmdJson(rest);
    break;
  default:
    usage();
}
process.exit(code);
