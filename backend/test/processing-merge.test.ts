import { canonicalJson, compileSchema, type NormalizedObservation } from '@muster/shared';
import { describe, expect, it } from 'vitest';
import { blockedEnvelope, mergeRecord, targetKeyOf } from '../src/processing/merge.js';
import type { Occurrence, SourceView } from '../src/processing/model.js';
import type { FrozenSchema } from '../src/processing/ports.js';
import {
  validateDecision,
  validateStoredObservation,
  ValidationFailure,
} from '../src/processing/validate.js';
import { applyOccurrence, emptyView } from '../src/processing/views.js';
import type { SourceRecord } from '../src/store/types.js';

const t = (min: number) => `2026-10-17T10:${String(min).padStart(2, '0')}:00.000000000Z`;

function occ(
  sourceId: string,
  n: number,
  attributes: Record<string, unknown>,
  over: Partial<NormalizedObservation> = {},
): Occurrence {
  const observation: NormalizedObservation = {
    sourceId,
    observationId: `o-${n}`,
    observedAt: t(n),
    receivedAt: t(n),
    assetType: 'thing',
    observationMode: 'patch',
    // As ingestion freezes it: a patch without an explicit scope is scoped to what it carries.
    scope: Object.keys(attributes),
    identifiers: [],
    attributes,
    artifacts: [],
    schemaVersion: '1.0',
    schemaRevision: '1',
    sourceRegistryVersion: 'r',
    ...over,
  };
  return {
    sourceId,
    observationId: observation.observationId,
    instance: `01JI${String(n).padStart(22, '0')}`,
    receivedAt: observation.receivedAt,
    hotUntil: 1,
    observation,
  };
}

describe('source views (last-writer-wins registers)', () => {
  it('patch sets only what it carries, including an explicit null', () => {
    const v = emptyView('s');
    applyOccurrence(v, occ('s', 1, { a: 1, b: 2 }));
    applyOccurrence(v, occ('s', 2, { b: null }));
    expect(v.values.a).toEqual({ i: occ('s', 1, {}).instance, v: 1 });
    expect(v.values.b).toEqual({ i: occ('s', 2, {}).instance, v: null });
  });

  it('snapshot retracts fields in scope that it does not carry', () => {
    const v = emptyView('s');
    applyOccurrence(
      v,
      occ('s', 1, { a: 1, b: 2 }, { observationMode: 'snapshot', scope: ['a', 'b'] }),
    );
    applyOccurrence(v, occ('s', 2, { a: 3 }, { observationMode: 'snapshot', scope: ['a', 'b'] }));
    expect(v.values.a).toMatchObject({ v: 3 });
    expect(v.values.b).toEqual({ i: occ('s', 2, {}).instance, tomb: true });
  });

  it('a late arrival of an older observation changes only registers it is the latest touch for', () => {
    const v = emptyView('s');
    applyOccurrence(v, occ('s', 5, { a: 'new' }));
    const changed = applyOccurrence(v, occ('s', 3, { a: 'old', b: 'only-old' }));
    expect(v.values.a).toMatchObject({ v: 'new' });
    expect(v.values.b).toMatchObject({ v: 'only-old' });
    expect(v.latest).toBe(occ('s', 5, {}).instance);
    expect(changed.has('VALUES')).toBe(true);
  });

  it('is idempotent and independent of arrival order', () => {
    const list = [
      occ('s', 1, { a: 1, b: 1 }, { observationMode: 'snapshot', scope: ['a', 'b', 'c'] }),
      occ('s', 2, { c: 2 }),
      occ('s', 3, { a: 3 }),
      occ(
        's',
        4,
        { b: null },
        { artifacts: [{ sha256: 'a'.repeat(64), mediaType: 'text/plain', bytes: 1 }] },
      ),
    ];
    const state = (order: Occurrence[]) => {
      const v = emptyView('s');
      for (const o of order) applyOccurrence(v, o);
      return canonicalJson({
        values: v.values,
        origins: v.origins,
        latest: v.latest,
        artifacts: v.artifacts,
      });
    };
    const forward = state(list);
    expect(state([...list].reverse())).toBe(forward);
    expect(state([list[2]!, list[0]!, list[3]!, list[1]!])).toBe(forward);
    const v = emptyView('s');
    for (const o of list) applyOccurrence(v, o);
    expect(applyOccurrence(v, list[1]!).size).toBe(0);
  });

  it('keeps only referenced origins', () => {
    const v = emptyView('s');
    applyOccurrence(v, occ('s', 1, { a: 1 }));
    applyOccurrence(v, occ('s', 2, { a: 2 }));
    expect(Object.keys(v.origins)).toEqual([occ('s', 2, {}).instance]);
  });
});

