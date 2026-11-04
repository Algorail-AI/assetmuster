import { describe, expect, it } from 'vitest';
import {
  changeItems,
  diffRecords,
  MAX_CHANGE_PART_BYTES,
  type ChangeContext,
} from '../src/processing/change-log.js';
import { estimateItemBytes } from '../src/store/item-size.js';

const prov = (over: Record<string, unknown> = {}) => ({
  sourceId: 'cmdb',
  observationId: 'obs-1',
  instance: '01JINST0000000000000000001',
  receivedAt: '2026-10-17T11:00:00.000000000Z',
  observedAt: '2026-10-17T10:00:00Z',
  rule: 'precedence:cpuCount',
  frozenSchemaRevision: '1',
  frozenSchemaVersion: '1.0.0',
  schemaRevision: '1',
  schemaVersion: '1.0.0',
  registryVersion: 'R1',
  mergeEngineVersion: 'merge-2',
  ...over,
});

function record(
  attributes: Record<string, { value: unknown; provenance: unknown }>,
  over: Record<string, unknown> = {},
) {
  return {
    assetId: 'A',
    assetType: 'server',
    curationState: 'discovered',
    lastObservedAt: '2026-10-17T10:00:00Z',
    updatedAt: '2026-10-17T11:00:00.000000000Z',
    attributes,
    artifacts: [],
    sources: [{ sourceId: 'cmdb', lastObservedAt: '2026-10-17T10:00:00Z' }],
    schemaRevision: '1',
    schemaVersion: '1.0.0',
    registryVersion: 'R1',
    mergeEngineVersion: 'merge-2',
    ...over,
  };
}

const ctx = (over: Partial<ChangeContext> = {}): ChangeContext => ({
  assetId: 'A',
  mergeGen: 7,
  kind: 'merge',
  at: '2026-11-03T12:00:00.000Z',
  ...over,
});

