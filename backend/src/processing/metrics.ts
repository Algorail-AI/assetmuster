/**
 * Processing metrics as CloudWatch embedded metric format (ADR-0017 section 12): a log line that
 * CloudWatch turns into metrics, one total per deployment per name. This batch emits the series
 * its worker produces; the sweeps' series arrive with the sweeps.
 */
export const PROCESSING_METRIC_NAMESPACE = 'Muster/Processing';

export const ProcessingMetric = {
  resolvedNew: 'ResolvedNew',
  resolvedMatched: 'ResolvedMatched',
  resolvedParked: 'ResolvedParked',
  parkedSourceLimit: 'ParkedSourceLimit',
  retries: 'Retries',
  failures: 'Failures',
  archiveMismatches: 'ArchiveMismatches',
  validationFailures: 'ValidationFailures',
  missingMarkers: 'MissingMarkers',
  corruption: 'Corruption',
  blockedMerges: 'BlockedMerges',
} as const;

export type ProcessingMetricName = (typeof ProcessingMetric)[keyof typeof ProcessingMetric];
export type ProcessingMetrics = Partial<Record<ProcessingMetricName, number>>;
export type ProcessingMetricsWriter = (values: ProcessingMetrics) => void;

/** Add one metric to a running tally. */
export function count(tally: ProcessingMetrics, name: ProcessingMetricName, by = 1): void {
  tally[name] = (tally[name] ?? 0) + by;
}

export function processingEmfWriter(
  environment: string,
  write: (line: string) => void = (l) => process.stdout.write(l + '\n'),
  now: () => number = Date.now,
): ProcessingMetricsWriter {
  return (values) => {
    const names = Object.keys(values) as ProcessingMetricName[];
    if (names.length === 0) return;
    write(
      JSON.stringify({
        _aws: {
          Timestamp: now(),
          CloudWatchMetrics: [
            {
              Namespace: PROCESSING_METRIC_NAMESPACE,
              Dimensions: [['Environment']],
              Metrics: names.map((Name) => ({ Name, Unit: 'Count' })),
            },
          ],
        },
        Environment: environment,
        ...values,
      }),
    );
  };
}
