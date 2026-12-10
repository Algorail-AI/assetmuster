/**
 * Keys the processing pipeline reads and writes (ADR-0017 sections 2, 3 and 6; data-model 6.3).
 * Every data-derived component is key-encoded, so an id containing `#` or `%` cannot change a
 * key's shape.
 */
import { createHash } from 'node:crypto';
import {
  canonicalJson,
  encodeKeyComponent,
  OBSERVATION_ID_PATTERN,
  SOURCE_ID_PATTERN,
  type NormalizedIdentifier,
} from '@muster/shared';
import { isUlid } from '../ids.js';
import { keyRef } from '../keys.js';

const enc = encodeKeyComponent;

/**
 * What a log line may say about an occurrence read back from a shard index: its parts when each
 * has the form ingest gives it, and otherwise only a reference to the key it came from, since a
 * damaged key's text could be anything. Processing itself is unchanged either way.
 */
export function occurrenceLogFields(
  occ: OccurrenceId,
  key: { pk: string; sk: string },
): Record<string, string> {
  return occurrenceIsWellFormed(occ)
    ? { sourceId: occ.sourceId, observationId: occ.observationId, instance: occ.instance }
    : { key: keyRef(key) };
}

/** Whether every part of an occurrence has the form ingest gives it. */
export function occurrenceIsWellFormed(occ: OccurrenceId): boolean {
  return (
    occ.sourceId.length <= 64 &&
    SOURCE_ID_PATTERN.test(occ.sourceId) &&
    OBSERVATION_ID_PATTERN.test(occ.observationId) &&
    isUlid(occ.instance)
  );
}

/** The same for an asset head's key: the asset id when it is a ULID, as Muster mints them. */
export function assetLogFields(
  assetId: string,
  key: { pk: string; sk: string },
): Record<string, string> {
  return isUlid(assetId) ? { assetId } : { key: keyRef(key) };
}

/** 12-digit zero-padded generation, so byte order is numeric order (section 0). */
export function gen12(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0 || n > 999_999_999_999)
    throw new Error(`generation ${n} is outside 0..999,999,999,999`);
  return String(n).padStart(12, '0');
}

/** A letter and two digits: the first byte of the SHA-256 of `identity`, modulo 16 (section 0). */
export function shardOf(letter: string, identity: unknown): string {
  const b = createHash('sha256').update(canonicalJson(identity)).digest()[0]!;
  return `${letter}${String(b % 16).padStart(2, '0')}`;
}

/** The 16 shard labels of one letter, `<letter>00` to `<letter>15` (section 0). */
const shardLabels = (letter: string): readonly string[] =>
  Array.from({ length: 16 }, (_, i) => `${letter}${String(i).padStart(2, '0')}`);

/** The head shards, `H00` to `H15`: the `byHead` index's partitions (ADR-0017 section 7). */
export const HEAD_SHARDS = shardLabels('H');

/**
 * The decision shards of `byArchivePending`, `D00` to `D15`: decisions not yet copied to S3,
 * which only the decision-archive sweep walks (ADR-0017 sections 10 and 12).
 */
export const DECISION_ARCHIVE_SHARDS = shardLabels('D');

/**
 * The projection shards, `Q00` to `Q15`: the `byProjectPending` index's partitions, assets not
 * yet merged since their last decision, which only the projection sweep walks (section 12).
 */
export const PROJECT_PENDING_SHARDS = shardLabels('Q');

export interface OccurrenceId {
  sourceId: string;
  observationId: string;
  instance: string;
}

export const occurrenceIdentity = (o: OccurrenceId) => [o.sourceId, o.observationId, o.instance];

/** Undo `encodeKeyComponent`: `%23` is `#`, `%25` is `%`. */
function decodeKeyComponent(v: string): string {
  return v.replace(/%23/g, '#').replace(/%25/g, '%');
}

/**
 * The occurrence a to-do's key names (`TODO#<sourceId>#<observationId>` / `<instance>`, ADR-0017
 * section 2), or undefined when the key is not a to-do's. Used by the stream consumer and the
 * to-do sweep alike.
 */
export function todoOccurrenceOfKey(pk: string | undefined, sk: string | undefined) {
  if (!pk?.startsWith('TODO#') || !sk) return undefined;
  const parts = pk.slice('TODO#'.length).split('#');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  return {
    sourceId: decodeKeyComponent(parts[0]),
    observationId: decodeKeyComponent(parts[1]),
    instance: sk,
  } satisfies OccurrenceId;
}

/**
 * The occurrence a decision's key names (`DECAUTO#<sourceId>#<observationId>` / `<instance>`,
 * the inverse of `processingKeys.decision`), or undefined when the key is not a decision's.
 */
