/**
 * Copy-back (ADR-0020): restore evidence from its copy into a bucket, usually the deployment's
 * evidence bucket after a loss, or an empty scratch bucket in a drill.
 *
 *  - Version-aware. Evidence is written once, so each file's earliest version in the copy is the
 *    real one; a later version is a restore's duplicate or tampering. The earliest is copied, and
 *    a file whose later versions hold different content is reported.
 *  - Never overwrites. Writes use If-None-Match, as Muster's own writers do: a file already in the
 *    target is left alone and compared. That makes it safe beside running writers and on a bucket
 *    only partly lost.
 *  - Restores only evidence-shaped files (EVIDENCE_KEYS) and reports anything else. It leaves out
 *    the IAM probe's deliberately invalid files (PROBE_KEY) without a report: scripts/verify-
 *    archiver-iam.sh deletes them from the evidence bucket, but their copies stay, maybe locked.
 *  - Never changes the copy. S3 checks each written file's SHA-256 as it arrives, and a second
 *    pass lists both buckets and checks every copied file is in the target with the same size.
 *
 * Both listings come back in key order, so the work streams page by page and the memory used does
 * not grow with the bucket.
 */
import { createHash } from 'node:crypto';

/**
 * The IAM probe's files: `<area>/iam-check-<UTC yyyymmddHHMMSS>-<4 hex>/<name>.json` directly
 * under observations/, raw/ or decisions/auto/ (scripts/verify-archiver-iam.sh). Real keys never
 * have this shape: occurrence archives start with a date, request payloads have four more path
 * parts, and decision archives are named by their occurrence.
 */
/**
 * The shapes evidence has (backend/src/keys.ts, backend/src/processing/keys.ts): occurrence
 * archives, request payloads and decision copies, each path part percent-encoded so it holds no
 * `/`. A copy-back restores nothing else; anything else in the copy is reported, not copied.
 */
export const EVIDENCE_KEYS = [
  /^observations\/[0-9]{4}-[0-9]{2}-[0-9]{2}\/[^/]+\/[^/]+\/[^/]+\.json$/,
  /^raw\/[^/]+\/[0-9]{4}\/[0-9]{2}\/[0-9]{2}\/[^/]+\.json$/,
  /^decisions\/auto\/[^/]+\/[^/]+\/[^/]+\.json$/,
];
export const isEvidenceKey = (key: string) => EVIDENCE_KEYS.some((shape) => shape.test(key));

export const PROBE_KEY =
  /^(observations|raw|decisions\/auto)\/iam-check-[0-9]{14}-[0-9a-f]{4}\/[^/]+$/;

export interface CopyVersion {
  key: string;
  versionId: string;
  etag: string;
  size: number;
  lastModified: Date;
}

export interface CopyBackPorts {
  /** One page of the copy's versions (delete markers left out), in key order. */
  listCopy(token?: string): Promise<{ versions: CopyVersion[]; next?: string }>;
  readCopy(key: string, versionId: string): Promise<{ body: Uint8Array; contentType?: string }>;
  /** Write unless the key exists; S3 checks `sha256` (base64) on arrival. */
  writeTarget(
    key: string,
    body: Uint8Array,
    contentType: string | undefined,
    sha256: string,
  ): Promise<'written' | 'exists'>;
  readTarget(key: string): Promise<Uint8Array>;
  /** One page of the target's current files, in key order. */
  listTarget(token?: string): Promise<{ objects: { key: string; size: number }[]; next?: string }>;
}

export interface CopyBackReport {
  /** Distinct files found in the copy. */
  files: number;
  probesLeftOut: number;
  /** Files in the copy that are not shaped like evidence: reported, never copied. */
  unexpectedKeys: string[];
  written: number;
  /** Already in the target with the same content. */
  alreadyPresent: number;
  /** Already in the target with different content: left alone, needs a person. */
  presentButDifferent: string[];
  /** Files whose later versions in the copy differ from the first. */
  laterVersionsDiffer: string[];
  /** Copied files the final listing did not find in the target, or found at another size. */
  missingAfter: string[];
  failed: string[];
}