const schemaDoc = {
  schemaVersion: '1.0',
  assetTypes: [{ name: 'thing', label: 'Thing' }],
  identifierTypes: [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }],
  fields: [
    { name: 'plain', label: 'p', type: 'string' },
    {
      name: 'listed',
      label: 'l',
      type: 'string',
      merge: { strategy: 'precedence', sourcePriority: ['low'] },
    },
    { name: 'fresh', label: 'f', type: 'string', merge: { strategy: 'freshest' } },
    {
      name: 'auth',
      label: 'a',
      type: 'string',
      merge: { strategy: 'authoritative_only', authoritativeSources: ['named'] },
    },
    { name: 'withDefault', label: 'd', type: 'string', default: 'fallback' },
  ],
};
const schema: FrozenSchema = {
  revision: '1',
  schemaVersion: '1.0',
  compiled: compileSchema(schemaDoc),
};
const reg = (sourceId: string, defaultPriority: number, authoritativeFields: string[] = []) =>
  ({ sourceId, defaultPriority, authoritativeFields }) as SourceRecord;

function viewOf(sourceId: string, ...occs: Occurrence[]): SourceView {
  const v = emptyView(sourceId);
  for (const o of occs) applyOccurrence(v, o);
  return v;
}

function merge(views: SourceView[], regs: SourceRecord[]) {
  return mergeRecord({
    assetId: '01JASSET000000000000000001',
    assetType: 'thing',
    views,
    schema,
    registryVersion: 'R1',
    registrations: new Map(regs.map((r) => [r.sourceId, r])),
  });
}
type Attrs = Record<string, { value: unknown; provenance: Record<string, unknown> }>;

