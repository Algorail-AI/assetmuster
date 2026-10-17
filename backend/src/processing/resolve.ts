/**
 * Resolution (ADR-0017 section 4): which asset, if any, an observation describes.
 *
 * Reads go through `ResolveReads` and are all strong. For each weak value an applicable rule
 * consults, the guard is read before its holders, so an unchanged guard at commit proves the
 * holder set is still current (section 3). The outcome is a plan of exactly what was read, so
 * the decision transaction can check or bump every one of those reads.
 */
import { createHash } from 'node:crypto';
import type { CompiledSchema, NormalizedIdentifier, NormalizedObservation } from '@muster/shared';
import { identifierPk } from './keys.js';
import {
  HOLDER_PROBE_LIMIT,
  MAX_LISTED_CANDIDATES,
  MAX_SOURCES_PER_ASSET,
  MAX_WEAK_HOLDERS,
  type Head,
  type HolderRecord,
  type ParkedSummary,
  type RuleSummary,
} from './model.js';

export interface ResolveReads {
  /** Strong `GetItem` of `ID#…` / `CLAIM`. */
  getClaim(idPk: string): Promise<HolderRecord | undefined>;
  /** Strong `GetItem` of `ID#…` / `GUARD`; 0 when absent. */
  getGuard(idPk: string): Promise<number>;
  /** The weak-holder probe: a strong query of `ASSET#` items, at most `limit`. */
  probeHolders(idPk: string, limit: number): Promise<HolderRecord[]>;
  /** Strong `GetItem` of the asset head. */
  getHead(assetId: string): Promise<Head | undefined>;
}

/** What resolution read about one identifier value. */
export interface IdentifierRead {
  identifier: NormalizedIdentifier;
  idPk: string;
  /** Strong: the claim, if any. */
  claim?: HolderRecord;
  /** Weak: the guard generation read first, then the holders. */
  guard?: number;
  holders?: HolderRecord[];
  /** Weak: more holders than the probe limit. */
  truncated?: boolean;
  /** Weak: an applicable rule consulted this value, so its guard is checked at commit. */
  consulted: boolean;
}

export type Resolution =
  | { kind: 'new'; reads: IdentifierRead[] }
  | { kind: 'match'; assetId: string; head: Head; rule: string; reads: IdentifierRead[] }
  | { kind: 'parked'; parked: ParkedSummary; reads: IdentifierRead[]; checkedHeads: Head[] };

/** UTF-8 byte order, which DynamoDB uses for keys and this pipeline uses everywhere. */
export function byteCompare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function applicableRules(schema: CompiledSchema, obs: NormalizedObservation) {
  const present = new Set(obs.identifiers.map((i) => i.type));
  return schema.correlationRules.filter(
    (r) =>
      (!r.assetTypes || r.assetTypes.includes(obs.assetType)) &&
      r.identifiers.every((t) => present.has(t)),
  );
}

type Qualification = 'yes' | 'no' | 'ambiguous';

/** Under `match: exact`, a holder qualifies only if it has seen this raw spelling (section 3). */
function qualifies(holder: HolderRecord, raw: string, exact: boolean): Qualification {
  if (!exact || holder.raws.includes(raw)) return 'yes';
  return holder.rawOverflow ? 'ambiguous' : 'no';
}

