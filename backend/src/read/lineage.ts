/**
 * Lineage (ADR-0012, ADR-0017 section 5): for the active schema revision R, since which revision
 * each asset type and field has meant what it means now. The read paths use it to withhold a value
 * that cannot be verified as recorded under a field's current definition, since the name may have
 * meant something else before, and search to refuse a filter or sort on such a field.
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
 * when a read fails or time runs out, so the next request goes on from there. Within a round, the
 * first read to fail cancels the others and is the one reported. Time is checked after every
 * round, the last included: a walk that ends past its deadline answers nothing, and the next
 * request uses what it read. Revisions never change once activated (the trust assumption in
 * ADR-0017 section 4), so nothing is read twice; when the active revision moves on, only the new
 * ones are read.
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

/**
 * Why an older revision cannot be used: read successfully, it was not there, it named another
 * version, or its document did not compile.
 */
export type UnusableRevision = 'missing' | 'mislabelled' | 'does-not-compile';

/** What the walk gets for an older revision: its compiled schema, or unknown history and why. */
export type LineageRevision = CompiledSchema | { readonly unusable: UnusableRevision };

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
  /**
   * Called when an unusable revision is applied, so the read can say why fields count as broken.
   * Revisions are applied strictly in order and never twice, so this comes once per revision
   * for as long as the walk is kept, however often a failed round read it, and nothing needs
   * remembering to make it so.
   */
  onUnusable?: (revision: number, reason: UnusableRevision) => void;
}

/** The running result, kept per function instance by the read store. */
export class LineageWalk {
  private readonly maxPairs: number;
  private readonly onLimit: () => void;
  private readonly onUnusable: (revision: number, reason: UnusableRevision) => void;
  /** The last revision applied. */
  private at = 0;
  /**
   * The highest revision ever applied, kept when the walk starts over: revisions never change,
   * so an unusable one is reported once per instance, however often it is walked again.
   */
  private examinedThrough = 0;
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
    this.onUnusable = options.onUnusable ?? (() => undefined);
  }

  /**
   * The lineage under `active`, whose compiled schema is given. Older revisions come from `read`,
   * strongly consistent and under the deadline it is handed: `deadline`, which a round also
   * cancels once one of its reads has failed. The first read of a round to fail, in time, is
   * thrown once the rest have settled; running out of `deadline`, before a round or after one,
   * the last included, is ReadDeadline. Either way, every revision applied before it is kept.
   */
  async lineage(
    active: number,
    compiled: CompiledSchema,
    read: (revision: number, deadline: Deadline) => Promise<LineageRevision>,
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
      const settled = await this.round(numbers, active, compiled, read, deadline);
      // In order, each onto the one before it only, up to the first that failed: a walk started
      // over meanwhile skips it.
      for (const [i, s] of settled.results.entries()) {
        if (s.status === 'rejected') break;
        const n = numbers[i]!;
        if (this.at === n - 1 && this.overflowAt === undefined) this.apply(n, s.value);
      }
      if (settled.failed) throw settled.failed.error;
      // A round that ended past the deadline is kept, but nothing is returned from it.
      if (deadline.expired()) throw new ReadDeadline();
    }
  }

  /**
   * One round of reads, each under `deadline` and the round's own cancellation. The first to
   * fail, when it fails, cancels the rest, so they settle at once rather than run on to the
   * deadline; every read has settled before this returns, so none outlives the request.
   */
  private async round(
    numbers: number[],
    active: number,
    compiled: CompiledSchema,
    read: (revision: number, deadline: Deadline) => Promise<LineageRevision>,
    deadline: Deadline,
  ) {
    const cancel = new AbortController();
    const within: Deadline = {
      expired: () => deadline.expired(),
      signal: AbortSignal.any([deadline.signal, cancel.signal]),
    };
    let failed: { error: unknown } | undefined;
    // Each read starts inside its own promise, so even one that throws at once is settled with
    // the rest rather than leaving them running.
    const one = async (n: number) => (n === active ? compiled : read(n, within));
    const results = await Promise.allSettled(
      numbers.map((n) =>
        one(n).catch((error: unknown) => {
          if (!failed) {
            failed = { error };
            // Told now, before the rest settle: the moment of the first failure, not the last,
            // decides how a caller classifies it.
            deadline.noteFailure?.();
            cancel.abort();
          }
          throw error;
        }),
      ),
    );
    return { results, failed: failed as { error: unknown } | undefined };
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
    const firstTime = n > this.examinedThrough;
    if (firstTime) this.examinedThrough = n;
    this.at = n;
    // Nothing shows what an unknown revision held: every run ends here, and every later one is
    // broken, a pair never seen before included.
    if ('unusable' in revision) {
      this.gap = true;
      if (firstTime) this.onUnusable(n, revision.unusable);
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
