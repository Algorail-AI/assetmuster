import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RegionInfo } from 'aws-cdk-lib/region-info';
import { clearanceFromSetting, type ClearanceMap } from '@muster/shared';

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
  /**
   * Prefix of the Cognito hosted domain that serves people's managed login (ADR-0016). Same
   * rules as collectorAuthDomainPrefix; the default is `<namePrefix>-<environment>-signin`.
   */
  peopleAuthDomainPrefix?: string;
  /**
   * The repository whose main branch may deploy this configuration, as its git remote address
   * (https://, ssh://, git@ form, or a local path; no ? or # part). Read by scripts/deploy.sh, which deploys a
   * configuration other than a disposable dev or test one only from a commit on that main
   * (INV-DEP1). The CDK app itself does not use it.
   */
  deployRepository?: string;
  /** The web interface's addresses (ADR-0016). Empty lists mean no browser can sign in or call the API. */
  web: {
    /** Origins allowed to call the API from a browser (CORS), such as https://muster.example.com. */
    allowedOrigins: string[];
    /** Where managed login may return after sign-in. Sign-in is unavailable while this is empty. */
    callbackUrls: string[];
    /** Where managed login may return after sign-out. */
    logoutUrls: string[];
    /**
     * Host the web interface in this account: a private S3 bucket behind a CloudFront
     * distribution, with the built files and a generated config.json. Off by default. Only in
     * the commercial AWS partition; elsewhere hosting is refused: serve frontend/dist from your
     * own web server instead. After the first deployment, add the
     * distribution's address (stack output WebUrl) to allowedOrigins, callbackUrls and
     * logoutUrls, and deploy again: sign-in and the API accept a browser only from listed
     * addresses (ADR-0016).
     */
    hosting: boolean;
  };
  adminApi: {
    /**
     * Also serve the administration routes under /iam/v1 with IAM authorization, for automation
     * and break-glass access. Defaults to true so existing deployments keep working; a new
     * production installation should turn it off unless automation or recovery needs it.
     */
    iamRoutes: boolean;
    /**
     * Create the smoke test's admin sign-in client. Only for environment dev or test with
     * removalPolicy destroy.
     */
    testSignIn: boolean;
  };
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
  inventory: {
    /**
     * Which inventory table is live: `<prefix>-<env>-inventory-g<generation>`. A rebuild fills a
     * fresh generation and switches to it (ADR-0017 section 13). Starts at 1.
     */
    tableGeneration: number;
    /**
     * Earlier generations whose tables are kept after a rebuild switched away from them, until
     * the operator has verified the result. Removing one deletes its table when removalPolicy is
     * destroy.
     */
    retainedGenerations: number[];
  };
  /**
   * Which observations table is live: generation 1 is `<prefix>-<env>-observations`, a later one
   * `<prefix>-<env>-observations-g<generation>`. Only an evidence restore fills a fresh generation
   * (ADR-0018 section 2); switching to an empty one loses every hot observation and to-do.
   */
  observations: TableGenerations;
  /**
   * Which control table is live: generation 1 is `<prefix>-<env>-control`, a later one
   * `<prefix>-<env>-control-g<generation>`. Only an evidence restore fills a fresh generation
   * (ADR-0018 section 3); switching to an empty one loses every source, schema and collector.
   */
  control: TableGenerations;
  /**
   * Pause switches (ADR-0018 section 5). Reads keep working. Callers get `503` with
   * `Retry-After` and try again later, as they do for any `503`.
   */
  maintenance: {
    /** Refuse observation submissions. */
    ingestion: boolean;
    /** Refuse every administration write: sources, collectors and the schema. */
    configuration: boolean;
  };
  processing: {
    /**
     * Deploy the processing pipeline (ADR-0017): the worker that turns observations into assets.
     * Off by default. It was allowed only in environment `dev` until the release checks (the
     * sweeps, the change log, the evidence copy and field clearance, #74 to #78) were built; the
     * release batch (#87) lifted that, so any environment may turn it on.
     */
    enabled: boolean;
    /**
     * Quiesce the pipeline without removing it (ADR-0017 section 13, step 1): the stream
     * consumer's event source mapping is disabled and its reserved concurrency set to zero.
     * Ingestion and the archiver keep running; to-dos wait. Required while a rebuild is enabled.
     */
    paused: boolean;
  };
  /** The repair rebuild (ADR-0017 section 13). Its function and role exist only while enabled. */
  rebuild: {
    /** Deploy the rebuild function, its role, and the target table. Requires processing.paused. */
    enabled: boolean;
    /** The fresh inventory generation the rebuild fills. Must differ from every existing one. */
    targetGeneration?: number;
    /** scripts/rebuild.sh asks for confirmation when its estimate is above this many dollars. */
    confirmAboveUsd: number;
    /**
     * Shards the rebuild runs as, concurrently (ADR-0018 section 8): 1 to 256, default 32. The
     * runner reserves this much Lambda concurrency while it exists; the account must keep at
     * least 100 unreserved.
     */
    shards: number;
    /**
     * `repair` (the default) regenerates the inventory from intact tables; `restore` is an
     * evidence restore after losing tables (ADR-0018 section 5), with `restore` set.
     */
    mode: 'repair' | 'restore';
    /** An evidence restore's stage and fresh generations. Only with mode `restore`. */
    restore?: RestoreConfig;
  };
  /** The archiver (ADR-0011): confirms each observation's S3 copy before it may expire. */
  archive: {
    /** Minutes between sweep runs, 5 to 60. The heartbeat alarm assumes at least one an hour. */
    sweepIntervalMinutes: number;
    /** Most pending observations one sweep run attempts, split evenly across the 16 shards. */
    sweepMaxItems: number;
    /** Minutes one sweep run may spend confirming, 1 to 12 (inside Lambda's 15-minute limit). */
    sweepTimeBudgetMinutes: number;
  };
  /**
   * Each role's ceiling: the highest field sensitivity (`internal`, `confidential` or
   * `restricted`) it may read (ADR-0012). The API masks anything above the caller's ceiling. A
   * role left out keeps its default: administrator and auditor `restricted`, steward
   * `confidential`, operator and reader `internal`. The IAM routes get the administrator's.
   */
  clearance: ClearanceMap;
  /** Alarm thresholds that depend on the deployment's size, and where alarms are sent. */
  alarms: {
    /**
     * Read units the live inventory table may use in any 60 minutes before the read-use alarm
     * fires, 10,000 to 1,000,000,000. The default, 500,000, is about 6 cents of reads.
     */
    inventoryReadUnitsPerHour: number;
    /**
     * An SNS topic that every Muster alarm sends its ALARM and OK changes to (#93). The operator's
     * own topic, in the deployment's region and encrypted with a customer managed key that
     * CloudWatch may use (docs/operations/deployment.md, Alarm notifications). Unset: alarms
     * notify no one.
     */
    topicArn?: string;
  };
  /**
   * A copy of the evidence bucket in a second bucket, kept by S3 replication (ADR-0020). Absent
   * (or `enabled: false`): no copy.
   */
  evidenceCopy?: EvidenceCopyConfig;
}

