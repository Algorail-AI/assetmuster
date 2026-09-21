/** S3-backed EvidenceStore: raw request bytes and normalized observations, write-once. */
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { NormalizedObservation } from '@muster/shared';
import { evidenceKeys } from '../keys.js';
import type { EvidenceStore } from './types.js';

export class S3EvidenceStore implements EvidenceStore {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
  ) {}

  async putRaw(
    sourceId: string,
    receivedAt: string,
    requestId: string,
    body: Buffer,
  ): Promise<void> {
    // The request id is platform-generated, so a collision here means something is wrong:
    // fail the request rather than accept observations whose raw bytes were not kept.
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: evidenceKeys.raw(sourceId, receivedAt, requestId),
        Body: body,
        ContentType: 'application/json',
        IfNoneMatch: '*',
      }),
    );
  }

  async putObservation(observation: NormalizedObservation): Promise<void> {
    await this.s3
      .send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: evidenceKeys.observation(
            observation.sourceId,
            observation.receivedAt,
            observation.observationId,
          ),
          Body: JSON.stringify(observation),
          ContentType: 'application/json',
          IfNoneMatch: '*',
        }),
      )
      .catch(ignorePreconditionFailed);
  }
}

/** Archived observations are write-once and idempotent: a second write of the same key is a no-op, never an overwrite. */
function ignorePreconditionFailed(err: unknown): void {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  if (e.name === 'PreconditionFailed' || e.$metadata?.httpStatusCode === 412) return;
  throw err;
}
