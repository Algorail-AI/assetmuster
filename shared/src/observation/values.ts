/**
 * Per-type value checks for observation attributes. Each returns a problem
 * message or undefined. Inventory data is untrusted input (AGENTS.md rule 8):
 * these functions never throw on odd input and never interpret it.
 */
import { isIP } from 'node:net';
import { normalize } from '../normalize/index.js';
import { matcherFor } from '../pattern/index.js';
import type { FieldDefinition, FieldType, Normalization } from '../schema/definition.js';
import { LIMITS } from '../schema/definition.js';
import { artifactReferenceSchema } from './envelope.js';
import { fixedIssueMessage } from './issues.js';

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DATETIME =
  /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(\.\d{1,9})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const HOSTNAME_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/** Maximum nesting depth of an attribute value (lists and objects). */
export const MAX_NESTING_DEPTH = 8;

export function isValidDate(v: string): boolean {
  if (!DATE.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}

/** RFC 3339 with a real calendar date whose UTC equivalent still has a four-digit year. */
export function isValidDateTime(v: string): boolean {
  const m = DATETIME.exec(v);
  if (!m) return false;
  if (!isValidDate(m[1]!)) return false;
  const d = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[6]}`);
  if (Number.isNaN(d.getTime())) return false;
  const year = d.getUTCFullYear();
  return year >= 1 && year <= 9999;
}

/**
 * Convert a valid RFC 3339 timestamp to the canonical stored form: UTC with a
 * fixed nine-digit fraction (`2026-09-07T13:31:20.000100000Z`). Fixed width keeps
 * the strings sortable as bytes, which the storage keys rely on, while preserving
 * every digit of precision the source supplied.
 */
export function toUtcTimestamp(v: string): string {
  const m = DATETIME.exec(v);
  if (!m) return v;
  const fraction = (m[5] ?? '.').slice(1).padEnd(9, '0');
  const whole = `${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[6]}`;
  const d = new Date(whole);
  if (Number.isNaN(d.getTime())) return v;
  const iso = d.toISOString();
  if (!/^\d{4}-/.test(iso)) return v; // expanded-year form: caller has already rejected it
  return iso.slice(0, 19) + '.' + fraction + 'Z';
}

/**
 * An email address: one `@` with something before it, a dot inside the part after it, and no
 * whitespace. This is the rule of the regular expression /^[^\s@]+@[^\s@]+\.[^\s@]+$/, checked
 * in linear time. That expression backtracks: its time grows with the square of the input's
 * length. Values are capped at LIMITS.maxValueBytes first, so it was never slow here, but the
 * check should not depend on the cap. Deliberately simple: exhaustive RFC 5322 is not the goal.
 */
export function isValidEmail(v: string): boolean {
  const at = v.indexOf('@');
  if (at < 1 || v.includes('@', at + 1) || /\s/.test(v)) return false;
  const dot = v.indexOf('.', at + 2);
  return dot !== -1 && dot < v.length - 1;
}

export function isValidHostname(v: string): boolean {
  if (v.length === 0 || v.length > 253) return false;
  const name = v.endsWith('.') ? v.slice(0, -1) : v;
  return name.split('.').every((label) => HOSTNAME_LABEL.test(label));
}

export function isValidUri(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol.length > 1;
  } catch {
    return false;
  }
}

export function isValidMac(v: string): boolean {
  return MAC.test(v);
}

/** Size of a value as it would be stored: JSON-serialized bytes (strings included, with their quotes). */
export function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

/**
 * DynamoDB's own number range: magnitude below 1e126 and, unless zero, at least 1e-130. Still
 * the rule for values already stored and for compiling a stored schema revision; what is
 * admitted now must also be exact (isStorableNumber, in numbers.ts).
 */
export function numberProblem(n: number): string | undefined {
  if (!Number.isFinite(n)) return 'number is not finite';
  const mag = Math.abs(n);
  if (mag >= 1e126) return 'number is too large to store (magnitude must be below 1e126)';
  if (mag !== 0 && mag < 1e-130)
    return 'number is too small to store (magnitude must be at least 1e-130)';
  return undefined;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** The problem for an object key in FORBIDDEN_KEYS. */
export const FORBIDDEN_KEY_MESSAGE =
  'object keys __proto__, constructor and prototype are not allowed';

/**
 * Walk a value as JSON data: refuse cycles, excessive nesting, non-plain objects
 * (Sets, Dates, class instances), keys that could confuse a prototype, and, unless
 * `checkNumbers` is false, numbers outside what JSON and DynamoDB can hold. Everything that
 * passes serializes to exactly what was validated. Returns a problem message or undefined.
 */
/** A lone surrogate: half of a UTF-16 pair with no partner. Paired halves never match in `u` mode. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/**
 * Text must be well-formed Unicode. A lone surrogate has no UTF-8 encoding, so the stored and
 * archived copies of an observation could not be guaranteed to hold the same text (ADR-0011
 * compares them before an observation may expire).
 */
function stringProblem(value: string): string | undefined {
  return LONE_SURROGATE.test(value) ? 'text contains an unpaired UTF-16 surrogate' : undefined;
}

export function nestingProblem(
  value: unknown,
  depth = 0,
  seen: Set<object> = new Set(),
  limit: number = MAX_NESTING_DEPTH,
  checkNumbers = true,
): string | undefined {
  if (typeof value === 'number') return checkNumbers ? numberProblem(value) : undefined;
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    return `unsupported value type ${typeof value}`;
  }
  if (typeof value === 'string') return stringProblem(value);
  if (typeof value !== 'object' || value === null) return undefined;
  if (seen.has(value)) return 'value contains a cycle';
  if (depth >= limit) return `value is nested deeper than ${limit} levels`;
  if (!Array.isArray(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return 'objects must be plain key/value maps';
    for (const key of Object.keys(value)) {
      // Fixed text: the key is the caller's, and is never repeated.
      if (FORBIDDEN_KEYS.has(key)) return FORBIDDEN_KEY_MESSAGE;
      const p = stringProblem(key);
      if (p) return `object key: ${p}`;
    }
  }
  seen.add(value);
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  for (const child of children) {
    const p = nestingProblem(child, depth + 1, seen, limit, checkNumbers);
    if (p) return p;
  }
  seen.delete(value);
  return undefined;
}

/*
 * Every refusal names the rule a value broke, never the rule's settings (allowed values, a
 * pattern, a length or numeric bound) and never the value itself, raw or normalized: a field's
 * settings are hidden from a reader below its sensitivity (ADR-0012), and a collector that could
 * read them back from errors, or see how its text was normalized, would learn them anyway. The
 * same messages reach the processing and restore paths, so no value reaches their logs either.
 * Limits that apply to every field (1 KB per value, 100 list entries) stay in the message.
 */
function scalarProblem(
  type: FieldType,
  value: unknown,
  field: FieldDefinition,
): string | undefined {
  switch (type) {
    case 'string':
      if (typeof value !== 'string') return 'expected a string';
      return lengthAndPattern(value, field);
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'expected a finite number';
      return range(value, field);
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return 'expected an integer';
      return range(value, field);
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'expected true or false';
    case 'date':
      if (typeof value !== 'string') return 'expected a date string YYYY-MM-DD';
      return isValidDate(value) ? undefined : 'is not a valid date (YYYY-MM-DD)';
    case 'datetime':
      if (typeof value !== 'string') return 'expected an RFC 3339 timestamp';
      return isValidDateTime(value) ? undefined : 'is not a valid RFC 3339 timestamp';
    case 'email':
      if (typeof value !== 'string') return 'expected an email address';
      return isValidEmail(value) ? lengthAndPattern(value, field) : 'is not an email address';
    case 'uri':
      if (typeof value !== 'string') return 'expected a URI';
      return isValidUri(value) ? lengthAndPattern(value, field) : 'is not a URI';
    case 'ipAddress':
      if (typeof value !== 'string') return 'expected an IP address';
      return isIP(value) ? undefined : 'is not an IPv4 or IPv6 address';
    case 'hostname':
      if (typeof value !== 'string') return 'expected a hostname';
      return isValidHostname(value) ? undefined : 'is not a valid hostname';
    case 'enum':
      if (typeof value !== 'string') return 'expected one of the allowed values';
      return field.allowedValues?.includes(value) ? undefined : 'is not one of the allowed values';
    case 'artifact':
      return artifactProblem(value);
    case 'list':
    case 'object':
      return 'nested lists and objects are not supported inside a list';
  }
}

/**
 * The first problem with an artifact reference, as fixed text (issues.ts): the reference is a
 * strict object with no keyed members, so its path holds only its own member names, and an
 * unknown member is reported at `artifact` without its name.
 */
function artifactProblem(value: unknown): string | undefined {
  const r = artifactReferenceSchema.safeParse(value, { reportInput: true });
  if (r.success) return undefined;
  const issue = r.error.issues[0];
  if (!issue) return 'artifact: is not a valid artifact reference';
  const where = issue.path.length ? `artifact.${issue.path.map(String).join('.')}: ` : 'artifact: ';
  return where + fixedIssueMessage(issue);
}

function lengthAndPattern(value: string, field: FieldDefinition): string | undefined {
  const v = field.validation;
  if (!v) return undefined;
  if (v.minLength !== undefined && value.length < v.minLength)
    return "is shorter than the field's minimum length";
  if (v.maxLength !== undefined && value.length > v.maxLength)
    return "is longer than the field's maximum length";
  // Matched by Muster's own linear-time engine, never by RegExp (see shared/src/pattern).
  if (v.pattern !== undefined && !matcherFor(v.pattern).test(value))
    return "does not match the field's pattern";
  return undefined;
}

function range(value: number, field: FieldDefinition): string | undefined {
  const v = field.validation;
  if (!v) return undefined;
  if (v.minimum !== undefined && value < v.minimum) return "is below the field's minimum";
  if (v.maximum !== undefined && value > v.maximum) return "is above the field's maximum";
  return undefined;
}

/** A value over the per-value limit. Its size is not repeated: after normalization it would show how the value was normalized. */
const TOO_LARGE = `value is more than ${LIMITS.maxValueBytes} bytes serialized (use an artifact for large content)`;

/**
 * Check one attribute value against its field definition. `null` is handled by
 * the caller (it means "the source asserts this is empty"); this receives real values.
 * Callers run nestingProblem() first on anything that may be deeply nested.
 */
export function valueProblem(field: FieldDefinition, value: unknown): string | undefined {
  const nesting = nestingProblem(value);
  if (nesting) return nesting;
  if (serializedBytes(value) > LIMITS.maxValueBytes) return TOO_LARGE;
  switch (field.type) {
    case 'list': {
      if (!Array.isArray(value)) return 'expected a list';
      if (value.length > LIMITS.maxListEntries)
        return `list has ${value.length} entries; the limit is ${LIMITS.maxListEntries}`;
      for (let i = 0; i < value.length; i++) {
        const p = scalarProblem(field.items ?? 'string', value[i], field);
        if (p) return `entry ${i}: ${p}`;
      }
      return undefined;
    }
    case 'object':
      if (typeof value !== 'object' || value === null || Array.isArray(value))
        return 'expected an object';
      return undefined;
    default:
      return scalarProblem(field.type, value, field);
  }
}

/** Normalize one scalar as it will be stored, by its declared type and the field's rule. */
export function normalizeScalar(type: FieldType, rule: Normalization, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  switch (type) {
    case 'datetime':
      return toUtcTimestamp(value);
    case 'hostname':
      return normalize('hostname', value);
    case 'ipAddress':
      return normalize('ip', value);
    case 'enum':
    case 'string':
    case 'email':
    case 'uri':
      return normalize(rule, value);
    default:
      return value;
  }
}

/** The stored form of an accepted attribute value: normalized per the field's type and rule. */
export function normalizeValue(field: FieldDefinition, value: unknown): unknown {
  if (field.type === 'list' && Array.isArray(value)) {
    return value.map((entry) =>
      normalizeScalar(field.items ?? 'string', field.normalization, entry),
    );
  }
  return normalizeScalar(field.type, field.normalization, value);
}

/**
 * The one path for turning a reported (or default) value into what Muster stores.
 * Checks nesting and size on the raw value, normalizes, then validates and re-measures
 * the normalized result (normalization can grow a string), and applies the index cap
 * when the field is searchable or sortable. Returns the stored value or a problem.
 */
export function storedValue(
  field: FieldDefinition,
  raw: unknown,
): { stored?: unknown; problem?: string } {
  const nesting = nestingProblem(raw);
  if (nesting) return { problem: nesting };
  if (serializedBytes(raw) > LIMITS.maxValueBytes) return { problem: TOO_LARGE };
  // Dates must be valid AS REPORTED: normalizing first would turn Feb 30 into Mar 2.
  const calendarType = field.type === 'list' ? field.items : field.type;
  if (calendarType === 'date' || calendarType === 'datetime') {
    const rawProblem = valueProblem(field, raw);
    if (rawProblem) return { problem: rawProblem };
  }
  const stored = normalizeValue(field, raw);
  const storedBytes = serializedBytes(stored);
  if (storedBytes > LIMITS.maxValueBytes) {
    return {
      problem: `value is more than ${LIMITS.maxValueBytes} bytes serialized after normalization`,
    };
  }
  const problem = valueProblem(field, stored);
  if (problem) return { problem };
  if (field.searchable || field.sortable) {
    const indexBytes = typeof stored === 'string' ? Buffer.byteLength(stored, 'utf8') : storedBytes;
    if (indexBytes > LIMITS.maxIndexableValueBytes) {
      return {
        problem: `indexed field values are limited to ${LIMITS.maxIndexableValueBytes} bytes after normalization`,
      };
    }
  }
  return { stored };
}