/**
 * Where the evidence copy lives and how long each copy is locked (ADR-0020). Every field is
 * resolved: the defaults are filled in when the configuration is parsed.
 */
export interface EvidenceCopyConfig {
  /** The copy bucket's account. Default: the deployment's. */
  account: string;
  /** The copy bucket's region. Default: the deployment's; another region is recommended. */
  region: string;
  /** Default `<namePrefix>-<environment>-evidence-copy-<account>-<region>`. */
  bucketName: string;
  /** Days S3 Object Lock protects each copy, counted from when it is made. Absent: no lock. */
  lockDays?: number;
  /** Governance (the default) lets a holder of s3:BypassGovernanceRetention delete early. */
  lockMode: 'governance' | 'compliance';
  /** IAM role ARNs given read-only access to the copy, for copying back across accounts. */
  restoreReaders: string[];
}

/** The replication rule's fixed ID; the checker and the failure alarm look for it. */
export const EVIDENCE_COPY_RULE_ID = 'evidence-copy';

/** The replication role's fixed name, which the copy bucket's policy names before it exists. */
export function evidenceCopyRoleName(config: DeploymentConfig): string {
  return `${config.namePrefix}-${config.environment}-evidence-copy`;
}

/** The backfill job's role (S3 Batch Replication). */
export function evidenceBackfillRoleName(config: DeploymentConfig): string {
  return `${config.namePrefix}-${config.environment}-evidence-backfill`;
}

/** The copy stack's name, the same in the main app and in bin/evidence-copy.ts. */
export function evidenceCopyStackName(config: DeploymentConfig): string {
  return `${config.namePrefix}-${config.environment}-evidence-copy`;
}

/**
 * An evidence restore (ADR-0018 section 5). In the `observations` stage the runner fills fresh
 * observations and control generations that are neither live nor retained, with ingestion paused.
 * In the `inventory` stage those generations are live, the originals retained, and the runner
 * fills the fresh inventory generation (rebuild.targetGeneration) and writes no observation or
 * control item.
 */
export interface RestoreConfig {
  stage: 'observations' | 'inventory';
  observationsGeneration: number;
  controlGeneration: number;
  /**
   * The generations being replaced: live in the observations stage, and required among the
   * retained generations in the inventory stage, so no restore deploy can delete them.
   */
  originalObservationsGeneration: number;
  originalControlGeneration: number;
}

/** A table's live generation and the earlier ones kept until an operator has verified a switch. */
export interface TableGenerations {
  /** Starts at 1. */
  tableGeneration: number;
  /**
   * Earlier generations whose tables are kept after a switch, until the operator has verified
   * the result. Removing one deletes its table when removalPolicy is destroy.
   */
  retainedGenerations: number[];
}

/** The observations table of one generation; generation 1 keeps the original name (ADR-0018). */
export function observationsTableName(config: DeploymentConfig, generation: number): string {
  const base = `${config.namePrefix}-${config.environment}-observations`;
  return generation === 1 ? base : `${base}-g${generation}`;
}

/** The control table of one generation; generation 1 keeps the original name (ADR-0018). */
export function controlTableName(config: DeploymentConfig, generation: number): string {
  const base = `${config.namePrefix}-${config.environment}-control`;
  return generation === 1 ? base : `${base}-g${generation}`;
}

/**
 * The SSM parameter holding an observations generation's stream ARN, which cannot be derived from
 * the table's name. Consumers read it at deploy time, so it never locks the way an export does.
 */
export function observationsStreamParameter(config: DeploymentConfig, generation: number): string {
  return `/${config.namePrefix}/${config.environment}/observations/g${generation}/stream-arn`;
}

