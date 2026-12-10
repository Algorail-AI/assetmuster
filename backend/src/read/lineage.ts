/**
 * Lineage (ADR-0012, ADR-0017 section 5): for the active schema revision R, since which revision
 * each asset type and field has meant what it means now. The read paths use it to withhold a value
 * recorded under an earlier definition of a reused field name, and search to refuse a filter or
 * sort on such a field.
 *
 * For a type T and a field f, `since` is the earliest revision from which, in every revision up to
 * R, T exists, f is defined, f applies to T, and f's shape is compatible: the same type, list item
 * type and normalization, except `integer` widened to `number` (also as a list's items), whose
 * stored form does not change. The pair is **unbroken** when it never applied before `since`: f
 * was introduced, T was added, or f's applicability was widened to T, at `since`. Validation has
 * always refused a field that does not apply to an observation's type, so an unbroken pair holds
 * only values recorded under its current definition. It is **broken** when it applied before
 * `since` and then stopped or changed: removed and added again, its type removed and added again,
 * or an incompatible change. A revision that is missing, or present but not usable, is unknown
 * history: every pair is broken from the revision after it, since nothing shows what it held.
 *
 * The walk compares each revision only with the one before it, so it goes forward from revision 1
 * holding only the running result: for each pair that has ever applied, the start of its current
 * run, whether that run is broken, its last shape and the last revision it applied in. It reads
 * older revisions in rounds of LINEAGE_PARALLEL, applies each in order, and keeps what it applied
 * when a read fails or time runs out, so the next request goes on from there. Revisions never
 * change once activated (the trust assumption in ADR-0017 section 4), so nothing is read twice;
 * when the active revision moves on, only the new ones are read.
 *
 * The running result remembers pairs that no longer apply, so a re-add is recognised. It holds at
 * most MAX_LINEAGE_PAIRS. A longer history is never trimmed, since forgetting a removed name would
 * let a re-add pass as new: past the limit, every pair counts as broken from the active revision
 * on, so only values recorded under the active revision itself are shown, and search refuses
 * every field.
 *
 * Nothing here depends on a caller, and what a caller gets cannot change what is kept.
 */
import type { CompiledSchema, FieldDefinition } from '@muster/shared';
import { ReadDeadline, type Deadline } from './service.js';

/** The most (asset type, field) pairs the running result keeps: a few megabytes. */
export const MAX_LINEAGE_PAIRS = 100_000;
/** Older revisions read at once. */
export const LINEAGE_PARALLEL = 8;

/** One pair's lineage under the active revision. */
export interface FieldLineage {
  /** The first revision of the pair's current run. */
  readonly since: number;
  /** The pair applied before `since` under a definition that ended. */
  readonly broken: boolean;
}

/** What the walk gets for an older revision: its compiled schema, or unknown history. */
export type LineageRevision = CompiledSchema | 'unknown';

/** The lineage of every pair that applies under one active revision. Immutable. */
export class Lineage {
  /** Per type, per field: `since`, negative when the pair is broken. */
  readonly #pairs: ReadonlyMap<string, ReadonlyMap<string, number>>;

  constructor(
    /** The active revision this lineage is for. */
    readonly revision: number,
    pairs: ReadonlyMap<string, ReadonlyMap<string, number>>,
    /** The history passed the pair limit: every pair is broken from `revision`. */
    readonly overflowed = false,
  ) {
    this.#pairs = pairs;
    Object.freeze(this);
  }

  /** The pair's lineage, or undefined when the field does not apply to the type under it. */
  of(assetType: string, field: string): FieldLineage | undefined {
    if (this.overflowed) return Object.freeze({ since: this.revision, broken: true });
    const since = this.#pairs.get(assetType)?.get(field);
    if (since === undefined) return undefined;
    return Object.freeze(since > 0 ? { since, broken: false } : { since: -since, broken: true });
  }
}

/** A field's stored shape: type, list item type and normalization. */
const shapeOf = (f: FieldDefinition) => `${f.type}|${f.items ?? ''}|${f.normalization}`;

/** True when a value stored under `previous` reads the same under `next` (ADR-0017 section 5). */
function compatible(previous: string, next: FieldDefinition): boolean {
  if (previous === shapeOf(next)) return true;
  // integer to number: the stored form does not change. Nothing else widens.
  if (next.type === 'number') return previous === `integer||${next.normalization}`;
  if (next.type === 'list' && next.items === 'number')
    return previous === `list|integer|${next.normalization}`;
  return false;
}

interface Pair {
  since: number;
  broken: boolean;
  shape: string;
  /** The last revision the pair applied in. */
  last: number;
}