describe('the change log: what counts as a change (ADR-0017 section 8, as built)', () => {
  const before = record({ cpuCount: { value: 2, provenance: prov() } });

  it('records a new record as created, with every value it holds', () => {
    const items = changeItems(ctx(), undefined, before);
    expect(items).toEqual([
      {
        pk: 'CHANGE#A',
        sk: '000000000007#0',
        assetId: 'A',
        mergeGen: 7,
        part: 0,
        parts: 1,
        kind: 'merge',
        at: '2026-11-03T12:00:00.000Z',
        assetType: 'server',
        created: true,
        rules: {
          schemaRevision: '1',
          schemaVersion: '1.0.0',
          registryVersion: 'R1',
          mergeEngineVersion: 'merge-2',
        },
        fields: [{ field: 'cpuCount', after: { value: 2, provenance: prov() } }],
      },
    ]);
  });

  it('writes nothing when a newer report repeats the same value under the same source and rule', () => {
    const after = record(
      {
        cpuCount: {
          value: 2,
          provenance: prov({
            observationId: 'obs-2',
            instance: '01JINST0000000000000000002',
            receivedAt: '2026-10-18T11:00:00.000000000Z',
            observedAt: '2026-10-18T10:00:00Z',
            // A re-merge under new rules changes the stamps, not the belief.
            schemaRevision: '2',
            registryVersion: 'R2',
          }),
        },
      },
      {
        lastObservedAt: '2026-10-18T10:00:00Z',
        updatedAt: '2026-10-18T11:00:00.000000000Z',
        sources: [{ sourceId: 'cmdb', lastObservedAt: '2026-10-18T10:00:00Z' }],
        schemaRevision: '2',
        registryVersion: 'R2',
      },
    );
    expect(changeItems(ctx(), before, after)).toEqual([]);
  });

  it('records a changed value, before and after, with the report and rule behind each', () => {
    const after = record({ cpuCount: { value: 4, provenance: prov({ observationId: 'obs-2' }) } });
    const [item] = changeItems(ctx(), before, after);
    expect(item!.created).toBeUndefined();
    expect(item!.fields).toEqual([
      {
        field: 'cpuCount',
        before: { value: 2, provenance: prov() },
        after: { value: 4, provenance: prov({ observationId: 'obs-2' }) },
      },
    ]);
  });

  it('records a change of basis with the same value: another source, another rule, the default', () => {
    for (const p of [
      prov({ sourceId: 'hv' }),
      prov({ rule: 'freshest:cpuCount' }),
      { default: true, rule: 'default:cpuCount', schemaRevision: '1' },
    ]) {
      const after = record({ cpuCount: { value: 2, provenance: p } });
      const fields = diffRecords(before, after).fields;
      expect(fields.map((f) => f.field)).toEqual(['cpuCount']);
    }
  });

  it('tells an explicit null from a missing value, and records a value that went away', () => {
    const nulled = record({ cpuCount: { value: null, provenance: prov() } });
    expect(diffRecords(before, nulled).fields).toHaveLength(1);
    const gone = record({});
    expect(diffRecords(before, gone).fields).toEqual([
      { field: 'cpuCount', before: { value: 2, provenance: prov() } },
    ]);
  });

  it('compares structured values by content, not key order', () => {
    const a = record({ disks: { value: { size: 1, kind: 'ssd' }, provenance: prov() } });
    const b = record({ disks: { value: { kind: 'ssd', size: 1 }, provenance: prov() } });
    expect(changeItems(ctx(), a, b)).toEqual([]);
  });

  it('records sources starting and stopping, and artifacts added and removed', () => {
    const art = (sha: string) => ({
      sha256: sha,
      mediaType: 'text/plain',
      bytes: 1,
      sourceId: 'hv',
    });
    const a = record({}, { artifacts: [art('a'.repeat(64))] });
    const b = record(
      {},
      {
        sources: [{ sourceId: 'hv' }],
        artifacts: [art('b'.repeat(64))],
      },
    );
    // An artifact is recorded by its hash, source and kind: its media type has no length limit.
    expect(diffRecords(a, b)).toMatchObject({
      sources: { added: ['hv'], removed: ['cmdb'] },
      artifacts: {
        added: [{ sha256: 'b'.repeat(64), sourceId: 'hv' }],
        removed: [{ sha256: 'a'.repeat(64), sourceId: 'hv' }],
      },
    });
  });

  it('records a curation state change', () => {
    expect(diffRecords(before, { ...before, curationState: 'verified' }).curationState).toEqual({
      before: 'discovered',
      after: 'verified',
    });
  });

  it('a block records every value it displaced, and lifting it every value it restores', () => {
    const envelope = {
      assetId: 'A',
      assetType: 'server',
      curationState: 'discovered',
      blocked: true,
      sizes: { record: 400_000 },
      schemaRevision: '1',
      registryVersion: 'R1',
      mergeEngineVersion: 'merge-2',
    };
    const into = diffRecords(before, envelope);
    expect(into.blocked).toEqual({ before: false, after: true });
    expect(into.fields).toEqual([{ field: 'cpuCount', before: { value: 2, provenance: prov() } }]);
    // The envelope holds no sources: that is not every source stopping.
    expect(into.sources).toBeUndefined();
    const out = diffRecords(envelope, before);
    expect(out.blocked).toEqual({ before: true, after: false });
    expect(out.fields).toEqual([{ field: 'cpuCount', after: { value: 2, provenance: prov() } }]);
    // Blocked under new inputs, still blocked: nothing believed changed.
    expect(changeItems(ctx(), envelope, { ...envelope, sizes: { record: 500_000 } })).toEqual([]);
  });

  it('a rebuild or restore always writes its entry, even when nothing changed', () => {
    const [item] = changeItems(ctx({ kind: 'rebuild', runId: 'run-1' }), before, before);
    expect(item).toMatchObject({ kind: 'rebuild', runId: 'run-1', fields: [], parts: 1 });
    expect(item!.created).toBeUndefined();
  });
});