/**
 * The log group of one function or service. The default prefix keeps the names Muster has always
 * used, `/muster/<environment>/<suffix>`, so its groups and their audit lines stay where they are;
 * any other prefix gets `/muster/<prefix>/<environment>/<suffix>`. The two forms differ in depth
 * (no part may hold a slash), so installations sharing an account never share a log group.
 * scripts/log-names.sh holds the same rule for the scripts; a test compares the two.
 */
export function logGroupName(
  config: Pick<DeploymentConfig, 'namePrefix' | 'environment'>,
  suffix: string,
): string {
  const { namePrefix, environment } = config;
  return namePrefix === DEFAULT_NAME_PREFIX
    ? `/muster/${environment}/${suffix}`
    : `/muster/${namePrefix}/${environment}/${suffix}`;
}

/**
 * The dimensions every metric Muster publishes carries, and every alarm on one names, so that one
 * installation's data never answers for another's in the same account.
 */
export function metricDimensions(
  config: Pick<DeploymentConfig, 'namePrefix' | 'environment'>,
): Record<'Prefix' | 'Environment', string> {
  return { Prefix: config.namePrefix, Environment: config.environment };
}

/** The settings that tell a function which installation it belongs to. */
export function installationSettings(
  config: Pick<DeploymentConfig, 'namePrefix' | 'environment'>,
): Record<string, string> {
  return { MUSTER_PREFIX: config.namePrefix, MUSTER_ENVIRONMENT: config.environment };
}

/** The inventory table of one generation: `<prefix>-<env>-inventory-g<generation>`. */
export function inventoryTableName(config: DeploymentConfig, generation: number): string {
  return `${config.namePrefix}-${config.environment}-inventory-g${generation}`;
}

/** The prefix whose log groups keep the names that leave the prefix out. */
const DEFAULT_NAME_PREFIX = 'muster';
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

/**
 * One object of the configuration, read strictly: absent gives `{}` (each setting then takes its
 * documented default), anything but an object fails, and so does a key that is not a setting, so a
 * misspelt setting never quietly leaves its default in force.
 */
function section(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    fail(`${path} must be an object`);
  for (const key of Object.keys(value))
    if (!keys.includes(key)) fail(`${path}.${key} is not a setting`);
  return value as Record<string, unknown>;
}

/** The configuration's settings: the top level's, then each section's. */
const TOP_LEVEL_KEYS = [
  '$comment',
  'environment',
  'namePrefix',
  'account',
  'region',
  'removalPolicy',
  'collectorAuthDomainPrefix',
  'peopleAuthDomainPrefix',
  'deployRepository',
  'web',
  'adminApi',
  'fipsEndpoints',
  'ingestConcurrency',
  'encryption',
  'retention',
  'backups',
  'logging',
  'inventory',
  'observations',
  'control',
  'maintenance',
  'processing',
  'rebuild',
  'archive',
  'clearance',
  'alarms',
  'evidenceCopy',
] as const;
const GENERATION_KEYS = ['tableGeneration', 'retainedGenerations'] as const;

/**
 * Prefixes SSM reserves for parameter names: Muster names its parameters `/<namePrefix>/...`, so a
 * name prefix may not begin with either (case does not matter to SSM, and namePrefix is lowercase).
 */
const RESERVED_PREFIXES = ['aws', 'ssm'] as const;

const DOMAIN_PREFIX = /^[a-z0-9](-?[a-z0-9]){0,62}$/;

function checkDomainPrefix(value: unknown, name: string): string {
  const v = String(value);
  if (!DOMAIN_PREFIX.test(v) || /aws|amazon|cognito/.test(v)) {
    fail(
      `${name} must be 1-63 lowercase letters, digits, or hyphens and may not contain aws, amazon, or cognito`,
    );
  }
  return v;
}

/** The only hosts Cognito accepts over plain HTTP in callback and sign-out URLs. */
const HTTP_LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a parsed URL's hostname means "this machine": localhost and its subdomains, 127.0.0.0/8,
 * 0.0.0.0, IPv6 loopback and unspecified, and any of those IPv4 addresses wrapped in IPv6. A
 * trailing dot is ignored. Expects a hostname from the WHATWG URL parser, which normalizes IPv4
 * to dotted decimal and IPv6 to compressed hex in brackets.
 */
export function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '[::1]' || h === '[::]') return true;
  // An IPv4 address embedded in IPv6, mapped (::ffff:a.b.c.d) or the old compatible form
  // (::a.b.c.d): the parser writes it as two hex groups. Unwrap and check it as IPv4.
  const wrapped = /^\[::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(h);
  const ipv4 = wrapped
    ? [parseInt(wrapped[1]!, 16) >> 8, parseInt(wrapped[1]!, 16) & 255].join('.') +
      '.' +
      [parseInt(wrapped[2]!, 16) >> 8, parseInt(wrapped[2]!, 16) & 255].join('.')
    : h;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ipv4) || ipv4 === '0.0.0.0';
}

/**
 * A list of absolute URLs. HTTPS only, except plain HTTP to this machine for local development.
 * No wildcards, credentials, or fragments. Origins must be scheme, host and optional port only.
 */
