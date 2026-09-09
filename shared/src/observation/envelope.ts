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

export const OBSERVATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;

/** One artifact contract for both the envelope's `artifacts` list and `artifact`-typed attributes. */
export const artifactReferenceSchema = z
  .object({
    kind: z.string().min(1).max(80).optional(),
    uri: z.string().min(1).max(1024).optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex characters'),
    mediaType: z
      .string()
      .regex(
        /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i,
        'mediaType must look like application/json',
      ),
    bytes: z.number().int().min(0),
  })
  .strict();
export type ArtifactReference = z.infer<typeof artifactReferenceSchema>;

export const observationEnvelopeSchema = z
  .object({
    sourceId: z.string().max(MAX_NAME_LENGTH).regex(SOURCE_ID_PATTERN),
    collectorId: z.string().max(MAX_NAME_LENGTH).regex(SOURCE_ID_PATTERN).optional(),
    observationId: z.string().regex(OBSERVATION_ID_PATTERN),
    observedAt: z.string().max(40),
    assetType: z.string().regex(KEBAB_PATTERN),
    observationMode: z.enum(['snapshot', 'patch']).optional(),
    scope: z.array(z.string().regex(NAME_PATTERN)).max(5000).optional(),
    identifiers: z.record(z.string().regex(KEBAB_PATTERN), z.string().min(1).max(1024)).default({}),
    attributes: z.record(z.string().regex(NAME_PATTERN), z.unknown()).default({}),
    artifacts: z.array(artifactReferenceSchema).max(100).optional(),
  })
  .strict();

export type ObservationEnvelope = z.infer<typeof observationEnvelopeSchema>;
export type ObservationEnvelopeInput = z.input<typeof observationEnvelopeSchema>;

export function observationEnvelopeJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(observationEnvelopeSchema, {
    io: 'input',
    target: 'draft-2020-12',
  }) as Record<string, unknown>;
}