describe('merge', () => {
  it('precedence: higher priority wins, then the later observation, then the smaller source id', () => {
    const high = viewOf('high', occ('high', 1, { plain: 'H' }));
    const low = viewOf('low', occ('low', 2, { plain: 'L' }));
    expect(
      (merge([high, low], [reg('high', 200), reg('low', 100)]).attributes as Attrs).plain!.value,
    ).toBe('H');
    expect(
      (merge([high, low], [reg('high', 100), reg('low', 100)]).attributes as Attrs).plain!.value,
    ).toBe('L');
  });

  it('a field sourcePriority list beats priority', () => {
    const a = viewOf('high', occ('high', 1, { listed: 'H' }));
    const b = viewOf('low', occ('low', 2, { listed: 'L' }));
    expect(
      (merge([a, b], [reg('high', 900), reg('low', 1)]).attributes as Attrs).listed!.value,
    ).toBe('L');
  });

  it('freshest ignores priority', () => {
    const a = viewOf('high', occ('high', 1, { fresh: 'old' }));
    const b = viewOf('low', occ('low', 2, { fresh: 'new' }));
    const r = merge([a, b], [reg('high', 900), reg('low', 1)]).attributes as Attrs;
    expect(r.fresh!.value).toBe('new');
    expect(r.fresh!.provenance.rule).toBe('freshest:fresh');
  });

  it('authoritative_only takes named sources and registrations that grant the field', () => {
    const named = viewOf('named', occ('named', 1, { auth: 'N' }));
    const granted = viewOf('granted', occ('granted', 2, { auth: 'G' }));
    const other = viewOf('other', occ('other', 3, { auth: 'O' }));
    const r = merge(
      [named, granted, other],
      [reg('named', 1), reg('granted', 500, ['auth']), reg('other', 999)],
    );
    expect((r.attributes as Attrs).auth!.value).toBe('G');
    const none = merge([other], [reg('other', 999)]);
    expect((none.attributes as Attrs).auth).toBeUndefined();
  });

  it('applies a schema default only when no source supplies the field; a tombstone is no value', () => {
    const v = viewOf(
      's',
      occ('s', 1, { withDefault: 'x' }, { observationMode: 'snapshot', scope: ['withDefault'] }),
    );
    expect((merge([v], [reg('s', 1)]).attributes as Attrs).withDefault!.value).toBe('x');
    const retracted = viewOf(
      's',
      occ('s', 1, { withDefault: 'x' }, { observationMode: 'snapshot', scope: ['withDefault'] }),
      occ('s', 2, {}, { observationMode: 'snapshot', scope: ['withDefault'] }),
    );
    const r = (merge([retracted], [reg('s', 1)]).attributes as Attrs).withDefault!;
    expect(r).toEqual({
      value: 'fallback',
      provenance: { default: true, rule: 'default:withDefault', schemaRevision: '1' },
    });
  });

  it('an explicit null competes like any value', () => {
    const v = viewOf('s', occ('s', 1, { plain: null }));
    expect((merge([v], [reg('s', 1)]).attributes as Attrs).plain!.value).toBeNull();
  });

  it('orders and de-duplicates artifacts by their full tuple and keeps 50', () => {
    const art = (n: number, uri?: string) => ({
      sha256: n.toString(16).padStart(64, '0'),
      mediaType: 'text/plain',
      bytes: n,
      ...(uri ? { uri } : {}),
    });
    const many = Array.from({ length: 60 }, (_, i) => art(60 - i));
    const a = viewOf('a', occ('a', 1, {}, { artifacts: [...many, art(1, 'z')] }));
    const b = viewOf('b', occ('b', 2, {}, { artifacts: [art(1)] }));
    const arts = merge([a, b], [reg('a', 1), reg('b', 1)]).artifacts as {
      sha256: string;
      uri?: string;
    }[];
    expect(arts).toHaveLength(50);
    expect(arts[0]!.sha256).toBe(art(1).sha256);
    expect(arts[0]!.uri).toBeUndefined(); // an absent element sorts first
    expect(new Set(arts.map((x) => x.sha256)).size).toBe(50);
  });

  it('is deterministic: updatedAt is the latest receipt, not the clock', () => {
    const v = viewOf('s', occ('s', 1, { plain: 'a' }), occ('s', 7, { plain: 'b' }));
    const r1 = merge([v], [reg('s', 1)]);
    const r2 = merge([v], [reg('s', 1)]);
    expect(canonicalJson(r1)).toBe(canonicalJson(r2));
    expect(r1.updatedAt).toBe(t(7));
    expect(r1.lastObservedAt).toBe(t(7));
  });

  it('builds the target key and a bounded blocked envelope', () => {
    expect(targetKeyOf('3', 'R9')).toBe('3|R9|merge-2');
    const env = blockedEnvelope(
      {
        assetId: 'A',
        assetType: 'thing',
        attributes: { x: 1 },
        updatedAt: 'u',
        registryVersion: 'R',
      },
      999,
    );
    expect(env).toMatchObject({
      assetId: 'A',
      blocked: true,
      sizes: { record: 999 },
      updatedAt: 'u',
    });
    expect(env).not.toHaveProperty('attributes');
  });
});