function requireUrls(
  value: unknown,
  name: string,
  kind: 'origin' | 'url',
  allowLoopback: boolean,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${name} must be a list of URLs`);
  if (value.length > 20) fail(`${name} may list at most 20 URLs`);
  return value.map((v, i) => {
    const where = `${name}[${i}]`;
    if (typeof v !== 'string' || v.includes('*')) fail(`${where} must be a URL without wildcards`);
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      fail(`${where} is not a valid URL`);
    }
    // A loopback address in production would let any local process on a user's machine receive
    // an authorization code (Cognito cannot require PKCE), so loopback is dev and test only.
    if (isLoopback(u.hostname) && !allowLoopback)
      fail(`${where} may point at this machine only when environment is 'dev' or 'test'`);
    // Plain HTTP only to the three loopback names Cognito accepts; any other spelling of this
    // machine (refused outside dev and test above) must still use https.
    const local = u.protocol === 'http:' && HTTP_LOOPBACK.has(u.hostname);
    if (u.protocol !== 'https:' && !local) fail(`${where} must use https (or http to localhost)`);
    if (u.username || u.password || u.hash)
      fail(`${where} may not contain credentials or a fragment`);
    if (kind === 'origin' && v !== u.origin)
      fail(
        `${where} must be an origin only, like https://muster.example.com (no path or trailing slash)`,
      );
    return v;
  });
}

/**
 * The alarm topic's ARN (#93): `arn:<partition>:sns:<region>:<account>:<name>`, a topic name of
 * at most 256 letters, digits, hyphens and underscores, optionally ending `.fifo`. CloudWatch
 * alarms publish to a topic in their own region, so the configuration must name its region and
 * the ARN must match it, and its partition must be the region's as CDK's region table knows it.
 * Another account's topic is allowed; its access policy must let CloudWatch publish.
 */
function topicArn(value: unknown, region: unknown): string {
  const name = 'alarms.topicArn';
  if (typeof value !== 'string') fail(`${name} must be an SNS topic ARN`);
  const m = /^arn:([a-z][a-z0-9-]*):sns:([a-z0-9-]+):([0-9]{12}):([A-Za-z0-9_-]+(\.fifo)?)$/.exec(
    value,
  );
  if (!m || m[4]!.length > 256)
    fail(`${name} must be an SNS topic ARN: arn:<partition>:sns:<region>:<account>:<topic name>`);
  if (region === undefined)
    fail(`${name} needs region to be set in the configuration: the topic must be in that region`);
  if (m[2] !== region) fail(`${name} must be in the deployment's region, ${String(region)}`);
  const partition = RegionInfo.get(String(region)).partition;
  if (partition !== undefined && m[1] !== partition)
    fail(`${name} must be in the region's partition, ${partition}`);
  return value;
}

const EVIDENCE_COPY_KEYS = [
  'enabled',
  'account',
  'region',
  'bucketName',
  'lockDays',
  'lockMode',
  'restoreReaders',
] as const;
const REGION = /^[a-z]{2}(-gov)?(-iso[a-z]?)?-[a-z]+-[0-9]$/;
/** S3 general purpose bucket names, without dots (dots break TLS to virtual-hosted addresses). */
// An optional path of segments each ended by a slash, then the role's own name of 1 to 64
// characters. Path segments take the name's characters only, so no wildcard reaches a policy.
const ROLE_ARN = /^arn:([a-z-]+):iam::[0-9]{12}:role\/((?:[\w+=,.@-]+\/)*)[\w+=,.@-]{1,64}$/;
/** A role ARN's parts, or null. IAM allows a path of up to 512 characters, slashes included. */
function roleArn(value: unknown): RegExpExecArray | null {
  if (typeof value !== 'string' || value.length > 1024) return null;
  const m = ROLE_ARN.exec(value);
  return m && 1 + m[2]!.length <= 512 ? m : null;
}
const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/**
 * The form of every evidenceCopy setting written, whether or not the copy is on: no misspelling
 * or wrong shape waits, unseen, for the day it is turned on. Each is a string, number or list as
 * documented, never something that only reads as one (a one-element list, say).
 */
function evidenceCopyShape(v: Record<string, unknown>): void {
  if (v.account !== undefined && (typeof v.account !== 'string' || !/^[0-9]{12}$/.test(v.account)))
    fail('evidenceCopy.account must be a 12-digit string');
  if (v.region !== undefined && (typeof v.region !== 'string' || !REGION.test(v.region)))
    fail('evidenceCopy.region does not look like an AWS region name');
  if (
    v.bucketName !== undefined &&
    (typeof v.bucketName !== 'string' || !BUCKET_NAME.test(v.bucketName))
  )
    fail(
      'evidenceCopy.bucketName must be 3 to 63 lowercase letters, digits or hyphens, starting and ending with a letter or digit',
    );
  if (v.lockDays !== undefined) requireRange(v.lockDays, 'evidenceCopy.lockDays', 1, 36_500);
  if (v.lockMode !== undefined && v.lockMode !== 'governance' && v.lockMode !== 'compliance')
    fail("evidenceCopy.lockMode must be 'governance' or 'compliance'");
  if (
    v.restoreReaders !== undefined &&
    (!Array.isArray(v.restoreReaders) || v.restoreReaders.length > 10)
  )
    fail('evidenceCopy.restoreReaders must be a list of at most 10 IAM role ARNs');
  ((v.restoreReaders ?? []) as unknown[]).forEach((arn, i) => {
    if (!roleArn(arn)) fail(`evidenceCopy.restoreReaders[${i}] must be an IAM role ARN`);
  });
}

/**
 * The `evidenceCopy` section (ADR-0020). Undefined when absent or not enabled. A lock is refused
 * wherever the deployment can be destroyed, so dev and test never lock a file (INV-S8).
 */
