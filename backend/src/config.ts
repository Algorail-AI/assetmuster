/** Runtime configuration for the Lambda functions, from environment variables set by CDK. */
import { DEFAULT_SWEEP_BUDGET, type SweepBudget } from './archive/sweep.js';
import { evidenceBucket, type EvidenceBucket } from './store/evidence-bucket.js';

export interface BackendConfig {
  observationsTable: string;
  controlTable: string;
  /** The live evidence bucket and the account that must own it. */
  evidenceBucket: EvidenceBucket;
  /** Collector user pool; only the admin function needs it, and it requires it there. */
  userPoolId?: string;
  /** People pool issuer URL (ADR-0016); only the admin function needs it, and it requires it there. */
  peopleIssuer?: string;
  /** App clients whose people-pool access tokens the admin routes accept. */
  peopleClientIds: string[];
  /** Maximum observations in one batch request. */
  maxBatchSize: number;
  /** Days an observation stays in DynamoDB before expiry (S3 archive is permanent). */
  observationHotDays: number;
  /** The deployment's name prefix; with `environment`, what its metrics are published under. */
  prefix: string;
  environment: string;
  /** Archive sweep budgets (ADR-0011 decision 4). */
  sweep: SweepBudget;
  /** Pause switches (ADR-0018 section 5): refuse submissions, or administration writes, with 503. */
  maintenance: { ingestion: boolean; configuration: boolean };
}

/** Every setting, required or not, comes from `env`: a caller that passes its own gets those. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): BackendConfig {
  const required = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`missing environment variable ${name}`);
    return v;
  };
  const num = (name: string, fallback: number) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0)
      throw new Error(`environment variable ${name} must be a positive integer`);
    return n;
  };
  return {
    observationsTable: required('MUSTER_OBSERVATIONS_TABLE'),
    controlTable: required('MUSTER_CONTROL_TABLE'),
    evidenceBucket: evidenceBucket(
      required('MUSTER_EVIDENCE_BUCKET'),
      required('MUSTER_EVIDENCE_BUCKET_OWNER'),
    ),
    ...(env.MUSTER_USER_POOL_ID ? { userPoolId: env.MUSTER_USER_POOL_ID } : {}),
    ...(env.MUSTER_PEOPLE_ISSUER ? { peopleIssuer: env.MUSTER_PEOPLE_ISSUER } : {}),
    peopleClientIds: (env.MUSTER_PEOPLE_CLIENT_IDS ?? '').split(',').filter(Boolean),
    maxBatchSize: num('MUSTER_MAX_BATCH_SIZE', 500),
    observationHotDays: num('MUSTER_OBSERVATION_HOT_DAYS', 400),
    prefix: env.MUSTER_PREFIX ?? 'unknown',
    environment: env.MUSTER_ENVIRONMENT ?? 'unknown',
    sweep: {
      ...DEFAULT_SWEEP_BUDGET,
      maxItems: num('MUSTER_SWEEP_MAX_ITEMS', DEFAULT_SWEEP_BUDGET.maxItems),
      timeBudgetMs:
        num('MUSTER_SWEEP_TIME_BUDGET_SECONDS', DEFAULT_SWEEP_BUDGET.timeBudgetMs / 1000) * 1000,
    },
    maintenance: {
      ingestion: env.MUSTER_MAINTENANCE_INGESTION === 'true',
      configuration: env.MUSTER_MAINTENANCE_CONFIGURATION === 'true',
    },
  };
}
