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
