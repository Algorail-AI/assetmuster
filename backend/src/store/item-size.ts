/** DynamoDB's limit on one item: 400 KB, attribute names and values together. */
export const MAX_ITEM_BYTES = 400 * 1024;

/**
 * An upper bound on an item's size as DynamoDB counts it, used to admit a new observation
 * (ingest/service.ts). It never under-counts AWS's documented rules: a number is counted as its
 * decimal text plus 2 bytes (DynamoDB stores about one byte per two significant digits, plus one,
 * and a byte more for a negative one); a name or string as its UTF-8 length; null or a boolean as
 * 1 byte; a list or map as 3 bytes plus 1 byte per element. Generous by design, so an item a
 * little under the limit by DynamoDB's own count can be refused, never one over it admitted.
 * Separate from estimateItemBytes below, which processing and the rebuild use, and which this
 * leaves as it is. Iterative, so an arbitrarily deep value cannot exhaust the call stack.
 */
export function admissionItemBytes(item: Record<string, unknown>): number {
  let total = 0;
  const stack: unknown[] = [];
  for (const [name, value] of Object.entries(item)) {
    if (value === undefined) continue; // not written (removeUndefinedValues)
    total += Buffer.byteLength(name, 'utf8');
    stack.push(value);
  }
  while (stack.length) {
    const value = stack.pop();
    if (value === null || typeof value === 'boolean') total += 1;
    else if (typeof value === 'number' || typeof value === 'bigint')
      total += String(value).length + 2;
    else if (typeof value === 'string') total += Buffer.byteLength(value, 'utf8');
    else if (Buffer.isBuffer(value) || value instanceof Uint8Array) total += value.byteLength;
    else if (Array.isArray(value)) {
      total += 3 + value.length;
      for (const v of value) stack.push(v);
    } else if (typeof value === 'object') {
      total += 3;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) continue;
        total += 1 + Buffer.byteLength(k, 'utf8');
        stack.push(v);
      }
    }
  }
  return total;
}

/**
 * Conservative estimate of a DynamoDB item's size, following the published rules
 * (attribute names in UTF-8, strings in UTF-8, numbers by digit count, 1 byte for booleans
 * and null, 3 bytes per map or list plus 1 per element). JSON byte counts are not a bound:
 * a nested empty list or a one-digit number costs more in DynamoDB than in JSON. Numbers
 * are counted at one byte per digit plus one, above the documented "digits / 2 + 1".
 * Iterative, so an arbitrarily deep value cannot exhaust the call stack.
 */
export function estimateItemBytes(item: Record<string, unknown>): number {
  let total = 0;
  const stack: unknown[] = [];
  for (const [name, value] of Object.entries(item)) {
    if (value === undefined) continue;
    total += Buffer.byteLength(name, 'utf8');
    stack.push(value);
  }
  while (stack.length) {
    const value = stack.pop();
    if (value === null || typeof value === 'boolean') total += 1;
    else if (typeof value === 'number') total += String(value).replace(/[^0-9]/g, '').length + 1;
    else if (typeof value === 'bigint') total += String(value).length + 1;
    else if (typeof value === 'string') total += Buffer.byteLength(value, 'utf8');
    else if (Buffer.isBuffer(value) || value instanceof Uint8Array) total += value.byteLength;
    else if (Array.isArray(value)) {
      total += 3 + value.length;
      for (const v of value) stack.push(v);
    } else if (typeof value === 'object') {
      total += 3;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) continue;
        total += 1 + Buffer.byteLength(k, 'utf8');
        stack.push(v);
      }
    }
    // functions and symbols are not marshalled and count nothing
  }
  return total;
}
