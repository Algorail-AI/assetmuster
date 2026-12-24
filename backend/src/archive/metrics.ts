/**
 * Archiver metrics as CloudWatch embedded metric format: a structured log line that CloudWatch
 * turns into metrics, so the function needs no PutMetricData permission. Each metric is one
 * overall total per deployment, with no per-shard dimension (ADR-0011: per-shard metrics would
 * cost 16 times as much; per-shard detail goes to logs).
 */
import { INSTALLATION_DIMENSIONS, type Installation } from '../installation.js';

export const ARCHIVE_METRIC_NAMESPACE = 'Muster/Archive';

export const ArchiveMetric = {
  pendingCount: 'PendingCount',
  oldestPendingAgeSeconds: 'OldestPendingAgeSeconds',
  confirmations: 'Confirmations',
  contentMismatches: 'ContentMismatches',
  failures: 'Failures',
  /** Emitted once per sweep run; the value is the number of shards whose pass completed. */
  sweepHeartbeat: 'SweepHeartbeat',
} as const;

export type ArchiveMetricName = (typeof ArchiveMetric)[keyof typeof ArchiveMetric];

const UNITS: Record<ArchiveMetricName, string> = {
  PendingCount: 'Count',
  OldestPendingAgeSeconds: 'Seconds',
  Confirmations: 'Count',
  ContentMismatches: 'Count',
  Failures: 'Count',
  SweepHeartbeat: 'Count',
};

export type MetricsWriter = (values: Partial<Record<ArchiveMetricName, number>>) => void;

export function emfWriter(
  installation: Installation,
  write: (line: string) => void = (l) => process.stdout.write(l + '\n'),
  now: () => number = Date.now,
): MetricsWriter {
  return (values) => {
    const names = Object.keys(values) as ArchiveMetricName[];
    if (names.length === 0) return;
    write(
      JSON.stringify({
        _aws: {
          Timestamp: now(),
          CloudWatchMetrics: [
            {
              Namespace: ARCHIVE_METRIC_NAMESPACE,
              Dimensions: [INSTALLATION_DIMENSIONS],
              Metrics: names.map((Name) => ({ Name, Unit: UNITS[Name] })),
            },
          ],
        },
        Prefix: installation.prefix,
        Environment: installation.environment,
        ...values,
      }),
    );
  };
}