export interface LineageWalkOptions {
  /** The pair limit; tests lower it. */
  maxPairs?: number;
  /** Called once when the history passes the pair limit, so the read can log it. */
  onLimit?: () => void;
}

/** The running result, kept per function instance by the read store. */
export class LineageWalk {
  private readonly maxPairs: number;
  private readonly onLimit: () => void;
  /** The last revision applied. */
  private at = 0;
  /** A revision before `at` was unknown history. */
  private gap = false;
  /** The revision at which the pair limit was passed. */
  private overflowAt: number | undefined;
  private pairs = new Map<string, Map<string, Pair>>();
  private count = 0;
  private result: Lineage | undefined;

  constructor(options: LineageWalkOptions = {}) {
    this.maxPairs = options.maxPairs ?? MAX_LINEAGE_PAIRS;
    this.onLimit = options.onLimit ?? (() => undefined);
  }

  /**
   * The lineage under `active`, whose compiled schema is given. Older revisions come from `read`,
   * strongly consistent and under `deadline`: a read that fails is thrown, and the deadline is
   * ReadDeadline. Either way, every revision applied before it is kept.
   */
  async lineage(
    active: number,
    compiled: CompiledSchema,
    read: (revision: number) => Promise<LineageRevision>,
    deadline: Deadline,
  ): Promise<Lineage> {
    for (;;) {
      if (this.result?.revision === active) return this.result;
      // The pointer never moves back, short of an operator rewriting it: start again.
      if (this.at > active) this.reset();
      if (this.overflowAt !== undefined) {
        this.result = new Lineage(active, new Map(), true);
        return this.result;
      }
      if (this.at === active) {
        this.result = this.snapshot(active);
        return this.result;
      }
      if (deadline.expired()) throw new ReadDeadline();
      const from = this.at + 1;
      const numbers = Array.from(
        { length: Math.min(active, from + LINEAGE_PARALLEL - 1) - from + 1 },
        (_, i) => from + i,
      );
      // Every read of the round settles before anything else happens, so none runs on.
      const settled = await Promise.allSettled(
        numbers.map((n) => (n === active ? Promise.resolve(compiled) : read(n))),
      );
      for (const [i, s] of settled.entries()) {
        if (s.status === 'rejected') throw s.reason;
        // In order, each onto the one before it only: a walk started over meanwhile skips it.
        const n = numbers[i]!;
        if (this.at === n - 1 && this.overflowAt === undefined) this.apply(n, s.value);
      }
    }
  }

  private reset(): void {
    this.at = 0;
    this.gap = false;
    this.overflowAt = undefined;
    this.pairs = new Map();
    this.count = 0;
    this.result = undefined;
  }

  private apply(n: number, revision: LineageRevision): void {
    this.at = n;
    // Nothing shows what an unknown revision held: every run ends here, and every later one is
    // broken, a pair never seen before included.
    if (revision === 'unknown') {
      this.gap = true;
      return;
    }
    for (const assetType of revision.assetTypes.keys()) {
      let fields = this.pairs.get(assetType);
      for (const field of revision.fieldsByAssetType.get(assetType) ?? []) {
        const pair = fields?.get(field.name);
        if (!pair) {
          if (this.count >= this.maxPairs) return this.overflow(n);
          if (!fields) {
            fields = new Map();
            this.pairs.set(assetType, fields);
          }
          fields.set(field.name, { since: n, broken: this.gap, shape: shapeOf(field), last: n });
          this.count++;
          continue;
        }
        // Applied in the revision before and compatible with it: the run goes on. Otherwise it
        // applied at some earlier time, and a new run starts here, broken.
        if (pair.last !== n - 1 || !compatible(pair.shape, field)) {
          pair.since = n;
          pair.broken = true;
        }
        pair.shape = shapeOf(field);
        pair.last = n;
      }
    }
  }

  private overflow(n: number): void {
    this.overflowAt = n;
    this.pairs = new Map();
    this.count = 0;
    this.onLimit();
  }

  /** The pairs that apply under `active`, copied: what is kept goes on changing. */
  private snapshot(active: number): Lineage {
    const out = new Map<string, Map<string, number>>();
    for (const [assetType, fields] of this.pairs) {
      for (const [name, pair] of fields) {
        if (pair.last !== active) continue;
        let m = out.get(assetType);
        if (!m) {
          m = new Map();
          out.set(assetType, m);
        }
        m.set(name, pair.broken ? -pair.since : pair.since);
      }
    }
    return new Lineage(active, out);
  }
}
