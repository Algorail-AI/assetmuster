/**
 * Copy evidence back from its copy (ADR-0020). Run by scripts/evidence-copy-back.sh:
 *
 *   tsx src/evidence-copy/copy-back-cli.ts --from <copy bucket> --from-region <region>
 *       --into <bucket> --into-region <region> [--concurrency <n>]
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

export function s3CopyBackPorts(
  copy: S3Client,
  copyBucket: string,
  target: S3Client,
  targetBucket: string,
): CopyBackPorts {
  return {
    async listCopy(token) {
      const marker = token ? (JSON.parse(token) as { k: string; v: string }) : undefined;
      const r = await copy.send(
        new ListObjectVersionsCommand({
          Bucket: copyBucket,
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
      const r = await copy.send(
        new GetObjectCommand({ Bucket: copyBucket, Key: key, VersionId: versionId }),
      );
      return {
        body: await r.Body!.transformToByteArray(),
        ...(r.ContentType ? { contentType: r.ContentType } : {}),
      };
    },
    async writeTarget(key, body, contentType, sha256) {
      try {
        await target.send(
          new PutObjectCommand({
            Bucket: targetBucket,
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
      const r = await target.send(new GetObjectCommand({ Bucket: targetBucket, Key: key }));
      return r.Body!.transformToByteArray();
    },
    async listTarget(token) {
      const r = await target.send(
        new ListObjectsV2Command({ Bucket: targetBucket, ContinuationToken: token }),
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
  const concurrency = Number(args.get('concurrency') ?? '32');
  if (
    !from ||
    !fromRegion ||
    !into ||
    !intoRegion ||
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
      new S3Client({ region: fromRegion }),
      from,
      new S3Client({ region: intoRegion }),
      into,
    ),
    concurrency,
  );
  print(JSON.stringify(report));
  return clean(report) ? 0 : 1;
}

function usage(print: (line: string) => void): number {
  print(
    'usage: copy-back-cli.ts --from <bucket> --from-region <region> --into <bucket> --into-region <region> [--concurrency <n>]',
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
