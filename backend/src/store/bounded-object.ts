/**
 * A bounded, strictly decoded read of one evidence object (ADR-0017 section 1, ADR-0018 section
 * 6). Shared by the worker and the rebuild, so an archive object is read the same way wherever
 * it enters Muster.
 */
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { at, type EvidenceBucket } from './evidence-bucket.js';

/**
 * The largest evidence object read. An occurrence archive holds one observation of at most
 * 320 KB plus a few fields; a decision is far smaller. Anything bigger is not Muster's.
 */
export const MAX_OBJECT_BYTES = 1024 * 1024;

export type BoundedObject =
  { kind: 'found'; body: string } | { kind: 'missing' | 'invalid' | 'oversized' };

/**
 * The object's body, strictly decoded as UTF-8: `invalid` when it is not, `oversized` when it is
 * larger than MAX_OBJECT_BYTES (refused before it is read into memory), `missing` on 404. The
 * reader's role must be allowed to list the prefix, so a missing key answers 404, not 403; a 403
 * is a refusal, never proof of absence, so it propagates and the work is retried.
 */
export async function readBoundedObject(
  s3: S3Client,
  bucket: EvidenceBucket,
  key: string,
  /**
   * Bound the whole read, every attempt and the body included (the to-do sweep). The SDK keeps
   * its abort listener until the request closes, so this also covers a body that stalls after
   * the headers arrive, which `requestTimeout` does not.
   */
  timeoutMs?: number,
): Promise<BoundedObject> {
  try {
    const r = await s3.send(
      new GetObjectCommand({ ...at(bucket), Key: key }),
      timeoutMs === undefined ? {} : { abortSignal: AbortSignal.timeout(timeoutMs) },
    );
    if (r.ContentLength === undefined || r.ContentLength > MAX_OBJECT_BYTES) {
      (r.Body as { destroy?: () => void } | undefined)?.destroy?.();
      return { kind: 'oversized' };
    }
    const bytes = (await r.Body?.transformToByteArray()) ?? new Uint8Array();
    if (bytes.length > MAX_OBJECT_BYTES) return { kind: 'oversized' };
    try {
      return {
        kind: 'found',
        body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      };
    } catch {
      return { kind: 'invalid' };
    }
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return { kind: 'missing' };
    throw err;
  }
}
