/**
 * Conservative estimate of a DynamoDB item's size, following the published rules
 * (attribute names in UTF-8, strings in UTF-8, numbers by digit count, 1 byte for booleans
 * and null, 3 bytes per map or list plus 1 per element). JSON byte counts are not a bound:
 * a nested empty list or a one-digit number costs more in DynamoDB than in JSON. Numbers
 * are counted at one byte per digit plus one, above the documented "digits / 2 + 1".
 */
export function estimateItemBytes(item: Record<string, unknown>): number {
  let total = 0;
  for (const [name, value] of Object.entries(item)) {
    if (value === undefined) continue;
    total += Buffer.byteLength(name, 'utf8') + valueBytes(value);
  }
  return total;
}

function valueBytes(value: unknown): number {
  if (value === null || typeof value === 'boolean') return 1;
  if (typeof value === 'number') return String(value).replace(/[^0-9]/g, '').length + 1;
  if (typeof value === 'bigint') return String(value).length + 1;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value.byteLength;
  if (Array.isArray(value)) {
    let n = 3;
    for (const v of value) n += 1 + valueBytes(v);
    return n;
  }
  if (typeof value === 'object') {
    let n = 3;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      n += 1 + Buffer.byteLength(k, 'utf8') + valueBytes(v);
    }
    return n;
  }
  return 0; // functions and symbols are not marshalled
}
