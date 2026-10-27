/**
 * The processing pipeline's records (ADR-0017 sections 3 and 6), as the code sees them.
 */
import type { NormalizedObservation } from '@muster/shared';
import type { OccurrenceId } from './keys.js';

/** Decision payload format; the validator accepts every known value. */
export const DECISION_FORMAT = 1;
/** Which resolver code decided. Recorded, never compared. */
export const RESOLVER_VERSION = 'resolver-1';
/**
 * The merge engine's version. Part of every target key; the deployment-time `MERGEENGINE`
 * activation marker (section 11) arrives with the re-merge pass (section 7). `merge-2` writes
 * the field index; a record merged by `merge-1` has none, so its next merge puts every entry.
 */
export const MERGE_ENGINE_VERSION = 'merge-2';
/** Most index entries one merge may delete plus put: 40 indexed fields, each replaced (data-model 6.5). */
export const MAX_INDEX_CHANGES = 80;

/** An asset may have views from at most this many sources (section 6). */
export const MAX_SOURCES_PER_ASSET = 20;
/** More holders than this for one weak value parks the observation (section 4). */
export const MAX_WEAK_HOLDERS = 25;
/** The weak-holder probe reads one more than the limit, to see overflow. */
export const HOLDER_PROBE_LIMIT = MAX_WEAK_HOLDERS + 1;
/** A claim or lookup keeps this many byte-smallest raw spellings (section 3). */
export const MAX_RAW_SPELLINGS = 8;
/** Fold works in chunks of at most this many generations (section 6). */
export const FOLD_CHUNK = 100;
/** A parked decision lists at most this many candidates. */
export const MAX_LISTED_CANDIDATES = 25;
/** The current record above this size is published as a blocked envelope (data-model 6.4). */
export const MAX_CURRENT_RECORD_BYTES = 380 * 1024;

export interface Occurrence extends OccurrenceId {
  observation: NormalizedObservation;
  receivedAt: string;
  hotUntil: number;
}

export interface RuleSummary {
  rule: string;
  /** Holders in the rule's candidate set (intersection). */
  count: number;
  /** A weak value in this rule had more holders than the probe reads. */
  truncated?: true;
  /** An exact-match rule met a holder whose raw spellings overflowed. */
  ambiguousRaw?: true;
}

export interface ParkedSummary {
  /** Why it was parked, machine-readable. */
  reason:
    | 'ambiguous'
    | 'other-asset-type'
    | 'holder-overflow'
    | 'ambiguous-raw'
    | 'source-limit'
    | 'retired-asset-type';
  /** Up to 25 candidates in asset-id byte order. */
  candidates: string[];
  rules: RuleSummary[];
  /** Total candidate count and SHA-256 of the sorted list, only when every holder set was complete. */
  total?: number;
  candidatesHash?: string;
  truncated?: true;
  countAtLeast?: number;
}

interface DecisionBase extends OccurrenceId {
  receivedAt: string;
  observedAt: string;
  evidenceDigest: string;
  schemaRevision: string;
  decidedAt: string;
  decisionFormat: typeof DECISION_FORMAT;
  resolverVersion: string;
  /** decidedAt plus the hot window, epoch seconds, frozen (section 3). */
  hotUntil: number;
  rule: string;
  reasons: string[];
}

export interface AssignedDecision extends DecisionBase {
  kind: 'assigned';
  assetId: string;
  /** True when this decision created the asset. */
  created: boolean;
}

export interface ParkedDecision extends DecisionBase {
  kind: 'parked';
  parked: ParkedSummary;
}

export type Decision = AssignedDecision | ParkedDecision;

/** A strong claim or weak lookup: its owner and the raw spellings seen. */
export interface HolderRecord {
  assetId: string;
  raws: string[];
  rawOverflow?: true;
  /** Claims only: compare-and-swap version. */
  version?: number;
}

export interface Head {
  assetId: string;
  assetType: string;
  headShard: string;
  sources: string[];
  assignGen: number;
  foldedGen: number;
  viewsVersion: number;
  mergeGen: number;
  mergedState?: MergeState;
  mergeBlocked?: MergeState;
}

export interface MergeState {
  viewsVersion: number;
  foldedGen: number;
  targetKey: string;
}

/** A pending marker: generation `gen` of `assetId` awaits folding. */
export interface PendingMarker {
  gen: number;
  sourceId: string;
  /** The occurrence the ledger entry names. */
  occurrence: OccurrenceId & { receivedAt: string; observedAt: string };
}

/** The order key's parts, from the origin of an occurrence (section 6). */
export interface Origin {
  observationId: string;
  observedAt: string;
  receivedAt: string;
  seq: string;
  schemaRevision: string;
  schemaVersion: string;
}

/** One field register: the winning value, or a tombstone, and the winning occurrence. */
export type FieldRegister = { i: string; v: unknown } | { i: string; tomb: true };

export interface SourceView {
  sourceId: string;
  /** Field name -> register. */
  values: Record<string, FieldRegister>;
  /** instance -> origin, for every referenced occurrence. */
  origins: Record<string, Origin>;
  /** The latest-observation register: an instance. */
  latest?: string;
  /** The artifact register: the winning list and its instance. */
  artifacts?: { i: string; list: NonNullable<NormalizedObservation['artifacts']> };
  /** Compare-and-swap versions of the three items, as read (0 when absent). */
  versions: { VALUES: number; ORIGINS: number; ARTIFACTS: number };
}
