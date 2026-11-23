/**
 * The evidence copy checker (ADR-0020). Runs every hour and answers one question with a 1 or a 0:
 * is S3 replication still copying the evidence? Two checks, and either failing gives 0:
 *
 *  1. Copying is switched on: the evidence bucket's replication configuration holds the expected
 *     rule, Enabled, for the whole bucket, sending to the configured copy bucket. This catches
 *     copying switched off even when nothing is being written.
 *  2. Files were copied. It lists every occurrence archive written between 15 minutes and 26 hours
 *     ago (every UTC date folder the window touches), and reads the replication status of two
 *     samples:
 *     - the 10 newest written less than 6 hours ago, each COMPLETED or still PENDING;
 *     - 10 chosen at random from those written 6 to 26 hours ago, each COMPLETED: a copy still
 *       PENDING after 6 hours is stuck, however fresh the newest files look.
 *     FAILED or no status (the rule did not apply) fails either sample. The 26 hours keep a
 *     failure in view through a whole daily reporting cycle. No files in the window passes; check
 *     1 still runs. A date folder too big to list in full fails the check rather than pass on
 *     what it saw.
 *
 * It reads headers only, never a file's contents.
 */

export const MIN_AGE_MS = 15 * 60_000;
export const MAX_AGE_MS = 26 * 3600_000;
export const PENDING_LIMIT_MS = 6 * 3600_000;
/** Files checked from each of the two samples, each run. */
export const SAMPLE = 10;
/**
 * Pages of 1,000 keys listed per date folder at most: two million archives a day, far above
 * 10,000 assets reporting hourly. A folder with more fails the check instead of passing unseen.
 */
export const MAX_PAGES_PER_DAY = 2000;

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
  /** A number in [0, 1), for the random sample; Math.random in production. */
  random(): number;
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
  /** Files whose replication status was read. */
  checked: number;
  /** Archives listed in the window. */
  listed: number;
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

/** Every UTC date from the window's oldest moment to its newest, oldest first. */
export function windowDays(now: number): string[] {
  const days: string[] = [];
  const last = day(now - MIN_AGE_MS);
  for (let d = day(now - MAX_AGE_MS); ;) {
    days.push(d);
    if (d === last) return days;
    d = day(Date.parse(`${d}T00:00:00Z`) + 86_400_000);
  }
}

export async function checkCopy(
  ports: CopyCheckPorts,
  target: CopyCheckTarget,
): Promise<CopyCheckResult> {
  const problems: string[] = [];
  const rule = ruleProblem(await ports.replicationRules(), target);
  if (rule) problems.push(rule);

  // One pass over the window, keeping only the two samples: the newest few under the pending
  // limit, and a uniform random few (reservoir sampling) over it.
  const now = ports.now();
  const newest: ListedObject[] = [];
  const older: ListedObject[] = [];
  let olderSeen = 0;
  let listed = 0;
  for (const d of windowDays(now)) {
    let token: string | undefined;
    let complete = false;
    for (let page = 0; page < MAX_PAGES_PER_DAY; page++) {
      const { objects, next } = await ports.list(`observations/${d}/`, token);
      for (const o of objects) {
        const age = now - o.lastModified.getTime();
        if (age < MIN_AGE_MS || age > MAX_AGE_MS) continue;
        listed++;
        if (age < PENDING_LIMIT_MS) {
          newest.push(o);
          newest.sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime());
          if (newest.length > SAMPLE) newest.pop();
        } else {
          olderSeen++;
          if (older.length < SAMPLE) older.push(o);
          else {
            const j = Math.floor(ports.random() * olderSeen);
            if (j < SAMPLE) older[j] = o;
          }
        }
      }
      if (!next) {
        complete = true;
        break;
      }
      token = next;
    }
    if (!complete)
      problems.push(
        `observations/${d}/ holds more than ${MAX_PAGES_PER_DAY * 1000} archives, more than the check lists`,
      );
  }

  const statuses: Record<string, number> = {};
  let bad = 0;
  const read = async (o: ListedObject, ok: (status: string) => boolean) => {
    const status = (await ports.replicationStatus(o.key)) ?? 'NONE';
    statuses[status] = (statuses[status] ?? 0) + 1;
    if (!ok(status)) bad++;
  };
  for (const o of newest) await read(o, (s) => s === 'COMPLETED' || s === 'PENDING');
  for (const o of older) await read(o, (s) => s === 'COMPLETED');
  const checked = newest.length + older.length;
  if (bad > 0)
    problems.push(
      `${bad} of ${checked} sampled occurrence archives are not copied (${Object.entries(statuses)
        .map(([s, n]) => `${s} ${n}`)
        .join(', ')})`,
    );
  return { healthy: problems.length === 0, problems, checked, listed, statuses };
}
