/** Runtime configuration for the Lambda functions, from environment variables set by CDK. */
export interface BackendConfig {
  observationsTable: string;
  controlTable: string;
  evidenceBucket: string;
  processingQueueUrl: string;
  userPoolId: string;
  /** Maximum observations in one batch request. */
  maxBatchSize: number;
  /** Days an observation stays in DynamoDB before expiry (S3 archive is permanent). */
  observationHotDays: number;
  environment: string;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BackendConfig {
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
    evidenceBucket: required('MUSTER_EVIDENCE_BUCKET'),
    processingQueueUrl: required('MUSTER_PROCESSING_QUEUE_URL'),
    userPoolId: required('MUSTER_USER_POOL_ID'),
    maxBatchSize: num('MUSTER_MAX_BATCH_SIZE', 500),
    observationHotDays: num('MUSTER_OBSERVATION_HOT_DAYS', 400),
    environment: env.MUSTER_ENVIRONMENT ?? 'unknown',
  };
}