describe('validators', () => {
  const occId = { sourceId: 's', observationId: 'o', instance: '01JI0000000000000000000001' };
  const good = {
    kind: 'assigned',
    ...occId,
    receivedAt: t(1),
    observedAt: t(1),
    evidenceDigest: 'a'.repeat(64),
    schemaRevision: '1',
    decidedAt: '2026-10-17T12:00:00.000Z',
    decisionFormat: 1,
    resolverVersion: 'resolver-1',
    hotUntil: 1,
    rule: 'new',
    reasons: [],
    assetId: '01JASSET000000000000000001',
    created: true,
  };

  it('accepts a well-formed decision and refuses each kind of defect', () => {
    expect(validateDecision(good, occId)).toEqual(good);
    const bad =
      (over: Record<string, unknown>, expected = occId) =>
      () =>
        validateDecision({ ...good, ...over }, expected);
    expect(bad({ instance: 'other' })).toThrow(/different occurrence/);
    expect(bad({}, { ...occId, observationId: 'x' })).toThrow(/different observation/);
    expect(bad({ extra: 1 })).toThrow(/unexpected field/);
    expect(bad({ assetId: 'not-an-id' })).toThrow(/asset id/);
    expect(bad({ decisionFormat: 2 })).toThrow(/format/);
    expect(bad({ evidenceDigest: 'xyz' })).toThrow(/evidenceDigest/);
    expect(bad({ hotUntil: undefined })).toThrow(/hotUntil/);
    expect(bad({ kind: 'merged' })).toThrow(/kind/);
    expect(bad({ rule: 'x'.repeat(50_000) })).toThrow(/40 KB/);
    expect(() => validateDecision(null, occId)).toThrow(ValidationFailure);
  });

  it('checks a stored observation against its occurrence and frozen schema', () => {
    const compiled = compileSchema(schemaDoc);
    const o = occ('s', 1, { plain: 'x' }).observation;
    const item = {
      observation: o,
      receivedAt: o.receivedAt,
      instance: occId.instance,
      hotUntil: 5,
    };
    const id = { ...occId, observationId: o.observationId };
    expect(validateStoredObservation(item, id, compiled, '1').hotUntil).toBe(5);
    expect(() =>
      validateStoredObservation({ ...item, hotUntil: undefined }, id, compiled, '1'),
    ).toThrow(/hotUntil/);
    expect(() => validateStoredObservation(item, id, compiled, '2')).toThrow(/revision/);
    expect(() =>
      validateStoredObservation(
        { ...item, observation: { ...o, assetType: 'nope' } },
        id,
        compiled,
        '1',
      ),
    ).toThrow(/asset type/);
    expect(() =>
      validateStoredObservation(
        {
          ...item,
          observation: {
            ...o,
            identifiers: [
              { type: 'k', strength: 'weak', value: 'v', normalized: 'v', namespace: '' },
            ],
          },
        },
        id,
        compiled,
        '1',
      ),
    ).toThrow(/strength/);
    expect(() =>
      validateStoredObservation(
        { ...item, observation: { ...o, receivedAt: '2026-10-17' } },
        id,
        compiled,
        '1',
      ),
    ).toThrow(/receivedAt/);
  });

  it('holds a stored observation to the rules it was stored under, not to newer admission rules', () => {
    // Stored before ingestion refused clocks running ahead and numbers it cannot keep exactly:
    // observed a day after it was received, with an integer above 2^53. Still evidence.
    const compiled = compileSchema({
      ...schemaDoc,
      fields: [...schemaDoc.fields, { name: 'big', label: 'b', type: 'number' }],
    });
    const o = occ('s', 1, { plain: 'x', big: 2 ** 60 }).observation;
    o.observedAt = '2026-10-18T10:01:00.000000000Z';
    const item = {
      observation: o,
      receivedAt: o.receivedAt,
      instance: occId.instance,
      hotUntil: 5,
    };
    const id = { ...occId, observationId: o.observationId };
    const read = validateStoredObservation(item, id, compiled, '1');
    expect(read.observation.observedAt).toBe('2026-10-18T10:01:00.000000000Z');
    expect(read.observation.attributes.big).toBe(2 ** 60);
  });
});

describe('parked decision validation', () => {
  const occId = { sourceId: 's', observationId: 'o', instance: '01JI0000000000000000000001' };
  const parked = (summary: Record<string, unknown>) => ({
    kind: 'parked',
    ...occId,
    receivedAt: t(1),
    observedAt: t(1),
    evidenceDigest: 'a'.repeat(64),
    schemaRevision: '1',
    decidedAt: 'now',
    decisionFormat: 1,
    resolverVersion: 'resolver-1',
    hotUntil: 1,
    rule: 'parked:ambiguous',
    reasons: ['ambiguous'],
    parked: summary,
  });
  const good = {
    reason: 'ambiguous',
    candidates: [],
    rules: [{ rule: 'r', count: 2 }],
    total: 2,
    candidatesHash: 'c'.repeat(64),
  };

  it('accepts a complete or a truncated summary, and nothing in between', () => {
    expect(() => validateDecision(parked(good), occId)).not.toThrow();
    expect(() =>
      validateDecision(
        parked({
          reason: 'holder-overflow',
          candidates: [],
          rules: [],
          truncated: true,
          countAtLeast: 26,
        }),
        occId,
      ),
    ).not.toThrow();
    for (const bad of [
      { candidates: [] },
      { ...good, reason: 'whim' },
      { ...good, total: undefined },
      { ...good, truncated: true, countAtLeast: 26 },
      { ...good, rules: [{ rule: 'r' }] },
      { ...good, extra: 1 },
    ])
      expect(() => validateDecision(parked(bad), occId)).toThrow(ValidationFailure);
  });
});

