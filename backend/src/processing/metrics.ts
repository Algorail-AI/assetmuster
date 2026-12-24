/**
 * Processing metrics as CloudWatch embedded metric format (ADR-0017 section 12): a log line that
 * CloudWatch turns into metrics, one total per deployment per name. The worker, the three
 * processing sweeps (to-do, decision archive, projection) and the re-merge pass emit these.
 */
import { INSTALLATION_DIMENSIONS, type Installation } from '../installation.js';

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
  /** One per completed re-merge run: the pass's heartbeat (ADR-0017 section 7). */
  remergeRuns: 'RemergeRuns',
  /** Seconds since a full re-merge pass last found every asset current under its rules. */
  remergeBacklogAgeSeconds: 'RemergeBacklogAgeSeconds',
  /** One per completed to-do sweep run: the sweep's heartbeat (ADR-0017 section 12). */
  todoSweepRuns: 'TodoSweepRuns',
  /** Age of the oldest to-do in any shard, stuck ones included; 0 when there is none. */
  oldestTodoAgeSeconds: 'OldestTodoAgeSeconds',
  /** One per completed decision-archive sweep run: its heartbeat (ADR-0017 section 12). */
  decisionArchiveSweepRuns: 'DecisionArchiveSweepRuns',
  /** Time since the commit of the oldest decision not yet copied to S3; 0 when there is none. */
  oldestUnarchivedDecisionAgeSeconds: 'OldestUnarchivedDecisionAgeSeconds',
  /** One per completed projection sweep run: its heartbeat (ADR-0017 section 12). */
  projectionSweepRuns: 'ProjectionSweepRuns',
  /** Time since the oldest out-of-date asset became out of date; 0 when there is none. */
  oldestProjectPendingAgeSeconds: 'OldestProjectPendingAgeSeconds',
} as const;

export type ProcessingMetricName = (typeof ProcessingMetric)[keyof typeof ProcessingMetric];
export type ProcessingMetrics = Partial<Record<ProcessingMetricName, number>>;
export type ProcessingMetricsWriter = (values: ProcessingMetrics) => void;

/** Add one metric to a running tally. */
export function count(tally: ProcessingMetrics, name: ProcessingMetricName, by = 1): void {
  tally[name] = (tally[name] ?? 0) + by;
}

export function processingEmfWriter(
  installation: Installation,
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
              Dimensions: [INSTALLATION_DIMENSIONS],
              Metrics: names.map((Name) => ({
                Name,
                Unit: Name.endsWith('Seconds') ? 'Seconds' : 'Count',
              })),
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
