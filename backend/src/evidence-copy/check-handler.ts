/**
 * Lambda entry point for the evidence copy checker (ADR-0020), run every hour by EventBridge.
 * Publishes `EvidenceCopyHealthy` (1 or 0) as CloudWatch embedded metric format, so the function
 * needs no PutMetricData permission, and returns the result (`make smoke` invokes it directly).
 */
import {
  GetBucketReplicationCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { INSTALLATION_DIMENSIONS, type Installation } from '../installation.js';
import { createLogger, type Logger } from '../logging.js';
import { at, evidenceBucket, type EvidenceBucket } from '../store/evidence-bucket.js';
import {
  checkCopy,
  type CopyCheckPorts,
  type CopyCheckResult,
  type CopyCheckTarget,
} from './check.js';

/** Must match infrastructure/lib/archive-stack.ts. */
export const EVIDENCE_COPY_METRIC_NAMESPACE = 'Muster/EvidenceCopy';
export const EVIDENCE_COPY_HEALTHY = 'EvidenceCopyHealthy';

export function emfLine(installation: Installation, healthy: boolean, now: number): string {
  return JSON.stringify({
    _aws: {
      Timestamp: now,
      CloudWatchMetrics: [
        {
          Namespace: EVIDENCE_COPY_METRIC_NAMESPACE,
          Dimensions: [INSTALLATION_DIMENSIONS],
          Metrics: [{ Name: EVIDENCE_COPY_HEALTHY, Unit: 'Count' }],
        },
      ],
    },
    Prefix: installation.prefix,
    Environment: installation.environment,
    [EVIDENCE_COPY_HEALTHY]: healthy ? 1 : 0,
  });
}

export function s3Ports(
  s3: S3Client,
  bucket: EvidenceBucket,
  now: () => number = Date.now,
): CopyCheckPorts {
  return {
    async replicationRules() {
      try {
        const r = await s3.send(new GetBucketReplicationCommand(at(bucket)));
        return (r.ReplicationConfiguration?.Rules ?? []) as never;
      } catch (err) {
        if ((err as { name?: string }).name === 'ReplicationConfigurationNotFoundError')
          return undefined;
        throw err;
      }
    },
    async list(prefix, token) {
      const r = await s3.send(
        new ListObjectsV2Command({ ...at(bucket), Prefix: prefix, ContinuationToken: token }),
      );
      return {
        objects: (r.Contents ?? [])
          .filter((o) => o.Key !== undefined && o.LastModified !== undefined)
          .map((o) => ({ key: o.Key!, lastModified: o.LastModified! })),
        ...(r.IsTruncated && r.NextContinuationToken ? { next: r.NextContinuationToken } : {}),
      };
    },
    async replicationStatus(key) {
      const r = await s3.send(new HeadObjectCommand({ ...at(bucket), Key: key }));
      return r.ReplicationStatus;
    },
    now,
    random: Math.random,
  };
}

export interface CheckDeps {
  ports: CopyCheckPorts;
  target: CopyCheckTarget;
  installation: Installation;
  write: (line: string) => void;
  log: Logger;
}

export function createHandler(deps: CheckDeps) {
  return async (): Promise<CopyCheckResult> => {
    let result: CopyCheckResult;
    try {
      result = await checkCopy(deps.ports, deps.target);
    } catch (err) {
      // A check that cannot run reports 0: a broken permission must not look like health.
      result = {
        healthy: false,
        problems: [`the check could not run: ${(err as Error).name ?? 'Error'}`],
        checked: 0,
        listed: 0,
        statuses: {},
      };
    }
    deps.write(emfLine(deps.installation, result.healthy, deps.ports.now()));
    if (result.healthy) deps.log.info('evidence copy healthy', { ...result });
    else deps.log.error('evidence copy not healthy', { ...result });
    return result;
  };
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

let cached: ReturnType<typeof createHandler> | undefined;
export const handler = async () => {
  cached ??= createHandler({
    ports: s3Ports(
      new S3Client({}),
      evidenceBucket(required('MUSTER_EVIDENCE_BUCKET'), required('MUSTER_EVIDENCE_BUCKET_OWNER')),
    ),
    target: {
      ruleId: required('MUSTER_COPY_RULE_ID'),
      destinationArn: required('MUSTER_COPY_BUCKET_ARN'),
    },
    installation: {
      prefix: required('MUSTER_PREFIX'),
      environment: required('MUSTER_ENVIRONMENT'),
    },
    write: (l) => process.stdout.write(l + '\n'),
    log: createLogger({ service: 'evidence-copy-check' }),
  });
  return cached();
};