function evidenceCopy(raw: Record<string, unknown>): EvidenceCopyConfig | undefined {
  if (raw.evidenceCopy === undefined) return undefined;
  const v = section(raw.evidenceCopy, 'evidenceCopy', EVIDENCE_COPY_KEYS);
  evidenceCopyShape(v);
  if (!requireBoolean(v.enabled, 'evidenceCopy.enabled')) return undefined;

  const enc = section(raw.encryption, 'encryption', ['customerManagedKey']);
  if (enc.customerManagedKey === true)
    fail(
      'evidenceCopy is not available with encryption.customerManagedKey yet: a KMS-encrypted copy needs key policies across accounts and regions that are not built (ADR-0020)',
    );
  if (raw.account === undefined || raw.region === undefined)
    fail('evidenceCopy needs account and region to be set in the configuration');
  const account = v.account === undefined ? String(raw.account) : String(v.account);
  if (!/^[0-9]{12}$/.test(account)) fail('evidenceCopy.account must be a 12-digit string');
  const region = v.region === undefined ? String(raw.region) : String(v.region);
  if (!REGION.test(region)) fail('evidenceCopy.region does not look like an AWS region name');
  const partition = RegionInfo.get(String(raw.region)).partition;
  const copyPartition = RegionInfo.get(region).partition;
  if (partition !== undefined && copyPartition !== undefined && partition !== copyPartition)
    fail(`evidenceCopy.region must be in the deployment's partition, ${partition}`);

  const fallbackName = `${String(raw.namePrefix)}-${String(raw.environment)}-evidence-copy-${account}-${region}`;
  if (v.bucketName === undefined && !BUCKET_NAME.test(fallbackName))
    fail(
      `evidenceCopy.bucketName must be set: the default name, ${fallbackName}, is longer than S3's 63 characters`,
    );
  const bucketName = v.bucketName === undefined ? fallbackName : String(v.bucketName);
  if (!BUCKET_NAME.test(bucketName))
    fail(
      'evidenceCopy.bucketName must be 3 to 63 lowercase letters, digits or hyphens, starting and ending with a letter or digit',
    );

  const lockDays =
    v.lockDays === undefined
      ? undefined
      : requireRange(v.lockDays, 'evidenceCopy.lockDays', 1, 36_500);
  if (v.lockMode !== undefined && lockDays === undefined)
    fail('evidenceCopy.lockMode needs evidenceCopy.lockDays');
  if (v.lockMode !== undefined && v.lockMode !== 'governance' && v.lockMode !== 'compliance')
    fail("evidenceCopy.lockMode must be 'governance' or 'compliance'");
  if (lockDays !== undefined && raw.removalPolicy !== 'retain')
    fail(
      "evidenceCopy.lockDays needs removalPolicy 'retain': a deployment that can be destroyed never locks files",
    );

  if (
    v.restoreReaders !== undefined &&
    (!Array.isArray(v.restoreReaders) || v.restoreReaders.length > 10)
  )
    fail('evidenceCopy.restoreReaders must be a list of at most 10 IAM role ARNs');
  const restoreReaders = ((v.restoreReaders ?? []) as unknown[]).map((arn, i) => {
    const m = roleArn(arn);
    if (!m) fail(`evidenceCopy.restoreReaders[${i}] must be an IAM role ARN`);
    if (partition !== undefined && m[1] !== partition)
      fail(`evidenceCopy.restoreReaders[${i}] must be in the deployment's partition, ${partition}`);
    return arn as string;
  });

  return {
    account,
    region,
    bucketName,
    ...(lockDays === undefined ? {} : { lockDays }),
    lockMode: v.lockMode === 'compliance' ? 'compliance' : 'governance',
    restoreReaders,
  };
}

/**
 * Advice about a valid configuration, printed by bin/check-config.ts. Nothing here stops a deploy.
 */
export function configWarnings(config: DeploymentConfig): string[] {
  const warnings: string[] = [];
  if (config.removalPolicy === 'retain' && config.evidenceCopy === undefined)
    warnings.push(
      config.encryption.customerManagedKey
        ? 'the evidence bucket has no copy: evidenceCopy is not available with encryption.customerManagedKey yet (ADR-0020)'
        : 'the evidence bucket has no copy: set evidenceCopy (ADR-0020, docs/operations/deployment.md, Evidence copy)',
    );
  const copy = config.evidenceCopy;
  if (config.removalPolicy === 'retain' && copy) {
    if (copy.region === config.region)
      warnings.push(
        "the evidence copy is in the deployment's own region, so it does not survive losing the region: set evidenceCopy.region",
      );
    // A lock covers only copies made after it was set (S3's default retention applies to new
    // objects), so it never makes a copy in the deployment's own account safe by itself.
    if (copy.account === config.account)
      warnings.push(
        "the evidence copy is in the deployment's own account, so that account's administrators can delete every copy no compliance lock covers: set evidenceCopy.account",
      );
    if (copy.lockDays === undefined)
      warnings.push(
        'the evidence copy has no lock, so anyone who can delete in its account can delete it: set evidenceCopy.lockDays',
      );
    else
      warnings.push(
        "the evidence copy's lock covers only copies made after it was set: older copies stay deletable by anyone who can delete in the copy's account until you lock them by hand, with an S3 Batch Operations job (docs/operations/deployment.md, Evidence copy)",
      );
  }
  // Processing on in a deployment that keeps its data, with nowhere for its alarms to go.
  if (config.processing.enabled && config.removalPolicy === 'retain' && !config.alarms.topicArn)
    warnings.push(
      'processing is on, but its alarms notify no one: set alarms.topicArn (docs/operations/deployment.md, Alarm notifications)',
    );
  return warnings;
}

function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') fail(`${name} must be true or false`);
  return value;
}

