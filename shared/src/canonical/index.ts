/**
 * Canonical JSON: the JSON Canonicalization Scheme, RFC 8785 (ADR-0017 section 0).
 *
 * One value always encodes to the same bytes: object members sorted by their names' UTF-16 code
 * units, numbers in ECMAScript's shortest round-trip form, strings with JSON's minimal escaping,
 * no whitespace. Every digest and every byte comparison of an observation or decision uses this
 * encoder. An absent (undefined) member is omitted; it is never written as null.
 *
 * Refuses what RFC 8785 cannot represent: non-finite numbers, lone surrogates, and values that
 * are not JSON (functions, symbols, bigints, undefined array entries, non-plain objects).
 */
export class CanonicalJsonError extends Error {}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function encodeString(s: string, path: string): string {
  if (LONE_SURROGATE.test(s))
    throw new CanonicalJsonError(`${path}: string holds a lone surrogate`);
  // JSON.stringify escapes exactly what RFC 8785 requires: ", \, and the C0 controls, with the
  // short forms \b \t \n \f \r and lowercase \u00xx for the rest.
  return JSON.stringify(s);
}

function encode(value: unknown, path: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalJsonError(`${path}: number is not finite`);
      // ECMAScript Number-to-String, which RFC 8785 adopts; -0 becomes 0.
      return JSON.stringify(value);
    case 'string':
      return encodeString(value, path);
    case 'object': {
      if (Array.isArray(value)) {
        // Every index, so a hole in a sparse array is refused, not skipped.
        const parts: string[] = [];
        for (let i = 0; i < value.length; i++) {
          if (!(i in value) || value[i] === undefined)
            throw new CanonicalJsonError(`${path}[${i}]: missing or undefined`);
          parts.push(encode(value[i], `${path}[${i}]`));
        }
        return `[${parts.join(',')}]`;
      }
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null)
        throw new CanonicalJsonError(`${path}: not a plain object`);
      const record = value as Record<string, unknown>;
      // Default sort compares UTF-16 code units, which is RFC 8785's order.
      const names = Object.keys(record)
        .filter((k) => record[k] !== undefined)
        .sort();
      return `{${names
        .map((k) => `${encodeString(k, path)}:${encode(record[k], `${path}.${k}`)}`)
        .join(',')}}`;
    }
    default:
      throw new CanonicalJsonError(`${path}: ${typeof value} is not JSON`);
  }
}

/** The RFC 8785 encoding of a JSON value. */
export function canonicalJson(value: unknown): string {
  return encode(value, '$');
}