describe('the change log: splitting and truncation', () => {
  // About 100 KB a value: three fit in one 350 KB part.
  const big = (n: number) =>
    Object.fromEntries(
      Array.from({ length: n }, (_, i) => [
        `f${String(i).padStart(2, '0')}`,
        { value: String(i).repeat(100_000), provenance: prov() },
      ]),
    );

  it('splits a large entry by field into at most three parts, each within its budget', () => {
    const items = changeItems(ctx(), record({}), record(big(7)));
    expect(items.map((i) => [i.sk, i.part, i.parts])).toEqual([
      ['000000000007#0', 0, 3],
      ['000000000007#1', 1, 3],
      ['000000000007#2', 2, 3],
    ]);
    for (const i of items) expect(estimateItemBytes(i)).toBeLessThanOrEqual(MAX_CHANGE_PART_BYTES);
    // Every change exactly once, in field order; the header on the first part only.
    expect(items.flatMap((i) => (i.fields as { field: string }[]).map((f) => f.field))).toEqual(
      Object.keys(big(7)),
    );
    expect(items[0]!.rules).toBeDefined();
    expect(items[1]!.rules).toBeUndefined();
    expect(items.every((i) => i.mergeGen === 7 && i.kind === 'merge')).toBe(true);
  });

  it('beyond three parts, lists only the changed field names and is flagged truncated', () => {
    const items = changeItems(ctx(), record({}), record(big(10)));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      sk: '000000000007#0',
      part: 0,
      parts: 1,
      truncated: true,
      fields: [],
      changedFields: Object.keys(big(10)),
    });
    expect(estimateItemBytes(items[0]!)).toBeLessThanOrEqual(MAX_CHANGE_PART_BYTES);
  });

  it('Codex P1: stays within budget when valid artifacts carry very long media types', () => {
    // A media type has no length limit, so 50 artifacts can fill most of a 380 KB record.
    const arts = (c: string) =>
      Array.from({ length: 50 }, (_, i) => ({
        sha256: `${c}${String(i).padStart(63, '0')}`,
        mediaType: `application/${'x'.repeat(4_000)}`,
        bytes: 1,
        sourceId: 'cmdb',
      }));
    const items = changeItems(
      ctx(),
      record(big(4), { artifacts: arts('a') }),
      record({}, { artifacts: arts('b') }),
    );
    for (const i of items) expect(estimateItemBytes(i)).toBeLessThanOrEqual(MAX_CHANGE_PART_BYTES);
    const art = items[0]!.artifacts as { added: Record<string, unknown>[] };
    expect(art.added).toHaveLength(50);
    expect(art.added[0]).toEqual({ sha256: `b${'0'.repeat(63)}`, sourceId: 'cmdb' });
  });

  it('lists as many changed field names as fit, and counts the rest', () => {
    const many = Object.fromEntries(
      Array.from({ length: 6_000 }, (_, i) => [
        `f${String(i).padStart(63, '0')}`,
        { value: 1, provenance: prov() },
      ]),
    );
    const items = changeItems(ctx(), record({}), record({ ...big(8), ...many }));
    expect(items).toHaveLength(1);
    expect(estimateItemBytes(items[0]!)).toBeLessThanOrEqual(MAX_CHANGE_PART_BYTES);
    const listed = (items[0]!.changedFields as string[]).length;
    expect(listed).toBeGreaterThan(1_000);
    expect(listed + Number(items[0]!.changedFieldsOmitted)).toBe(6_008);
  });

  it('truncates a single change too large for any part', () => {
    const huge = { f: { value: 'x'.repeat(MAX_CHANGE_PART_BYTES), provenance: prov() } };
    const items = changeItems(ctx(), record({}), record(huge));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ truncated: true, changedFields: ['f'] });
  });
});
