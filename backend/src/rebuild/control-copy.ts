/**
 * The control copy of an evidence restore (ADR-0018 section 3): every item of the source control
 * table (a point-in-time recovery of it, or the live table when it survived and its writes are
 * frozen) into the fresh control generation, unchanged, except the open reviews whose decision
 * the evidence does not hold, and earlier restores' own copy markers, which speak only of the table
 * they are in. Those reviews are set aside and listed: the worker treats "a review exists,
 * the decision does not" as corruption, and the occurrence is decided again after the restore.
 *
 * Items are copied as DynamoDB stores them (attribute values, not converted), each only where its
 * key is absent, and every copied item is verified against its source by a canonical digest; a
 * second pass over the fresh table confirms it holds exactly what was copied. The copy finishes by
 * writing a marker, `REBUILD#<runId>` / `CONTROLCOPY`, which the restore's configuration phase
 * requires. Running it again for the same run repeats nothing once the marker exists. It writes
 * nothing unless the destination is empty or holds this run's started marker, so it can never
 * add items to a live or retained control table.
 *
 * It runs with the operator's credentials (scripts/restore.sh), never the rebuild runner's role.
 */
import { createHash } from 'node:crypto';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { canonicalJson } from '@muster/shared';
import { decisionObjectKey } from '../processing/keys.js';

export type AttrMap = Record<string, AttributeValue>;
type Key = { pk: string; sk: string };

export interface ControlCopyPorts {
  /** One strongly consistent page of the source table's scan. */
  scanSource(cursor?: AttrMap): Promise<{ items: AttrMap[]; cursor?: AttrMap }>;
  /** One strongly consistent page of the fresh table's scan. */
  scanFresh(cursor?: AttrMap): Promise<{ items: AttrMap[]; cursor?: AttrMap }>;
  /** Put an item into the fresh table where its key is absent. */
  putFresh(item: AttrMap): Promise<'written' | 'exists'>;
  /** Strong read of one item of the fresh table. */
  getFresh(key: Key): Promise<AttrMap | undefined>;
  /** Whether the decision archive at this key exists; any other answer throws. */
  decisionArchived(key: string): Promise<boolean>;
  now(): Date;
}

export interface SetAside {
  pk: string;
  sk: string;
  reason: string;
}

export interface ControlCopyReport {
  runId: string;
  copied: number;
  /** Items already in the fresh table, identical: an earlier attempt copied them. */
  alreadyCopied: number;
  setAsideCount: number;
  /** At most 50. */
  setAside: SetAside[];
  /** SHA-256 over the sorted digests of every copied item. */
  digest: string;
  copiedAt: string;
}

export class CopyRefused extends Error {}

const MAX_LISTED = 50;
export const MARKER_SK = 'CONTROLCOPY';
const STARTED_SK = 'CONTROLCOPY-STARTED';

/** An attribute value in one canonical form: sets sorted, binary as base64. */
function normal(v: AttributeValue): unknown {
  const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
  if (v.S !== undefined) return { S: v.S };
  if (v.N !== undefined) return { N: v.N };
  if (v.B !== undefined) return { B: b64(v.B) };
  if (v.BOOL !== undefined) return { BOOL: v.BOOL };
  if (v.NULL !== undefined) return { NULL: true };
  if (v.SS !== undefined) return { SS: [...v.SS].sort() };
  if (v.NS !== undefined) return { NS: [...v.NS].sort() };
  if (v.BS !== undefined) return { BS: v.BS.map(b64).sort() };
  if (v.L !== undefined) return { L: v.L.map(normal) };
  if (v.M !== undefined) return { M: normalMap(v.M) };
  throw new CopyRefused('an attribute value has an unknown type');
}

const normalMap = (m: AttrMap) =>
  Object.fromEntries(Object.entries(m).map(([k, v]) => [k, normal(v)]));

/** SHA-256 of an item's canonical form. */
export function itemDigest(item: AttrMap): string {
  return createHash('sha256')
    .update(canonicalJson(normalMap(item)))
    .digest('hex');
}

function keyOf(item: AttrMap): Key {
  const pk = item.pk?.S;
  const sk = item.sk?.S;
  if (pk === undefined || sk === undefined) throw new CopyRefused('an item has no string key');
  return { pk, sk };
}

const label = (k: Key) => `${k.pk} / ${k.sk}`;

/**
 * Why an item must not be copied, or undefined to copy it: an open review whose occurrence has
 * no decision archive, or that names no occurrence at all.
 */
