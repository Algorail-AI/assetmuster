/**
 * Per-type value checks for observation attributes. Each returns a problem
 * message or undefined. Inventory data is untrusted input (AGENTS.md rule 8):
 * these functions never throw on odd input and never interpret it.
 */
import { isIP } from 'node:net';
import type { FieldDefinition, FieldType } from '../schema/definition.js';
import { LIMITS } from '../schema/definition.js';

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DATETIME =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
// Deliberately simple: one @, no spaces, a dot in the domain. Exhaustive RFC 5322 is not the goal.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HOSTNAME_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isValidDate(v: string): boolean {
  if (!DATE.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}

export function isValidDateTime(v: string): boolean {
  return DATETIME.test(v) && !Number.isNaN(new Date(v).getTime());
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

export function serializedBytes(value: unknown): number {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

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
      return isValidDate(value) ? undefined : `'${clip(value)}' is not a valid date (YYYY-MM-DD)`;
    case 'datetime':
      if (typeof value !== 'string') return 'expected an RFC 3339 timestamp';
      return isValidDateTime(value)
        ? undefined
        : `'${clip(value)}' is not a valid RFC 3339 timestamp`;
    case 'email':
      if (typeof value !== 'string') return 'expected an email address';
      return EMAIL.test(value)
        ? lengthAndPattern(value, field)
        : `'${clip(value)}' is not an email address`;
    case 'uri':
      if (typeof value !== 'string') return 'expected a URI';
      return isValidUri(value) ? lengthAndPattern(value, field) : `'${clip(value)}' is not a URI`;
    case 'ipAddress':
      if (typeof value !== 'string') return 'expected an IP address';
      return isIP(value) ? undefined : `'${clip(value)}' is not an IPv4 or IPv6 address`;
    case 'hostname':
      if (typeof value !== 'string') return 'expected a hostname';
      return isValidHostname(value) ? undefined : `'${clip(value)}' is not a valid hostname`;
    case 'enum':
      if (typeof value !== 'string') return 'expected one of the allowed values';
      return field.allowedValues?.includes(value)
        ? undefined
        : `'${clip(value)}' is not one of: ${(field.allowedValues ?? []).slice(0, 10).join(', ')}${(field.allowedValues?.length ?? 0) > 10 ? ', ...' : ''}`;
    case 'artifact':
      return artifactProblem(value);
    case 'list':
    case 'object':
      return 'nested lists and objects are not supported inside a list';
  }
}

function artifactProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return 'expected an artifact reference object';
  const a = value as Record<string, unknown>;
  if (typeof a.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(a.sha256))
    return 'artifact.sha256 must be 64 hex characters';
  if (typeof a.mediaType !== 'string' || !a.mediaType.includes('/'))
    return 'artifact.mediaType must be a media type like application/json';
  if (typeof a.bytes !== 'number' || !Number.isInteger(a.bytes) || a.bytes < 0)
    return 'artifact.bytes must be a non-negative integer';
  if (a.kind !== undefined && typeof a.kind !== 'string') return 'artifact.kind must be a string';
  return undefined;
}

function lengthAndPattern(value: string, field: FieldDefinition): string | undefined {
  const v = field.validation;
  if (!v) return undefined;
  if (v.minLength !== undefined && value.length < v.minLength)
    return `shorter than minLength ${v.minLength}`;
  if (v.maxLength !== undefined && value.length > v.maxLength)
    return `longer than maxLength ${v.maxLength}`;
  if (v.pattern !== undefined && !new RegExp(v.pattern).test(value))
    return `does not match pattern ${v.pattern}`;
  return undefined;
}

function range(value: number, field: FieldDefinition): string | undefined {
  const v = field.validation;
  if (!v) return undefined;
  if (v.minimum !== undefined && value < v.minimum) return `below minimum ${v.minimum}`;
  if (v.maximum !== undefined && value > v.maximum) return `above maximum ${v.maximum}`;
  return undefined;
}

function clip(s: string): string {
  return s.length > 40 ? s.slice(0, 37) + '...' : s;
}

/**
 * Check one attribute value against its field definition. `null` is handled by
 * the caller (it means "the source asserts this is empty"); this receives real values.
 */
export function valueProblem(field: FieldDefinition, value: unknown): string | undefined {
  const bytes = serializedBytes(value);
  if (bytes > LIMITS.maxValueBytes) {
    return `value is ${bytes} bytes; the limit is ${LIMITS.maxValueBytes} (use an artifact for large content)`;
  }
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