export async function resolve(
  schema: CompiledSchema,
  obs: NormalizedObservation,
  reads: ResolveReads,
): Promise<Resolution> {
  const rules = applicableRules(schema, obs);
  const consultedTypes = new Set(rules.flatMap((r) => r.identifiers));

  // Every identifier the observation carries is read: strong claims are mandatory evidence, and
  // weak values need their holders so the decision can write lookups correctly. Weak values are
  // read guard first, then holders (section 3).
  const identifierReads: IdentifierRead[] = [];
  for (const identifier of obs.identifiers) {
    const idPk = identifierPk(identifier);
    if (identifier.strength === 'strong') {
      const claim = await reads.getClaim(idPk);
      identifierReads.push({
        identifier,
        idPk,
        consulted: consultedTypes.has(identifier.type),
        ...(claim ? { claim } : {}),
      });
    } else {
      const guard = await reads.getGuard(idPk);
      const probed = await reads.probeHolders(idPk, HOLDER_PROBE_LIMIT);
      identifierReads.push({
        identifier,
        idPk,
        guard,
        holders: probed.slice(0, MAX_WEAK_HOLDERS),
        truncated: probed.length > MAX_WEAK_HOLDERS,
        consulted: consultedTypes.has(identifier.type),
      });
    }
  }
  const byType = new Map(identifierReads.map((r) => [r.identifier.type, r]));

  // Each applicable rule's candidate set: the intersection, over its identifier types, of the
  // assets holding that value.
  const summaries: RuleSummary[] = [];
  const ruleSets: { rule: string; set: Set<string> }[] = [];
  let anyTruncated = false;
  let anyAmbiguousRaw = false;
  for (const rule of rules) {
    const exact = rule.match === 'exact';
    let set: Set<string> | undefined;
    let truncated = false;
    let ambiguousRaw = false;
    for (const type of rule.identifiers) {
      const r = byType.get(type)!;
      const raw = r.identifier.value;
      const holders = r.identifier.strength === 'strong' ? (r.claim ? [r.claim] : []) : r.holders!;
      if (r.truncated) truncated = true;
      const qualified = new Set<string>();
      for (const h of holders) {
        const q = qualifies(h, raw, exact);
        if (q === 'yes') qualified.add(h.assetId);
        if (q === 'ambiguous') ambiguousRaw = true;
      }
      set = set ? new Set([...set].filter((a) => qualified.has(a))) : qualified;
    }
    if (truncated) anyTruncated = true;
    if (ambiguousRaw) anyAmbiguousRaw = true;
    // A truncated set is never intersected or counted as complete.
    const finalSet = truncated ? new Set<string>() : (set ?? new Set<string>());
    ruleSets.push({ rule: rule.name, set: finalSet });
    summaries.push({
      rule: rule.name,
      count: finalSet.size,
      ...(truncated ? { truncated: true as const } : {}),
      ...(ambiguousRaw ? { ambiguousRaw: true as const } : {}),
    });
  }

  // Candidates: every rule's set, plus every strong identifier's owner, whether or not a rule
  // names that type. An existing claim is mandatory identity evidence.
  const candidates = new Set<string>();
  for (const { set } of ruleSets) for (const a of set) candidates.add(a);
  for (const r of identifierReads) if (r.claim) candidates.add(r.claim.assetId);
  const sorted = [...candidates].sort(byteCompare);

  const park = (reason: ParkedSummary['reason'], checkedHeads: Head[] = []): Resolution => ({
    kind: 'parked',
    reads: identifierReads,
    checkedHeads,
    parked: {
      reason,
      candidates: sorted.slice(0, MAX_LISTED_CANDIDATES),
      rules: summaries,
      ...(anyTruncated
        ? { truncated: true as const, countAtLeast: MAX_WEAK_HOLDERS + 1 }
        : {
            total: sorted.length,
            candidatesHash: createHash('sha256').update(JSON.stringify(sorted)).digest('hex'),
          }),
    },
  });

  if (anyTruncated) return park('holder-overflow');
  if (anyAmbiguousRaw) return park('ambiguous-raw');
  // Retirement (section 5) is not part of the schema format yet, so no type is retired.
  if (sorted.length === 0) return { kind: 'new', reads: identifierReads };
  if (sorted.length > 1) return park('ambiguous');

  const assetId = sorted[0]!;
  const head = await reads.getHead(assetId);
  // A claim or lookup pointing at an asset with no head is impossible outside corruption.
  if (!head) throw new Error(`candidate asset ${assetId} has no head`);
  if (head.assetType !== obs.assetType) return park('other-asset-type');
  if (!head.sources.includes(obs.sourceId) && head.sources.length >= MAX_SOURCES_PER_ASSET)
    return park('source-limit', [head]);

  const winner = ruleSets.find((r) => r.set.size > 0)?.rule;
  const strongTypes = identifierReads
    .filter((r) => r.claim)
    .map((r) => r.identifier.type)
    .sort(byteCompare);
  return {
    kind: 'match',
    assetId,
    head,
    rule: winner ?? `strong-claim:${strongTypes[0]}`,
    reads: identifierReads,
  };
}

/** Merge a raw spelling into a holder's set: the byte-smallest 8, order-independent (section 3). */
export function mergeRaws(
  existing: { raws: string[]; rawOverflow?: true } | undefined,
  raw: string,
  limit: number,
): { raws: string[]; rawOverflow?: true; changed: boolean } {
  const before = existing?.raws ?? [];
  const all = [...new Set([...before, raw])].sort(byteCompare);
  const raws = all.slice(0, limit);
  const overflow = existing?.rawOverflow === true || all.length > limit;
  const changed =
    !existing ||
    raws.length !== before.length ||
    raws.some((r, i) => r !== before[i]) ||
    overflow !== (existing.rawOverflow === true);
  return { raws, ...(overflow ? { rawOverflow: true as const } : {}), changed };
}
