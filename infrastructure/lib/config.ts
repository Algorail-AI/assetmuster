import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Deployment configuration for one Muster environment.
 *
 * Loaded from a JSON file named by the MUSTER_CONFIG environment variable or the
 * `config` CDK context value. Real files live outside version control
 * (infrastructure/config/*.json is gitignored); dev.example.json documents the shape.
 */
export interface DeploymentConfig {
  /** Environment name used in resource names and tags: dev, test, staging, prod, or any label. */
  environment: string;
  /** Prefix for every named resource so several deployments can share an account. */
  namePrefix: string;
  /** Target account. Optional: falls back to the CDK CLI's current credentials. */
  account?: string;
  /** Target region. Optional: falls back to the CDK CLI's configured region. */
  region?: string;
  /** What happens to stateful resources when the stack is deleted. Production should retain. */
  removalPolicy: 'retain' | 'destroy';
  /**
   * Prefix of the Cognito hosted domain that serves the collector token endpoint. Unique per
   * region across all AWS accounts; override when `<namePrefix>-<environment>-auth` is taken.
   * Lowercase letters, digits, and hyphens; may not contain "aws", "amazon", or "cognito".
   */
  collectorAuthDomainPrefix?: string;
  /** Use FIPS-validated AWS SDK endpoints in the functions (required in some GovCloud deployments). */
  fipsEndpoints: boolean;
  /** Reserved concurrent executions for the ingest function (bounds collector load and cost). */
  ingestConcurrency: number;
  encryption: {
    /** Create a customer-managed KMS key with rotation and use it for every store. */
    customerManagedKey: boolean;
  };
  retention: {
    /** Days an observation stays in DynamoDB before expiry. The S3 archive is permanent. */
    observationHotDays: number;
    /** Days before raw request payloads move to the cold storage tier. */
    rawArchiveAfterDays: number;
    /** Days an audit event stays in DynamoDB. */
    auditHotDays: number;
    /** Days a generated export file stays available. */
    exportExpiryDays: number;
  };
  backups: {
    pointInTimeRecovery: boolean;
  };
  logging: {
    retentionDays: number;
  };
  /** The archiver (ADR-0011): confirms each observation's S3 copy before it may expire. */
  archive: {
    /** Minutes between sweep runs, 5 to 60. The heartbeat alarm assumes at least one an hour. */
    sweepIntervalMinutes: number;
    /** Most pending observations one sweep run attempts, split evenly across the 16 shards. */
    sweepMaxItems: number;
    /** Minutes one sweep run may spend confirming, 1 to 12 (inside Lambda's 15-minute limit). */
    sweepTimeBudgetMinutes: number;
    /**
     * Deploy the one-time legacy conversion function and its temporary role. Turn on for the
     * upgrade, run scripts/convert-legacy-observations.sh, then turn off and redeploy.
     */
    legacyConversion: boolean;
  };
}

const NAME_PREFIX = /^[a-z][a-z0-9-]{1,19}$/;
const ENVIRONMENT = /^[a-z][a-z0-9-]{1,15}$/;

function fail(message: string): never {
  throw new Error(`Muster deployment config: ${message}`);
}

function requireNumber(value: unknown, name: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    fail(`${name} must be an integer >= ${min}`);
  }
  return value;
}