const MAX_LISTED = 100;
const note = (list: string[], key: string) => {
  if (list.length < MAX_LISTED) list.push(key);
};

export const sha256 = (body: Uint8Array) => createHash('sha256').update(body).digest('base64');

/** S3 lists keys in UTF-8 byte order, which differs from JavaScript's string order. */
export const keyOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Each file's versions, a group at a time, in key order, across page boundaries. */
async function* fileGroups(ports: CopyBackPorts): AsyncGenerator<CopyVersion[]> {
  let token: string | undefined;
  let group: CopyVersion[] = [];
  do {
    const page = await ports.listCopy(token);
    for (const v of page.versions) {
      if (group.length > 0 && group[0]!.key !== v.key) {
        yield group;
        group = [];
      }
      group.push(v);
    }
    token = page.next;
  } while (token);
  if (group.length > 0) yield group;
}

/** The earliest version; on a tie the one listed last (S3 lists a key's versions newest first). */
export function earliest(group: CopyVersion[]): CopyVersion {
  return group.reduce((a, b) => (b.lastModified.getTime() <= a.lastModified.getTime() ? b : a));
}

async function pool(limit: number) {
  const running = new Set<Promise<void>>();
  return {
    async add(task: () => Promise<void>) {
      while (running.size >= limit) await Promise.race(running);
      const p = task().finally(() => running.delete(p));
      running.add(p);
    },
    async drain() {
      await Promise.all(running);
    },
  };
}

export async function copyBack(ports: CopyBackPorts, concurrency = 32): Promise<CopyBackReport> {
  const report: CopyBackReport = {
    files: 0,
    probesLeftOut: 0,
    unexpectedKeys: [],
    written: 0,
    alreadyPresent: 0,
    presentButDifferent: [],
    laterVersionsDiffer: [],
    missingAfter: [],
    failed: [],
  };
  const workers = await pool(concurrency);
  for await (const group of fileGroups(ports)) {
    report.files++;
    const first = earliest(group);
    if (PROBE_KEY.test(first.key)) {
      report.probesLeftOut++;
      continue;
    }
    if (!isEvidenceKey(first.key)) {
      note(report.unexpectedKeys, first.key);
      continue;
    }
    if (group.some((v) => v.etag !== first.etag)) note(report.laterVersionsDiffer, first.key);
    await workers.add(async () => {
      try {
        const { body, contentType } = await ports.readCopy(first.key, first.versionId);
        const digest = sha256(body);
        if ((await ports.writeTarget(first.key, body, contentType, digest)) === 'written') {
          report.written++;
          return;
        }
        if (sha256(await ports.readTarget(first.key)) === digest) report.alreadyPresent++;
        else note(report.presentButDifferent, first.key);
      } catch {
        note(report.failed, first.key);
      }
    });
  }
  await workers.drain();
  await verify(ports, report);
  return report;
}

/**
 * The second pass: walk the copy's files and the target's in key order together, and check every
 * file that should be there is, at the size of the version copied.
 */
async function verify(ports: CopyBackPorts, report: CopyBackReport) {
  let token: string | undefined;
  let page: { key: string; size: number }[] = [];
  let i = 0;
  let done = false;
  const next = async (): Promise<{ key: string; size: number } | undefined> => {
    while (i >= page.length) {
      if (done) return undefined;
      const r = await ports.listTarget(token);
      page = r.objects;
      i = 0;
      token = r.next;
      if (!token) done = true;
      if (page.length === 0 && done) return undefined;
    }
    return page[i];
  };
  for await (const group of fileGroups(ports)) {
    const first = earliest(group);
    if (!isEvidenceKey(first.key)) continue;
    let t = await next();
    while (t && keyOrder(t.key, first.key) < 0) {
      i++;
      t = await next();
    }
    if (!t || t.key !== first.key || t.size !== first.size) note(report.missingAfter, first.key);
  }
}

/** True when the restore left nothing for a person to look at. */
export function clean(r: CopyBackReport): boolean {
  return (
    r.unexpectedKeys.length === 0 &&
    r.presentButDifferent.length === 0 &&
    r.laterVersionsDiffer.length === 0 &&
    r.missingAfter.length === 0 &&
    r.failed.length === 0
  );
}