/** A table's generations: the live one (default 1) and distinct retained ones, at most 5. */
function generations(value: unknown, table: string): TableGenerations {
  const v = section(value, table, GENERATION_KEYS);
  const opt = <T>(x: unknown, fallback: T, check: (x: unknown) => T): T =>
    x === undefined ? fallback : check(x);
  const tableGeneration = opt(v.tableGeneration, 1, (x) =>
    requireRange(x, `${table}.tableGeneration`, 1, 999_999),
  );
  const retainedGenerations = opt(v.retainedGenerations, [] as number[], (x) => {
    if (!Array.isArray(x) || x.length > 5)
      fail(`${table}.retainedGenerations must be a list of at most 5 generations`);
    return x.map((g, i) => requireRange(g, `${table}.retainedGenerations[${i}]`, 1, 999_999));
  });
  if (new Set(retainedGenerations).size !== retainedGenerations.length)
    fail(`${table}.retainedGenerations lists a generation twice`);
  if (retainedGenerations.includes(tableGeneration))
    fail(`${table}.retainedGenerations may not include the live ${table}.tableGeneration`);
  return { tableGeneration, retainedGenerations };
}

function restoreSection(value: unknown): RestoreConfig {
  const v = section(value, 'rebuild.restore', [
    'stage',
    'observationsGeneration',
    'controlGeneration',
    'originalObservationsGeneration',
    'originalControlGeneration',
  ]);
  if (v.stage !== 'observations' && v.stage !== 'inventory')
    fail("rebuild.restore.stage must be 'observations' or 'inventory'");
  return {
    stage: v.stage,
    observationsGeneration: requireRange(
      v.observationsGeneration,
      'rebuild.restore.observationsGeneration',
      1,
      999_999,
    ),
    controlGeneration: requireRange(
      v.controlGeneration,
      'rebuild.restore.controlGeneration',
      1,
      999_999,
    ),
    originalObservationsGeneration: requireRange(
      v.originalObservationsGeneration,
      'rebuild.restore.originalObservationsGeneration',
      1,
      999_999,
    ),
    originalControlGeneration: requireRange(
      v.originalControlGeneration,
      'rebuild.restore.originalControlGeneration',
      1,
      999_999,
    ),
  };
}

/**
 * An evidence restore's rules (ADR-0018 sections 5 and 7). Its observations stage writes the
 * generations it names, so they must be fresh: never live, never retained. Its inventory stage
 * runs once they are live, and only while the originals are retained, so a mistaken switch never
 * deletes them under removalPolicy destroy.
 */
function checkRestore(config: DeploymentConfig) {
  const { mode, restore, enabled } = config.rebuild;
  if (mode === 'repair') {
    if (restore !== undefined) fail("rebuild.restore is set but rebuild.mode is not 'restore'");
    return;
  }
  if (!enabled) fail("rebuild.mode 'restore' needs rebuild.enabled");
  if (restore === undefined) fail("rebuild.mode 'restore' needs rebuild.restore");
  if (!config.maintenance.configuration)
    fail(
      'an evidence restore needs maintenance.configuration: configuration stays frozen until the switch',
    );
  const tables = [
    [
      'observations',
      'Observations',
      restore.observationsGeneration,
      restore.originalObservationsGeneration,
      config.observations,
    ],
    [
      'control',
      'Control',
      restore.controlGeneration,
      restore.originalControlGeneration,
      config.control,
    ],
  ] as const;
  for (const [table, Table, generation, original, live] of tables) {
    if (restore.stage === 'observations') {
      if (generation === live.tableGeneration || live.retainedGenerations.includes(generation))
        fail(
          `rebuild.restore.${table}Generation must be a fresh generation in the observations stage, not the live or a retained one`,
        );
      if (original !== live.tableGeneration)
        fail(
          `rebuild.restore.original${Table}Generation must be the live ${table}.tableGeneration in the observations stage`,
        );
    } else {
      if (generation !== live.tableGeneration)
        fail(
          `rebuild.restore.${table}Generation must be the live ${table}.tableGeneration in the inventory stage`,
        );
      if (!live.retainedGenerations.includes(original))
        fail(
          `the restore's inventory stage needs ${table}.retainedGenerations to include the original generation ${original}`,
        );
    }
  }
  if (restore.stage === 'observations' && !config.maintenance.ingestion)
    fail(
      "the restore's observations stage needs maintenance.ingestion: duplicates must be refused",
    );
}

