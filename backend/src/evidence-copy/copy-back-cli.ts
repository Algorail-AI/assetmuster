/**
 * Copy evidence back from its copy (ADR-0020). Run by scripts/evidence-copy-back.sh:
 *
 *   tsx src/evidence-copy/copy-back-cli.ts --from <copy bucket> --from-region <region>
 *       --from-account <owner> --into <bucket> --into-region <region> --into-account <owner>
 *       [--concurrency <n>]
 *
 * Each bucket is used only if the named account owns it.
 *
 * Prints the report as JSON. Exit codes: 0 every file is in place and nothing needs a person,
 * 1 something does (the report says what), 2 usage.
 */
import {
  GetObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { basename } from 'node:path';
import { clean, copyBack, type CopyBackPorts } from './copy-back.js';

/** A bucket, and the account that must own it: any other owner is refused by S3 (403). */
export interface OwnedBucket {
  client: S3Client;
  bucket: string;
  owner: string;
}

export function s3CopyBackPorts(copy: OwnedBucket, target: OwnedBucket): CopyBackPorts {
  const from = { Bucket: copy.bucket, ExpectedBucketOwner: copy.owner };
  const into = { Bucket: target.bucket, ExpectedBucketOwner: target.owner };
  return {
    async listCopy(token) {
      const marker = token ? (JSON.parse(token) as { k: string; v: string }) : undefined;
      const r = await copy.client.send(
        new ListObjectVersionsCommand({
          ...from,
          ...(marker ? { KeyMarker: marker.k, VersionIdMarker: marker.v } : {}),
        }),
      );
      return {
        versions: (r.Versions ?? []).map((v) => ({
          key: v.Key!,
          versionId: v.VersionId!,
          etag: v.ETag ?? '',
          size: v.Size ?? 0,
          lastModified: v.LastModified!,
        })),
        ...(r.IsTruncated
          ? { next: JSON.stringify({ k: r.NextKeyMarker, v: r.NextVersionIdMarker }) }
          : {}),
      };
    },
    async readCopy(key, versionId) {
      const r = await copy.client.send(
        new GetObjectCommand({ ...from, Key: key, VersionId: versionId }),
      );
      return {
        body: await r.Body!.transformToByteArray(),
        ...(r.ContentType ? { contentType: r.ContentType } : {}),
      };
    },
    async writeTarget(key, body, contentType, sha256) {
      try {
        await target.client.send(
          new PutObjectCommand({
            ...into,
            Key: key,
            Body: body,
            ContentType: contentType,
            ChecksumSHA256: sha256,
            IfNoneMatch: '*',
          }),
        );
        return 'written';
      } catch (err) {
        const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e.name === 'PreconditionFailed' || e.$metadata?.httpStatusCode === 412) return 'exists';
        throw err;
      }
    },
    async readTarget(key) {
      const r = await target.client.send(new GetObjectCommand({ ...into, Key: key }));
      return r.Body!.transformToByteArray();
    },
    async listTarget(token) {
      const r = await target.client.send(
        new ListObjectsV2Command({ ...into, ContinuationToken: token }),
      );
      return {
        objects: (r.Contents ?? []).map((o) => ({ key: o.Key!, size: o.Size ?? 0 })),
        ...(r.IsTruncated && r.NextContinuationToken ? { next: r.NextContinuationToken } : {}),
      };
    },
  };
}

export async function main(argv: string[], print: (line: string) => void): Promise<number> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i]!, argv[i + 1]];
    if (!flag.startsWith('--') || value === undefined) return usage(print);
    args.set(flag.slice(2), value);
  }
  const from = args.get('from');
  const fromRegion = args.get('from-region');
  const into = args.get('into');
  const intoRegion = args.get('into-region');
  const fromAccount = args.get('from-account');
  const intoAccount = args.get('into-account');
  const concurrency = Number(args.get('concurrency') ?? '32');
  // Both owners are required: without them S3 would accept a same-named bucket in any account.
  const account = /^[0-9]{12}$/;
  if (
    !from ||
    !fromRegion ||
    !into ||
    !intoRegion ||
    fromAccount === undefined ||
    intoAccount === undefined ||
    !account.test(fromAccount) ||
    !account.test(intoAccount) ||
    !Number.isInteger(concurrency) ||
    concurrency < 1
  )
    return usage(print);
  if (from === into) {
    print('copy-back: --from and --into are the same bucket');
    return 2;
  }
  const report = await copyBack(
    s3CopyBackPorts(
      { client: new S3Client({ region: fromRegion }), bucket: from, owner: fromAccount },
      { client: new S3Client({ region: intoRegion }), bucket: into, owner: intoAccount },
    ),
    concurrency,
  );
  print(JSON.stringify(report));
  return clean(report) ? 0 : 1;
}

function usage(print: (line: string) => void): number {
  print(
    'usage: copy-back-cli.ts --from <bucket> --from-region <region> --from-account <id> --into <bucket> --into-region <region> --into-account <id> [--concurrency <n>]',
  );
  return 2;
}

/* v8 ignore start: process wiring */
if (basename(process.argv[1] ?? '') === 'copy-back-cli.ts') {
  main(process.argv.slice(2), console.log).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.log(`copy-back: ${(err as Error).name}: ${(err as Error).message}`);
      process.exit(1);
    },
  );
}
/* v8 ignore stop */