function requireRange(value: unknown, name: string, min: number, max: number): number {
  const n = requireNumber(value, name, min);
  if (n > max) fail(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') fail(`${name} must be true or false`);
  return value;
}

/** Validate an untyped object into a DeploymentConfig, failing loudly on anything off. */
export function parseConfig(raw: unknown): DeploymentConfig {
  if (typeof raw !== 'object' || raw === null) fail('must be a JSON object');
  const r = raw as Record<string, unknown>;

  if (typeof r.environment !== 'string' || !ENVIRONMENT.test(r.environment)) {
    fail('environment must match ' + ENVIRONMENT.source);
  }
  if (typeof r.namePrefix !== 'string' || !NAME_PREFIX.test(r.namePrefix)) {
    fail('namePrefix must match ' + NAME_PREFIX.source);
  }
  if (r.removalPolicy !== 'retain' && r.removalPolicy !== 'destroy') {
    fail("removalPolicy must be 'retain' or 'destroy'");
  }
  if (r.account !== undefined && !/^[0-9]{12}$/.test(String(r.account))) {
    fail('account must be a 12-digit string when present');
  }
  if (
    r.region !== undefined &&
    !/^[a-z]{2}(-gov)?(-iso[a-z]?)?-[a-z]+-[0-9]$/.test(String(r.region))
  ) {
    fail('region does not look like an AWS region name');
  }

  if (r.collectorAuthDomainPrefix !== undefined) {
    const v = String(r.collectorAuthDomainPrefix);
    if (!/^[a-z0-9](-?[a-z0-9]){0,62}$/.test(v) || /aws|amazon|cognito/.test(v)) {
      fail(
        'collectorAuthDomainPrefix must be 1-63 lowercase letters, digits, or hyphens and may not contain aws, amazon, or cognito',
      );
    }
  }
  const enc = (r.encryption ?? {}) as Record<string, unknown>;
  const ret = (r.retention ?? {}) as Record<string, unknown>;
  const bak = (r.backups ?? {}) as Record<string, unknown>;
  const log = (r.logging ?? {}) as Record<string, unknown>;
  const arc = (r.archive ?? {}) as Record<string, unknown>;
  const opt = <T>(v: unknown, fallback: T, check: (v: unknown) => T): T =>
    v === undefined ? fallback : check(v);

  const config: DeploymentConfig = {
    environment: r.environment,
    namePrefix: r.namePrefix,
    removalPolicy: r.removalPolicy,
    encryption: {
      customerManagedKey: requireBoolean(enc.customerManagedKey, 'encryption.customerManagedKey'),
    },
    fipsEndpoints:
      r.fipsEndpoints === undefined ? false : requireBoolean(r.fipsEndpoints, 'fipsEndpoints'),
    ingestConcurrency:
      r.ingestConcurrency === undefined
        ? 20
        : requireNumber(r.ingestConcurrency, 'ingestConcurrency', 1),
    retention: {
      observationHotDays: requireNumber(ret.observationHotDays, 'retention.observationHotDays', 1),
      rawArchiveAfterDays: requireNumber(
        ret.rawArchiveAfterDays,
        'retention.rawArchiveAfterDays',
        0,
      ),
      auditHotDays: requireNumber(ret.auditHotDays, 'retention.auditHotDays', 1),
      exportExpiryDays: requireNumber(ret.exportExpiryDays, 'retention.exportExpiryDays', 1),
    },
    backups: {
      pointInTimeRecovery: requireBoolean(bak.pointInTimeRecovery, 'backups.pointInTimeRecovery'),
    },
    logging: { retentionDays: requireNumber(log.retentionDays, 'logging.retentionDays', 1) },
    archive: {
      sweepIntervalMinutes: opt(arc.sweepIntervalMinutes, 60, (v) =>
        requireRange(v, 'archive.sweepIntervalMinutes', 5, 60),
      ),
      sweepMaxItems: opt(arc.sweepMaxItems, 5000, (v) =>
        requireRange(v, 'archive.sweepMaxItems', 1, 100_000),
      ),
      sweepTimeBudgetMinutes: opt(arc.sweepTimeBudgetMinutes, 10, (v) =>
        requireRange(v, 'archive.sweepTimeBudgetMinutes', 1, 12),
      ),
      legacyConversion: opt(arc.legacyConversion, false, (v) =>
        requireBoolean(v, 'archive.legacyConversion'),
      ),
    },
  };
  // A run is its confirmation budget plus up to two minutes measuring the backlog, plus slack.
  // Runs should not overlap. Overlap is safe (every step is idempotent) but wastes work.
  if (config.archive.sweepTimeBudgetMinutes + 3 > config.archive.sweepIntervalMinutes) {
    fail(
      'archive.sweepTimeBudgetMinutes plus 3 minutes (backlog measurement and slack) must not exceed archive.sweepIntervalMinutes',
    );
  }
  if (r.account !== undefined) config.account = String(r.account);
  if (r.region !== undefined) config.region = String(r.region);
  if (r.collectorAuthDomainPrefix !== undefined)
    config.collectorAuthDomainPrefix = String(r.collectorAuthDomainPrefix);
  return config;
}

/** Load and validate the config file at `path` (relative paths resolve from the CDK app directory). */
export function loadConfig(path: string): DeploymentConfig {
  let text: string;
  try {
    text = readFileSync(resolve(path), 'utf8');
  } catch (err) {
    fail(`cannot read ${path}: ${(err as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    fail(`${path} is not valid JSON: ${(err as Error).message}`);
  }
  return parseConfig(raw);
}
