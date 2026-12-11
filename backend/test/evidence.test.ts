import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { canonicalJson, type NormalizedObservation } from '@muster/shared';
import { describe, expect, it } from 'vitest';
import { S3EvidenceStore } from '../src/store/evidence.js';
import { evidenceBucket } from '../src/store/evidence-bucket.js';

const B = evidenceBucket('b', '111111111111');

/** A stand-in for the S3 client that records each command and can be scripted to fail. */
function stubS3(fail?: () => unknown) {
  const sent: PutObjectCommand[] = [];
  const s3 = {
    async send(cmd: PutObjectCommand) {
      sent.push(cmd);
      if (fail) throw fail();
      return {};
    },
  };
  return { s3: s3 as unknown as S3Client, sent };
}

const preconditionFailed = () =>
  Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
    name: 'PreconditionFailed',
    $metadata: { httpStatusCode: 412 },
  });

const observation = {
  sourceId: 'example-cmdb',
  observationId: 'a/../b',
  receivedAt: '2026-10-01T14:28:32.839Z',
} as unknown as NormalizedObservation;
const occurrence = {
  observation,
  instance: '01JABCDEFGHJKMNPQRSTVWXYZ0',
  receivedAt: '2026-10-01T14:28:32.839Z',
  hotUntil: 1_794_061_712,
};

describe('S3EvidenceStore', () => {
  it('writes raw request bytes write-once under a dated key', async () => {
    const { s3, sent } = stubS3();
    const body = Buffer.from('{"x":1}');
    await new S3EvidenceStore(s3, evidenceBucket('evidence-bucket', '111111111111')).putRaw(
      'example-cmdb',
      '2026-10-01T14:28:32.839Z',
      'req-1',
      body,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input).toMatchObject({
      Bucket: 'evidence-bucket',
      ExpectedBucketOwner: '111111111111',
      Key: 'raw/example-cmdb/2026/10/01/req-1.json',
      Body: body,
      ContentType: 'application/json',
      IfNoneMatch: '*',
    });
  });

  it('fails the request when the raw key already exists (request ids never collide legitimately)', async () => {
    const { s3 } = stubS3(preconditionFailed);
    await expect(
      new S3EvidenceStore(s3, B).putRaw('s', '2026-10-01T00:00:00.000Z', 'r', Buffer.from('')),
    ).rejects.toThrow(/pre-conditions/);
  });

  it('archives an occurrence write-once as a canonical version-2 object, "/" unable to add path segments', async () => {
    const { s3, sent } = stubS3();
    await new S3EvidenceStore(s3, B).putOccurrence(occurrence);
    expect(sent[0]!.input.Key).toBe(
      'observations/2026-10-01/example-cmdb/a%2F..%2Fb/01JABCDEFGHJKMNPQRSTVWXYZ0.json',
    );
    expect(sent[0]!.input.IfNoneMatch).toBe('*');
    expect(sent[0]!.input).toMatchObject({ Bucket: 'b', ExpectedBucketOwner: '111111111111' });
    const body = sent[0]!.input.Body as string;
    expect(JSON.parse(body)).toEqual({ format: 2, ...occurrence });
    // Canonical: members sorted, no whitespace, so equal content is equal bytes.
    expect(body).toBe(canonicalJson({ format: 2, ...occurrence }));
    expect(body.startsWith('{"format":2,"hotUntil":1794061712,"instance":')).toBe(true);
  });

  it('treats an existing archive copy as success (by error name or by HTTP 412)', async () => {
    await expect(
      new S3EvidenceStore(stubS3(preconditionFailed).s3, B).putOccurrence(occurrence),
    ).resolves.toBeUndefined();
    const bare412 = () =>
      Object.assign(new Error('precondition'), { $metadata: { httpStatusCode: 412 } });
    await expect(
      new S3EvidenceStore(stubS3(bare412).s3, B).putOccurrence(occurrence),
    ).resolves.toBeUndefined();
  });

  it('surfaces any other archive failure', async () => {
    const denied = () => Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
    await expect(
      new S3EvidenceStore(stubS3(denied).s3, B).putOccurrence(occurrence),
    ).rejects.toThrow('Access Denied');
  });
});