describe('stored decision validation: snapshot scopes, source-scoped identifiers and parked summaries', () => {
  const compiled = compileSchema({
    ...schemaDoc,
    identifierTypes: [
      { name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } },
      { name: 'native', label: 'n', strength: 'strong', namespace: { kind: 'source' } },
    ],
  });
  const occId = { sourceId: 's', observationId: 'o-1', instance: '01JI0000000000000000000001' };
  const item = (over: Partial<NormalizedObservation>) => {
    const o = { ...occ('s', 1, {}).observation, ...over };
    return { observation: o, receivedAt: o.receivedAt, instance: occId.instance, hotUntil: 1 };
  };
  const check = (
    over: Partial<NormalizedObservation>,
    reg?: { enabled: boolean; allowedFields?: string[] },
  ) => validateStoredObservation(item(over), occId, compiled, '1', reg);

  it('refuses an attribute outside a snapshot scope, and a scope the source may not retract', () => {
    expect(() =>
      check({ observationMode: 'snapshot', scope: ['plain'], attributes: { fresh: 'x' } }),
    ).toThrow(/outside the observation's scope/);
    expect(() =>
      check({ observationMode: 'patch', scope: ['plain'], attributes: { fresh: 'x' } }),
    ).toThrow(/outside the observation's scope/);
    expect(() =>
      check(
        { observationMode: 'snapshot', scope: ['plain', 'fresh'], attributes: { plain: 'x' } },
        { enabled: true, allowedFields: ['plain'] },
      ),
    ).toThrow(/may not retract field fresh/);
    // A name the schema does not have came from the damaged item: the reason does not repeat it.
    expect(() => check({ scope: ['nope'] })).toThrow(
      /^stored observation scope names a field that is not in its schema revision$/,
    );
  });

  it('refuses a source-scoped identifier naming another source, a wrong global namespace, and an oversized value', () => {
    const id = (over: Record<string, unknown>) => ({
      type: 'native',
      strength: 'strong',
      value: 'v',
      normalized: 'v',
      namespace: 'src:s',
      ...over,
    });
    expect(() => check({ identifiers: [id({})] as never })).not.toThrow();
    expect(() => check({ identifiers: [id({ namespace: 'src:other' })] as never })).toThrow(
      /namespace/,
    );
    expect(() => check({ identifiers: [id({ type: 'k', namespace: 'src:s' })] as never })).toThrow(
      /namespace/,
    );
    expect(() => check({ identifiers: [id({ value: 'x'.repeat(300) })] as never })).toThrow(
      /malformed/,
    );
    expect(() => check({ identifiers: [id({ normalized: 'x'.repeat(300) })] as never })).toThrow(
      /malformed/,
    );
    expect(() =>
      check({ identifiers: [id({ namespace: `src:${'s'.repeat(600)}` })] as never }),
    ).toThrow(/malformed/);
  });

  it('refuses negative counts, non-boolean flags, and a summary mixing both forms', () => {
    const occ2 = { sourceId: 's', observationId: 'o', instance: '01JI0000000000000000000001' };
    const parked = (summary: Record<string, unknown>) => ({
      kind: 'parked',
      ...occ2,
      receivedAt: t(1),
      observedAt: t(1),
      evidenceDigest: 'a'.repeat(64),
      schemaRevision: '1',
      decidedAt: 'now',
      decisionFormat: 1,
      resolverVersion: 'r',
      hotUntil: 1,
      rule: 'p',
      reasons: [],
      parked: summary,
    });
    const good = {
      reason: 'ambiguous',
      candidates: [],
      rules: [{ rule: 'r', count: 2 }],
      total: 2,
      candidatesHash: 'c'.repeat(64),
    };
    for (const bad of [
      { ...good, rules: [{ rule: 'r', count: -1 }] },
      { ...good, rules: [{ rule: 'r', count: 1, truncated: 'yes' }] },
      { ...good, truncated: true },
      { ...good, total: -2 },
    ])
      expect(() => validateDecision(parked(bad), occ2)).toThrow(ValidationFailure);
  });
});
