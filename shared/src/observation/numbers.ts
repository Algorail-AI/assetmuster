/**
 * Which numbers Muster admits: those it can store exactly. No imports, so the envelope and the
 * value checks can both use it.
 */

/** The smallest magnitude, other than zero, DynamoDB stores. */
export const MIN_STORED_MAGNITUDE = 1e-130;

/**
 * True when a number, as parsed, can be stored exactly: zero, or a magnitude from 1e-130 to
 * 9,007,199,254,740,991 (2^53 - 1). Past that, the storage library refuses a number rather
 * than store it inexactly, so larger integers (64-bit ids, for example) are sent as strings.
 * A literal such as `1e-400` has already parsed as zero, and is stored as zero.
 *
 * An admission rule only: it applies to what is newly submitted (observations, schema documents
 * being activated or checked, source registrations), never to anything already stored, which
 * keeps the rule it was accepted under.
 */
export function isStorableNumber(n: number): boolean {
  if (!Number.isFinite(n)) return false;
  const mag = Math.abs(n);
  return mag === 0 || (mag >= MIN_STORED_MAGNITUDE && mag <= Number.MAX_SAFE_INTEGER);
}

/** The refusal for a number isStorableNumber refuses: the rule and its global limits, never the value. */
export const UNSTORABLE_NUMBER_MESSAGE =
  'number cannot be stored exactly: use zero or a magnitude from 1e-130 to 9,007,199,254,740,991 (send larger integers as strings)';

/**
 * The first number in `value`, at any depth, that cannot be stored exactly: its refusal, or
 * undefined. Iterative and cycle-safe, so it is safe on any value; numbers only, so a caller
 * still checks the value's shape and its field's rules.
 */
export function unstorableNumberProblem(value: unknown): string | undefined {
  const stack: unknown[] = [value];
  const seen = new Set<object>();
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === 'number') {
      if (!isStorableNumber(v)) return UNSTORABLE_NUMBER_MESSAGE;
    } else if (typeof v === 'object' && v !== null && !seen.has(v)) {
      seen.add(v);
      for (const child of Array.isArray(v) ? v : Object.values(v as Record<string, unknown>))
        stack.push(child);
    }
  }
  return undefined;
}
