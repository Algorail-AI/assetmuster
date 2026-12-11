/** S3-backed EvidenceStore: raw request bytes and version-2 occurrence objects, write-once. */
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { evidenceKeys } from '../keys.js';
import { at, type EvidenceBucket } from './evidence-bucket.js';
import { occurrenceArchiveBody } from '../occurrence.js';
import type {
  ArchiveEvidence,
  ArchiveRead,
  ArchiveWrite,
  EvidenceStore,
  Occurrence,
} from './types.js';

export class S3EvidenceStore implements EvidenceStore {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: EvidenceBucket,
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
        ...at(this.bucket),
        Key: evidenceKeys.raw(sourceId, receivedAt, requestId),
        Body: body,
        ContentType: 'application/json',
        IfNoneMatch: '*',
      }),
    );
  }

  async putOccurrence(occurrence: Occurrence): Promise<void> {
    const { observation, instance, receivedAt } = occurrence;
    await this.s3
      .send(
        new PutObjectCommand({
          ...at(this.bucket),
          Key: evidenceKeys.occurrence(
            observation.sourceId,
            receivedAt,
            observation.observationId,
            instance,
          ),
          Body: occurrenceArchiveBody(occurrence),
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

function statusOf(err: unknown): { name?: string; status?: number } {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return { name: e.name, status: e.$metadata?.httpStatusCode };
}

/**
 * The archiver's S3 access (ADR-0011): read an archived observation, and write one only when it
 * is absent. Unlike the ingest path, a 412 is reported, not swallowed: the caller must read and
 * compare before treating the archive as confirmed.
 */
export class S3ArchiveEvidence implements ArchiveEvidence {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: EvidenceBucket,
  ) {}

  async readObservation(objectKey: string): Promise<ArchiveRead> {
    try {
      const r = await this.s3.send(new GetObjectCommand({ ...at(this.bucket), Key: objectKey }));
      const bytes = (await r.Body?.transformToByteArray()) ?? new Uint8Array();
      // Strict decoding, so the string comparison the archiver makes is a byte comparison:
      // malformed UTF-8 is refused instead of being replaced with U+FFFD, and a byte-order mark
      // is kept rather than silently dropped.
      try {
        return {
          kind: 'found',
          body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
        };
      } catch {
        return { kind: 'found', body: '', malformed: true };
      }
    } catch (err) {
      const { name, status } = statusOf(err);
      if (name === 'NoSuchKey' || name === 'NotFound' || status === 404) return { kind: 'missing' };
      if (name === 'AccessDenied' || status === 403) return { kind: 'forbidden' };
      throw err;
    }
  }

  async writeObservationOnce(objectKey: string, body: string): Promise<ArchiveWrite> {
    try {
      await this.s3.send(
        new PutObjectCommand({
          ...at(this.bucket),
          Key: objectKey,
          Body: body,
          ContentType: 'application/json',
          IfNoneMatch: '*',
        }),
      );
      return 'written';
    } catch (err) {
      const { name, status } = statusOf(err);
      if (name === 'PreconditionFailed' || status === 412) return 'exists';
      if (name === 'ConditionalRequestConflict' || status === 409) return 'conflict';
      if (name === 'AccessDenied' || status === 403) return 'forbidden';
      throw err;
    }
  }
}
