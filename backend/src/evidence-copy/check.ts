/**
 * The evidence copy checker (ADR-0020). Runs every hour and answers one question with a 1 or a 0:
 * is S3 replication still copying the evidence? Two checks, and either failing gives 0:
 *
 *  1. Copying is switched on: the evidence bucket's replication configuration holds the expected
 *     rule, Enabled, for the whole bucket, sending to the configured copy bucket. This catches
 *     copying switched off even when nothing is being written.
 *  2. Recent files were copied: the newest occurrence archives written between 15 minutes and 26
 *     hours ago are each COMPLETED, or PENDING for under 6 hours. FAILED, no status (the rule did
 *     not apply), or PENDING for longer counts as a failure. The 26 hours keep a failure in view
 *     through a whole daily reporting cycle. No files in the window passes: check 1 still runs.
 *
 * It reads headers only, never a file's contents.
 */

export const MIN_AGE_MS = 15 * 60_000;
export const MAX_AGE_MS = 26 * 3600_000;
export const PENDING_LIMIT_MS = 6 * 3600_000;
/** How many of the newest files in the window are checked each run. */
export const SAMPLE = 20;
/** Pages of 1,000 keys listed per day folder at most, so a busy day bounds the run's cost. */
export const MAX_PAGES_PER_DAY = 50;

export interface ReplicationRule {
  ID?: string;
  Status?: string;
  Filter?: { Prefix?: string; And?: unknown; Tag?: unknown };
  Prefix?: string;
  Destination?: { Bucket?: string };
}

export interface ListedObject {
  key: string;
  lastModified: Date;
}

export interface CopyCheckPorts {
  /** The bucket's replication rules; undefined when it has no replication configuration. */
  replicationRules(): Promise<ReplicationRule[] | undefined>;
  /** One page of keys under a prefix. */
  list(prefix: string, token?: string): Promise<{ objects: ListedObject[]; next?: string }>;
  /** A file's replication status from its headers; undefined when it has none. */
  replicationStatus(key: string): Promise<string | undefined>;
  now(): number;
}

export interface CopyCheckTarget {
  ruleId: string;
  /** The copy bucket's ARN, as the rule's destination names it. */
  destinationArn: string;
}

export interface CopyCheckResult {
  healthy: boolean;
  /** Why it is not healthy; empty when it is. */
  problems: string[];
  /** Files written in the window that were looked at. */
  checked: number;
  statuses: Record<string, number>;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function ruleProblem(
  rules: ReplicationRule[] | undefined,
  target: CopyCheckTarget,
): string | undefined {
  if (rules === undefined) return 'the evidence bucket has no replication configuration';
  const rule = rules.find((r) => r.ID === target.ruleId);
  if (!rule) return `the replication rule ${target.ruleId} is missing`;
  if (rule.Status !== 'Enabled')
    return `the replication rule ${target.ruleId} is ${rule.Status ?? 'without a status'}`;
  if (rule.Destination?.Bucket !== target.destinationArn)
    return `the replication rule ${target.ruleId} sends to ${rule.Destination?.Bucket ?? 'nowhere'}, not ${target.destinationArn}`;
  const prefix = rule.Filter ? rule.Filter.Prefix : rule.Prefix;
  if (
    (rule.Filter && (rule.Filter.And !== undefined || rule.Filter.Tag !== undefined)) ||
    (prefix ?? '') !== ''
  )
    return `the replication rule ${target.ruleId} no longer covers the whole bucket`;
  return undefined;
}

export async function checkCopy(
  ports: CopyCheckPorts,
  target: CopyCheckTarget,
): Promise<CopyCheckResult> {
  const problems: string[] = [];
  const rule = ruleProblem(await ports.replicationRules(), target);
  if (rule) problems.push(rule);

  const now = ports.now();
  const recent: ListedObject[] = [];
  for (const d of new Set([day(now), day(now - MAX_AGE_MS)])) {
    let token: string | undefined;
    for (let page = 0; page < MAX_PAGES_PER_DAY; page++) {
      const { objects, next } = await ports.list(`observations/${d}/`, token);
      for (const o of objects) {
        const age = now - o.lastModified.getTime();
        if (age >= MIN_AGE_MS && age <= MAX_AGE_MS) recent.push(o);
      }
      if (!next) break;
      token = next;
    }
  }
  recent.sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime());
  const sample = recent.slice(0, SAMPLE);
  const statuses: Record<string, number> = {};
  let bad = 0;
  for (const o of sample) {
    const status = (await ports.replicationStatus(o.key)) ?? 'NONE';
    statuses[status] = (statuses[status] ?? 0) + 1;
    const age = now - o.lastModified.getTime();
    const ok = status === 'COMPLETED' || (status === 'PENDING' && age < PENDING_LIMIT_MS);
    if (!ok) bad++;
  }
  if (bad > 0)
    problems.push(
      `${bad} of the ${sample.length} newest occurrence archives are not copied (${Object.entries(
        statuses,
      )
        .map(([s, n]) => `${s} ${n}`)
        .join(', ')})`,
    );
  return { healthy: problems.length === 0, problems, checked: sample.length, statuses };
}
