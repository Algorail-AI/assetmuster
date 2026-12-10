/**
 * The observation envelope (data-model.md 3.1). Structural shape only; semantic
 * checks against a schema are in validate.ts.
 */
import { z } from 'zod';
import {
  KEBAB_PATTERN,
  MAX_NAME_LENGTH,
  NAME_PATTERN,
  SOURCE_ID_PATTERN,
} from '../schema/definition.js';
import { isStorableNumber, UNSTORABLE_NUMBER_MESSAGE } from './numbers.js';

export const OBSERVATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;

/** How far ahead of the request's receipt an observation may be dated (clock skew). */
export const MAX_OBSERVED_AHEAD_SECONDS = 5 * 60;

/** The refusal of an artifact's `sha256`. One of Muster's own fixed messages (issues.ts). */
export const SHA256_FORMAT_MESSAGE = 'sha256 must be 64 lowercase hex characters';
/** The refusal of an artifact's `mediaType`. One of Muster's own fixed messages (issues.ts). */
export const MEDIA_TYPE_FORMAT_MESSAGE = 'mediaType must look like application/json';

/** One artifact contract for both the envelope's `artifacts` list and `artifact`-typed attributes. */
export const artifactReferenceSchema = z
  .object({
    kind: z.string().min(1).max(80).optional(),
    uri: z.string().min(1).max(1024).optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, SHA256_FORMAT_MESSAGE),
    mediaType: z
      .string()
      .regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i, MEDIA_TYPE_FORMAT_MESSAGE),
    // The storable-number check runs first and alone, so an unstorable count is refused as
    // that. It admits nothing new: a whole number from 0 up to 2^53 - 1 is all `int` accepts,
    // so stored references, which the processing paths check against this same contract, read
    // as before.
    bytes: z
      .number()
      .refine(isStorableNumber, { message: UNSTORABLE_NUMBER_MESSAGE, abort: true })
      .int()
      .min(0),
  })
  .strict();
export type ArtifactReference = z.infer<typeof artifactReferenceSchema>;

export const observationEnvelopeSchema = z
  .object({
    sourceId: z.string().max(MAX_NAME_LENGTH).regex(SOURCE_ID_PATTERN),
    collectorId: z.string().max(MAX_NAME_LENGTH).regex(SOURCE_ID_PATTERN).optional(),
    observationId: z.string().regex(OBSERVATION_ID_PATTERN),
    observedAt: z
      .string()
      .max(40)
      .describe(
        'When the collector saw the data: an RFC 3339 timestamp with a time zone and a real calendar date, at most 5 minutes after the request is received (no lower bound). Kept to the nanosecond, in UTC.',
      ),
    assetType: z.string().regex(KEBAB_PATTERN),
    observationMode: z.enum(['snapshot', 'patch']).optional(),
    scope: z.array(z.string().regex(NAME_PATTERN)).max(5000).optional(),
    identifiers: z.record(z.string().regex(KEBAB_PATTERN), z.string().min(1).max(1024)).default({}),
    attributes: z.record(z.string().regex(NAME_PATTERN), z.unknown()).default({}),
    artifacts: z.array(artifactReferenceSchema).max(100).optional(),
  })
  .strict();

/**
 * The envelope with the members whose meaning depends on the asset type (attributes,
 * identifiers and scope) present but not yet looked at. The validator checks this, and the asset
 * type, before it parses those members, so that after an unknown or refused asset type nothing
 * about them is reported. Still strict: an unknown member is refused here.
 */
export const observationHeaderSchema = observationEnvelopeSchema.extend({
  scope: z.unknown().optional(),
  identifiers: z.unknown().optional(),
  attributes: z.unknown().optional(),
});

export type ObservationEnvelope = z.infer<typeof observationEnvelopeSchema>;
export type ObservationEnvelopeInput = z.input<typeof observationEnvelopeSchema>;

export function observationEnvelopeJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(observationEnvelopeSchema, {
    io: 'input',
    target: 'draft-2020-12',
  }) as Record<string, unknown>;
}
