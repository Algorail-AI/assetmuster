/**
 * Fixed text for what the schema library (zod) reports about an observation's shape.
 *
 * Its own messages can repeat what the caller sent: an unknown member's name ("Unrecognized key:
 * ..."), and a record key that is not a well-formed name sits in the issue's path. A collector's
 * problems never carry its own text (data-model.md 3.1), so each issue becomes a fixed message
 * chosen by its kind, and the caller (validate.ts) decides the path. Parse with
 * `{ reportInput: true }`: the input is looked at, never repeated, to tell `1e400` (which parses
 * as Infinity) from a value of the wrong type.
 */
import type { z } from 'zod';
import { MEDIA_TYPE_FORMAT_MESSAGE, SHA256_FORMAT_MESSAGE } from './envelope.js';
import { UNSTORABLE_NUMBER_MESSAGE } from './numbers.js';

type Issue = z.core.$ZodIssue;

/** Messages Muster's own schemas set, which name a rule and never a value: kept as they are. */
const OWN_MESSAGES = new Set([
  UNSTORABLE_NUMBER_MESSAGE,
  SHA256_FORMAT_MESSAGE,
  MEDIA_TYPE_FORMAT_MESSAGE,
]);

/** What the library calls each type it expected, as a message says it. */
const EXPECTED: Record<string, string> = {
  string: 'a string',
  number: 'a number',
  int: 'an integer',
  boolean: 'true or false',
  object: 'an object',
  record: 'an object',
  array: 'a list',
};

/**
 * True for the library's refusal of Infinity or -Infinity where it expected a number (an integer
 * too: the library calls that a number as well): what a literal such as `1e400` parses to. Where
 * it expected something else, a string say, no number would do, so the ordinary wrong-type
 * message stands. Needs the issue's input (`reportInput`).
 */
export function isNonFiniteNumberIssue(issue: Issue): boolean {
  return (
    issue.code === 'invalid_type' &&
    issue.expected === 'number' &&
    typeof issue.input === 'number' &&
    !Number.isFinite(issue.input)
  );
}

/** The problem for a key of `attributes` or `identifiers` that is not a well-formed name. */
export const MALFORMED_KEY_MESSAGE = 'has a key that is not a well-formed name';

/** A bound from Muster's own schema (never the caller's), as text. */
function bound(n: number | bigint): string {
  return String(n);
}

/**
 * The fixed message for one issue: what kind of rule was broken, never the caller's text. Bounds
 * in it are the envelope's own, which apply to every observation.
 */
export function fixedIssueMessage(issue: Issue): string {
  if (isNonFiniteNumberIssue(issue)) return UNSTORABLE_NUMBER_MESSAGE;
  switch (issue.code) {
    case 'invalid_type': {
      const expected = EXPECTED[issue.expected];
      return expected ? `expected ${expected}` : 'is not of the expected type';
    }
    case 'unrecognized_keys':
      // The members are not named: their names are the caller's text.
      return 'has a member that is not part of the format';
    case 'invalid_key':
      return MALFORMED_KEY_MESSAGE;
    case 'invalid_value':
      return 'is not one of the allowed values';
    case 'invalid_format':
      return OWN_MESSAGES.has(issue.message) ? issue.message : 'is not in the required format';
    case 'too_big':
      if (issue.origin === 'string') return `is longer than ${bound(issue.maximum)} characters`;
      if (issue.origin === 'array') return `has more than ${bound(issue.maximum)} entries`;
      if (issue.origin === 'number')
        return issue.inclusive === false
          ? `must be less than ${bound(issue.maximum)}`
          : `must be at most ${bound(issue.maximum)}`;
      return 'is too large';
    case 'too_small':
      if (issue.origin === 'string')
        return Number(issue.minimum) === 1
          ? 'is empty'
          : `is shorter than ${bound(issue.minimum)} characters`;
      if (issue.origin === 'array') return `has fewer than ${bound(issue.minimum)} entries`;
      if (issue.origin === 'number')
        return issue.inclusive === false
          ? `must be more than ${bound(issue.minimum)}`
          : `must be at least ${bound(issue.minimum)}`;
      return 'is too small';
    case 'custom':
      return OWN_MESSAGES.has(issue.message) ? issue.message : 'is not valid';
    default:
      return 'is not valid';
  }
}