/** Validate an untyped object into a DeploymentConfig, failing loudly on anything off. */
export function parseConfig(raw: unknown): DeploymentConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('must be a JSON object');
  const r = raw as Record<string, unknown>;
  // Every key is a setting; `$comment` is a note for people, at the top level only.
  for (const key of Object.keys(r))
    if (!(TOP_LEVEL_KEYS as readonly string[]).includes(key)) fail(`${key} is not a setting`);

  if (typeof r.environment !== 'string' || !ENVIRONMENT.test(r.environment)) {
    fail('environment must match ' + ENVIRONMENT.source);
  }
  if (typeof r.namePrefix !== 'string' || !NAME_PREFIX.test(r.namePrefix)) {
    fail('namePrefix must match ' + NAME_PREFIX.source);
  }
  for (const reserved of RESERVED_PREFIXES)
    if (r.namePrefix.startsWith(reserved))
      fail(
        `namePrefix may not begin with "${reserved}": SSM reserves it for parameter names, and Muster's are /<namePrefix>/...`,
      );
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

  if (r.collectorAuthDomainPrefix !== undefined)
    checkDomainPrefix(r.collectorAuthDomainPrefix, 'collectorAuthDomainPrefix');
  if (r.peopleAuthDomainPrefix !== undefined)
    checkDomainPrefix(r.peopleAuthDomainPrefix, 'peopleAuthDomainPrefix');
  if (
    r.deployRepository !== undefined &&
    (typeof r.deployRepository !== 'string' ||
      r.deployRepository.length > 512 ||
      /[?#]/.test(r.deployRepository) ||
      !/^(https:\/\/|ssh:\/\/|file:\/\/|git@[^\s:/]+:|\/)[^\s"\\?#]+$/.test(r.deployRepository))
  ) {
    fail(
      'deployRepository must be a git remote address (https://, ssh://, the git@ form or a local path, with no ? or #)',
    );
  }
  // Each section read strictly (section()): a misspelt setting or a malformed section fails,
  // rather than quietly leaving a default in force (a live table generation, say, or IAM routes).
  const enc = section(r.encryption, 'encryption', ['customerManagedKey']);
  const ret = section(r.retention, 'retention', [
    'observationHotDays',
    'rawArchiveAfterDays',
    'auditHotDays',
    'exportExpiryDays',
  ]);
  const bak = section(r.backups, 'backups', ['pointInTimeRecovery']);
  const log = section(r.logging, 'logging', ['retentionDays']);
  // legacyConversion is retired but stays known, so false is accepted and true explained below.
  const arc = section(r.archive, 'archive', [
    'sweepIntervalMinutes',
    'sweepMaxItems',
    'sweepTimeBudgetMinutes',
    'legacyConversion',
  ]);
  const web = section(r.web, 'web', ['allowedOrigins', 'callbackUrls', 'logoutUrls', 'hosting']);
  const proc = section(r.processing, 'processing', ['enabled', 'paused']);
  const reb = section(r.rebuild, 'rebuild', [
    'enabled',
    'targetGeneration',
    'confirmAboveUsd',
    'shards',
    'mode',
    'restore',
  ]);
  // Leaving adminApi out keeps the defaults; false, null or a list is not "off", and is refused.
  const api = section(r.adminApi, 'adminApi', ['iamRoutes', 'testSignIn']);
  const mnt = section(r.maintenance, 'maintenance', ['ingestion', 'configuration']);
  const alm = section(r.alarms, 'alarms', ['inventoryReadUnitsPerHour', 'topicArn']);
  const devOrTest = ['dev', 'test'].includes(r.environment);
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
      // Both reach CloudWatch Logs, which keeps records at most 3,653 days: more is refused,
      // never cut silently.
      auditHotDays: requireRange(ret.auditHotDays, 'retention.auditHotDays', 1, 3653),
      exportExpiryDays: requireNumber(ret.exportExpiryDays, 'retention.exportExpiryDays', 1),
    },
    backups: {
      pointInTimeRecovery: requireBoolean(bak.pointInTimeRecovery, 'backups.pointInTimeRecovery'),
    },
    logging: { retentionDays: requireRange(log.retentionDays, 'logging.retentionDays', 1, 3653) },
    inventory: generations(r.inventory, 'inventory'),
    observations: generations(r.observations, 'observations'),
    control: generations(r.control, 'control'),
    maintenance: {
      ingestion: opt(mnt.ingestion, false, (v) => requireBoolean(v, 'maintenance.ingestion')),
      configuration: opt(mnt.configuration, false, (v) =>
        requireBoolean(v, 'maintenance.configuration'),
      ),
    },
    processing: {
      enabled: opt(proc.enabled, false, (v) => requireBoolean(v, 'processing.enabled')),
      paused: opt(proc.paused, false, (v) => requireBoolean(v, 'processing.paused')),
    },
    rebuild: {
      enabled: opt(reb.enabled, false, (v) => requireBoolean(v, 'rebuild.enabled')),
      ...(reb.targetGeneration === undefined
        ? {}
        : {
            targetGeneration: requireRange(
              reb.targetGeneration,
              'rebuild.targetGeneration',
              1,
              999_999,
            ),
          }),
      confirmAboveUsd: opt(reb.confirmAboveUsd, 100, (v) =>
        requireRange(v, 'rebuild.confirmAboveUsd', 0, 1_000_000),
      ),
      shards: opt(reb.shards, 32, (v) => requireRange(v, 'rebuild.shards', 1, 256)),
      mode: opt(reb.mode, 'repair' as const, (v) => {
        if (v !== 'repair' && v !== 'restore') fail("rebuild.mode must be 'repair' or 'restore'");
        return v;
      }),
      ...(reb.restore === undefined ? {} : { restore: restoreSection(reb.restore) }),
    },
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
    },
    web: {
      allowedOrigins: requireUrls(web.allowedOrigins, 'web.allowedOrigins', 'origin', devOrTest),
      callbackUrls: requireUrls(web.callbackUrls, 'web.callbackUrls', 'url', devOrTest),
      logoutUrls: requireUrls(web.logoutUrls, 'web.logoutUrls', 'url', devOrTest),
      hosting: opt(web.hosting, false, (v) => requireBoolean(v, 'web.hosting')),
    },
    adminApi: {
      iamRoutes: opt(api.iamRoutes, true, (v) => requireBoolean(v, 'adminApi.iamRoutes')),
      testSignIn: opt(api.testSignIn, false, (v) => requireBoolean(v, 'adminApi.testSignIn')),
    },
    clearance: clearance(r.clearance),
    alarms: {
      inventoryReadUnitsPerHour: opt(alm.inventoryReadUnitsPerHour, 500_000, (v) =>
        requireRange(v, 'alarms.inventoryReadUnitsPerHour', 10_000, 1_000_000_000),
      ),
      ...(alm.topicArn === undefined ? {} : { topicArn: topicArn(alm.topicArn, r.region) }),
    },
  };
  // The test sign-in client exists only where nothing real lives (ADR-0016 decision 7).
  if (config.adminApi.testSignIn && !(devOrTest && config.removalPolicy === 'destroy')) {
    fail(
      "adminApi.testSignIn may be true only when environment is 'dev' or 'test' and removalPolicy is 'destroy'",
    );
  }
  const { tableGeneration, retainedGenerations } = config.inventory;
  if (config.processing.paused && !config.processing.enabled)
    fail('processing.paused needs processing.enabled: there is nothing to pause');
  // The rebuild runs only against a quiesced pipeline, into a generation no table holds yet.
  if (config.rebuild.enabled) {
    if (!config.processing.enabled || !config.processing.paused)
      fail('rebuild.enabled needs processing.enabled and processing.paused (ADR-0017 section 13)');
    const target = config.rebuild.targetGeneration;
    if (target === undefined) fail('rebuild.enabled needs rebuild.targetGeneration');
    if (target === tableGeneration || retainedGenerations.includes(target))
      fail('rebuild.targetGeneration must be a fresh generation, not the live or a retained one');
  } else if (config.rebuild.targetGeneration !== undefined) {
    fail('rebuild.targetGeneration is set but rebuild.enabled is not');
  }
  checkRestore(config);
  // ADR-0011's one-time conversion was removed with ADR-0017, which requires a fresh deployment.
  if (
    arc.legacyConversion !== undefined &&
    requireBoolean(arc.legacyConversion, 'archive.legacyConversion')
  ) {
    fail(
      'archive.legacyConversion was removed: ADR-0017 requires a fresh deployment, so there is nothing to convert',
    );
  }
  // The two region checks below need to see the region, so hosting requires it to be named here
  // rather than taken from the CLI's profile at deploy time.
  if (config.web.hosting && r.region === undefined) {
    fail('web.hosting requires region to be set in the configuration');
  }
  // CloudFront is a commercial-partition service, so hosting is checked against CDK's own table
  // of regions: a region it does not know is refused (a newer aws-cdk-lib may know it), and so is
  // any region outside the commercial partition. Opt-in regions are allowed: the access logs are
  // delivered by CloudFront standard logging (version 2), which can write to a bucket in one.
  if (config.web.hosting && r.region !== undefined) {
    const partition = RegionInfo.get(String(r.region)).partition;
    if (partition === undefined)
      fail(
        `web.hosting: this version of aws-cdk-lib does not know region ${String(r.region)}; upgrade aws-cdk-lib or choose a known region`,
      );
    if (partition !== 'aws')
      fail(
        'web.hosting is supported in the commercial AWS partition only, not in GovCloud, China, the European Sovereign Cloud or isolated regions',
      );
  }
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
  if (r.peopleAuthDomainPrefix !== undefined)
    config.peopleAuthDomainPrefix = String(r.peopleAuthDomainPrefix);
  if (r.deployRepository !== undefined) config.deployRepository = r.deployRepository as string;
  const copy = evidenceCopy(r);
  if (copy !== undefined) config.evidenceCopy = copy;
  return config;
}

