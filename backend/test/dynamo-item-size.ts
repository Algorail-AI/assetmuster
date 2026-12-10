/**
 * A reference for tests: an item's size as DynamoDB counts it, from AWS's documented rules
 * ("Item sizes and formats" in the DynamoDB developer guide), written independently of the code
 * under test and kept simple on purpose.
 *
 * - A string, or an attribute or map key name: its UTF-8 bytes.
 * - A number: about one byte per two significant digits, plus one. Counted here as DynamoDB lays
 *   the digits out, in pairs either side of the decimal point (so 5.5 takes two pairs, not one),
 *   plus a byte for a negative number's terminator, which the documented approximation leaves
 *   out. Either way at least the documented figure.
 * - Null or a boolean: 1 byte.
 * - A list or a map: 3 bytes, plus 1 byte per element, plus its elements (and a map's keys).
 *
 * Numbers are sent as JavaScript writes them (the document client sends `String(n)`).
 */
export function referenceItemBytes(item: Record<string, unknown>): number {
  let total = 0;
  for (const [name, value] of Object.entries(item)) {
    if (value === undefined) continue;
    total += utf8(name) + referenceValueBytes(value);
  }
  return total;
}

function referenceValueBytes(value: unknown): number {
  if (value === null || typeof value === 'boolean') return 1;
  if (typeof value === 'string') return utf8(value);
  if (typeof value === 'number') return referenceNumberBytes(value);
  if (Array.isArray(value)) {
    let size = 3;
    for (const v of value) size += 1 + referenceValueBytes(v);
    return size;
  }
  if (typeof value === 'object') {
    let size = 3;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      size += 1 + utf8(k) + referenceValueBytes(v);
    }
    return size;
  }
  throw new Error(`no size rule for a ${typeof value}`);
}

/** One number: an exponent byte, its digit pairs, and a terminator when negative. */
export function referenceNumberBytes(n: number): number {
  const text = String(n);
  const negative = text.startsWith('-');
  const [mantissa = '', exponent = '0'] = text.replace('-', '').split('e');
  const [whole = '', fraction = ''] = mantissa.split('.');
  let digits = whole + fraction;
  // Where the decimal point falls, counted in digits from the left of `digits`.
  let point = whole.length + Number(exponent);
  const leading = digits.length - digits.replace(/^0+/, '').length;
  digits = digits.slice(leading).replace(/0+$/, '');
  point -= leading;
  if (digits === '') return 2; // zero: never smaller than one pair and the exponent
  // Pairs are aligned on the decimal point: an odd number of digits before it starts a pair.
  if (((point % 2) + 2) % 2 === 1) digits = `0${digits}`;
  return 1 + Math.ceil(digits.length / 2) + (negative ? 1 : 0);
}

function utf8(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}