export function decisionOccurrenceOfKey(pk: string | undefined, sk: string | undefined) {
  if (!pk?.startsWith('DECAUTO#') || !sk) return undefined;
  const parts = pk.slice('DECAUTO#'.length).split('#');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  return {
    sourceId: decodeKeyComponent(parts[0]),
    observationId: decodeKeyComponent(parts[1]),
    instance: sk,
  } satisfies OccurrenceId;
}

/** The asset a head's key names (`ASSET#<assetId>` / `HEAD`), or undefined for any other key. */
export function assetIdOfHeadKey(pk: string | undefined, sk: string | undefined) {
  if (!pk?.startsWith('ASSET#') || sk !== 'HEAD') return undefined;
  const assetId = pk.slice('ASSET#'.length);
  // Asset ids are minted by Muster (ids.ts) and never contain a separator.
  return assetId && !assetId.includes('#') ? assetId : undefined;
}

/** The `ID#…` partition of an identifier value: type, encoded namespace, normalized value. */
export function identifierPk(i: Pick<NormalizedIdentifier, 'type' | 'namespace' | 'normalized'>) {
  return `ID#${enc(i.type)}#${enc(i.namespace)}#${enc(i.normalized)}`;
}

export const processingKeys = {
  decision: (o: OccurrenceId) => ({
    pk: `DECAUTO#${enc(o.sourceId)}#${enc(o.observationId)}`,
    sk: o.instance,
  }),
  head: (assetId: string) => ({ pk: `ASSET#${assetId}`, sk: 'HEAD' }),
  current: (assetId: string) => ({ pk: `ASSET#${assetId}`, sk: 'CURRENT' }),
  /** One ledger entry per assigned decision, in order-key order within a source. */
  ledger: (assetId: string, o: OccurrenceId & { observedAt: string; receivedAt: string }) => ({
    pk: `ASSET#${assetId}`,
    sk: `LEDGER#${enc(o.sourceId)}#${enc(o.observedAt)}#${enc(o.receivedAt)}#${enc(o.observationId)}#${o.instance}#${SEQ_AUTO}`,
  }),
  pending: (assetId: string, gen: number) => ({ pk: `PENDING#${assetId}`, sk: gen12(gen) }),
  view: (assetId: string, sourceId: string, part: ViewPart) => ({
    pk: `ASSET#${assetId}`,
    sk: `SRC#${enc(sourceId)}#${part}`,
  }),
  claim: (idPk: string) => ({ pk: idPk, sk: 'CLAIM' }),
  guard: (idPk: string) => ({ pk: idPk, sk: 'GUARD' }),
  lookup: (idPk: string, assetId: string) => ({ pk: idPk, sk: `ASSET#${assetId}` }),
  /**
   * One part of a change-log entry (ADR-0017 section 8, as built): a partition per asset, sorted
   * by the merge generation that wrote it, then the part (0 to 2).
   */
  change: (assetId: string, mergeGen: number, part: number) => ({
    pk: `CHANGE#${assetId}`,
    sk: `${gen12(mergeGen)}#${part}`,
  }),
  typeListing: (assetType: string, assetId: string) => ({
    pk: `TYPE#${enc(assetType)}`,
    sk: `ASSET#${assetId}`,
  }),
};

export type ViewPart = 'VALUES' | 'ORIGINS' | 'ARTIFACTS';
export const VIEW_PARTS: readonly ViewPart[] = ['VALUES', 'ORIGINS', 'ARTIFACTS'];

/** Automated decisions carry sequence 0; steward decisions (Phase 3) count up from 1. */
export const SEQ_AUTO = '0000';

/**
 * The review item for a parked occurrence: `REVIEW#<yyyy-mm of receivedAt>` /
 * `<receivedAt>#<reviewId>`, with `reviewId` derived from the occurrence, so the key is
 * deterministic and the orphaned-review check can read it exactly (section 3).
 */
export function reviewKey(o: OccurrenceId & { receivedAt: string }) {
  const reviewId = reviewIdOf(o);
  return { pk: `REVIEW#${o.receivedAt.slice(0, 7)}`, sk: `${o.receivedAt}#${reviewId}`, reviewId };
}

export function reviewIdOf(o: OccurrenceId): string {
  return `R${createHash('sha256')
    .update(canonicalJson(occurrenceIdentity(o)))
    .digest('hex')
    .slice(0, 32)}`;
}

/** Decision S3 copy: `decisions/auto/<sourceId>/<observationId>/<instance>.json` (section 10). */
export function decisionObjectKey(o: OccurrenceId): string {
  const c = (v: string) => enc(v).replaceAll('/', '%2F');
  return `decisions/auto/${c(o.sourceId)}/${c(o.observationId)}/${c(o.instance)}.json`;
}