/** The `clearance` section, with defaults for roles left out; an unknown role or level fails. */
function clearance(value: unknown): ClearanceMap {
  try {
    return clearanceFromSetting(value);
  } catch (err) {
    fail((err as Error).message);
  }
}

/**
 * The first key set twice in one object of a JSON text, by its path, or undefined. JSON.parse
 * keeps the last, so a second, forgotten `adminApi` would quietly replace the first. The text
 * has already parsed, so this only tracks strings, nesting and commas.
 */
export function duplicateKey(text: string): string | undefined {
  type Frame = {
    obj: boolean;
    keys: Set<string>;
    path: string;
    key: string;
    index: number;
    expectKey: boolean;
  };
  const stack: Frame[] = [];
  const childPath = (f: Frame | undefined): string =>
    f === undefined
      ? ''
      : f.obj
        ? f.path
          ? `${f.path}.${f.key}`
          : f.key
        : `${f.path}[${f.index}]`;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const str = JSON.parse(text.slice(i, j + 1)) as string;
      i = j + 1;
      const top = stack[stack.length - 1];
      if (top?.obj && top.expectKey) {
        if (top.keys.has(str)) return top.path ? `${top.path}.${str}` : str;
        top.keys.add(str);
        top.key = str;
        top.expectKey = false;
      }
      continue;
    }
    if (c === '{' || c === '[') {
      const path = childPath(stack[stack.length - 1]);
      stack.push({
        obj: c === '{',
        keys: new Set(),
        path,
        key: '',
        index: 0,
        expectKey: c === '{',
      });
    } else if (c === '}' || c === ']') {
      stack.pop();
    } else if (c === ',') {
      const top = stack[stack.length - 1];
      if (top?.obj) top.expectKey = true;
      else if (top) top.index += 1;
    }
    i += 1;
  }
  return undefined;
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
  const twice = duplicateKey(text);
  if (twice !== undefined) fail(`${twice} is set twice in ${path}: only one may be written`);
  return parseConfig(raw);
}