async function setAsideReason(
  ports: ControlCopyPorts,
  key: Key,
  item: AttrMap,
): Promise<string | undefined> {
  if (!key.pk.startsWith('REVIEW#') || item.status?.S !== 'open') return undefined;
  const o = item.occurrence?.M;
  const sourceId = o?.sourceId?.S;
  const observationId = o?.observationId?.S;
  const instance = o?.instance?.S;
  if (sourceId === undefined || observationId === undefined || instance === undefined)
    return 'an open review that names no occurrence';
  const archive = decisionObjectKey({ sourceId, observationId, instance });
  if (await ports.decisionArchived(archive)) return undefined;
  return `an open review whose decision is not in the evidence (${archive}); the occurrence is decided again`;
}

export async function copyControl(
  ports: ControlCopyPorts,
  runId: string,
): Promise<ControlCopyReport> {
  const markerKey = { pk: `REBUILD#${runId}`, sk: MARKER_SK };
  const done = await ports.getFresh(markerKey);
  if (done) {
    const report = done.report?.S;
    if (report === undefined) throw new CopyRefused(`${label(markerKey)} is malformed`);
    return JSON.parse(report) as ControlCopyReport;
  }
  // Before the first write, the destination must be empty: a live or retained control table never
  // is, so a mistaken destination is refused before anything is written to it. The started marker
  // lets an interrupted copy resume into the items it wrote itself.
  const startedKey = { pk: markerKey.pk, sk: STARTED_SK };
  if (!(await ports.getFresh(startedKey))) {
    const first = await ports.scanFresh();
    if (first.items.length > 0 || first.cursor)
      throw new CopyRefused(
        'the fresh table is not empty and no copy for this run started there; it is not a fresh control generation',
      );
    const started: AttrMap = {
      pk: { S: startedKey.pk },
      sk: { S: startedKey.sk },
      kind: { S: 'restore-control-copy-started' },
      startedAt: { S: ports.now().toISOString() },
    };
    if ((await ports.putFresh(started)) === 'exists')
      throw new CopyRefused(`${label(startedKey)} appeared while the copy started`);
  }

  const copied = new Map<string, string>();
  const setAside: SetAside[] = [];
  let setAsideCount = 0;
  let alreadyCopied = 0;
  let cursor: AttrMap | undefined;
  do {
    const page = await ports.scanSource(cursor);
    for (const item of page.items) {
      const key = keyOf(item);
      // This run's own items cannot be in the source; nothing of a run is ever copied into itself.
      if (key.pk === markerKey.pk)
        throw new CopyRefused(`the source already holds items of run ${runId}`);
      // An earlier restore's markers say that a copy was made into the table they are in. This one
      // is not that table, so they would vouch for a copy that never happened.
      if (key.pk.startsWith('REBUILD#') && (key.sk === MARKER_SK || key.sk === STARTED_SK))
        continue;
      const reason = await setAsideReason(ports, key, item);
      if (reason) {
        setAsideCount++;
        if (setAside.length < MAX_LISTED) setAside.push({ ...key, reason });
        continue;
      }
      const digest = itemDigest(item);
      if ((await ports.putFresh(item)) === 'exists') {
        const there = await ports.getFresh(key);
        if (!there || itemDigest(there) !== digest)
          throw new CopyRefused(`${label(key)} is already in the fresh table, with other content`);
        alreadyCopied++;
      }
      copied.set(label(key), digest);
    }
    cursor = page.cursor;
  } while (cursor);

  // The fresh table must now hold exactly what was copied: nothing missing, changed, or extra.
  let seen = 0;
  cursor = undefined;
  do {
    const page = await ports.scanFresh(cursor);
    for (const item of page.items) {
      const key = keyOf(item);
      if (key.pk === startedKey.pk && key.sk === startedKey.sk) continue;
      const want = copied.get(label(key));
      if (want === undefined)
        throw new CopyRefused(`${label(key)} is in the fresh table but not in the source`);
      if (itemDigest(item) !== want)
        throw new CopyRefused(`${label(key)} differs from its source after the copy`);
      seen++;
    }
    cursor = page.cursor;
  } while (cursor);
  if (seen !== copied.size)
    throw new CopyRefused(`${copied.size} items were copied but the fresh table holds ${seen}`);

  const report: ControlCopyReport = {
    runId,
    copied: copied.size,
    alreadyCopied,
    setAsideCount,
    setAside,
    digest: createHash('sha256')
      .update([...copied.values()].sort().join('\n'))
      .digest('hex'),
    copiedAt: ports.now().toISOString(),
  };
  const marker: AttrMap = {
    pk: { S: markerKey.pk },
    sk: { S: markerKey.sk },
    kind: { S: 'restore-control-copy' },
    report: { S: JSON.stringify(report) },
  };
  if ((await ports.putFresh(marker)) === 'exists')
    throw new CopyRefused(`${label(markerKey)} appeared while the copy ran`);
  return report;
}
