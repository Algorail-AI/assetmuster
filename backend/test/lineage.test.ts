/**
 * The lineage walk (read/lineage.ts): for the active schema revision, since which revision each
 * asset type and field has meant what it means now, computed forward from revision 1.
 */
import { compileSchema, type CompiledSchema, type FieldInput } from '@muster/shared';
import { describe, expect, it } from 'vitest';
import {
  LINEAGE_PARALLEL,
  LineageWalk,
  MAX_LINEAGE_PAIRS,
  type LineageRevision,
} from '../src/read/lineage.js';
import { ReadDeadline, type Deadline } from '../src/read/service.js';

const IDS = [{ name: 'k', label: 'k', strength: 'strong', namespace: { kind: 'global' } }];

/** A revision's schema: these fields, over these asset types. */
function revision(fields: FieldInput[], types = ['server', 'printer']): CompiledSchema {
  return compileSchema({
    schemaVersion: '1.0',
    assetTypes: types.map((name) => ({ name, label: name })),
    identifierTypes: IDS,
    fields,
  });
}

const f = (name: string, extra: Partial<FieldInput> = {}): FieldInput => ({
  name,
  label: name,
  type: 'string',
  ...extra,
});

const forever: Deadline = { expired: () => false, signal: new AbortController().signal };

/** The lineage at the last of `chain`, read through a counting reader. */
async function walk(chain: LineageRevision[], w = new LineageWalk()) {
  const reads: number[] = [];
  const active = chain.length;
  const lineage = await w.lineage(
    active,
    chain[active - 1] as CompiledSchema,
    async (n) => {
      reads.push(n);
      return chain[n - 1]!;
    },
    forever,
  );
  return { lineage, reads };
}

describe('the lineage walk', () => {
  it('starts every field of a single revision at 1, unbroken, and reads nothing', async () => {
    const { lineage, reads } = await walk([revision([f('hostname'), f('cpus')])]);
    expect(lineage.revision).toBe(1);
    expect(lineage.of('server', 'hostname')).toEqual({ since: 1, broken: false });
    expect(lineage.of('printer', 'cpus')).toEqual({ since: 1, broken: false });
    expect(reads).toEqual([]);
  });

  it('keeps a field unchanged since revision 1 unbroken from 1 through later revisions', async () => {
    const one = revision([f('hostname')]);
    const { lineage, reads } = await walk([one, revision([f('hostname'), f('rack')]), one]);
    expect(lineage.of('server', 'hostname')).toEqual({ since: 1, broken: false });
    expect(reads).toEqual([1, 2]);
  });

  it('treats a field introduced later, a type added later and widened applicability as unbroken', async () => {
    const { lineage } = await walk([
      revision([f('hostname'), f('bay', { appliesTo: ['printer'] })]),
      revision(
        [f('hostname'), f('rack'), f('bay', { appliesTo: ['printer', 'server'] })],
        ['server', 'printer', 'switch'],
      ),
    ]);
    expect(lineage.of('server', 'rack')).toEqual({ since: 2, broken: false });
    expect(lineage.of('switch', 'hostname')).toEqual({ since: 2, broken: false });
    expect(lineage.of('server', 'bay')).toEqual({ since: 2, broken: false });
    expect(lineage.of('printer', 'bay')).toEqual({ since: 1, broken: false });
  });

  it('breaks a field removed and added again, from the revision it came back', async () => {
    const { lineage } = await walk([
      revision([f('hostname'), f('contact')]),
      revision([f('hostname')]),
      revision([f('hostname'), f('contact', { type: 'email' })]),
    ]);
    expect(lineage.of('server', 'contact')).toEqual({ since: 3, broken: true });
    expect(lineage.of('server', 'hostname')).toEqual({ since: 1, broken: false });
  });

  it('breaks every field of an asset type removed and added again, one applying to every type included', async () => {
    const fields = [f('hostname'), f('toner', { appliesTo: ['printer'] })];
    const { lineage } = await walk([
      revision(fields),
      revision([f('hostname')], ['server']),
      revision(fields),
    ]);
    expect(lineage.of('printer', 'hostname')).toEqual({ since: 3, broken: true });
    expect(lineage.of('printer', 'toner')).toEqual({ since: 3, broken: true });
    expect(lineage.of('server', 'hostname')).toEqual({ since: 1, broken: false });
  });

  it('carries integer widened to number, and breaks on any other change of shape or normalization', async () => {
    const before = revision([
      f('cpus', { type: 'integer' }),
      f('ports', { type: 'list', items: 'integer' }),
      f('load', { type: 'number' }),
      f('name', { type: 'string' }),
      f('tags', { type: 'list', items: 'string' }),
      f('site', { type: 'string', normalization: 'exact' }),
    ]);
    const after = revision([
      f('cpus', { type: 'number' }),
      f('ports', { type: 'list', items: 'number' }),
      f('load', { type: 'integer' }),
      f('name', { type: 'hostname' }),
      f('tags', { type: 'list', items: 'email' }),
      f('site', { type: 'string', normalization: 'lowercase' }),
    ]);
    const { lineage } = await walk([before, after]);
    expect(lineage.of('server', 'cpus')).toEqual({ since: 1, broken: false });
    expect(lineage.of('server', 'ports')).toEqual({ since: 1, broken: false });
    for (const name of ['load', 'name', 'tags', 'site'])
      expect(lineage.of('server', name), name).toEqual({ since: 2, broken: true });
  });

  it('gives no lineage to a field that does not apply under the active revision', async () => {
    const { lineage } = await walk([revision([f('toner', { appliesTo: ['printer'] })])]);
    expect(lineage.of('server', 'toner')).toBeUndefined();
    expect(lineage.of('server', 'nothing')).toBeUndefined();
    expect(lineage.of('boat', 'toner')).toBeUndefined();
  });

  it('breaks every field after a revision that is missing from the chain, a new one included', async () => {
    const one = revision([f('hostname')]);
    const { lineage } = await walk([
      one,
      { unusable: 'missing' },
      revision([f('hostname'), f('rack')]),
    ]);
    expect(lineage.of('server', 'hostname')).toEqual({ since: 3, broken: true });
    expect(lineage.of('server', 'rack')).toEqual({ since: 3, broken: true });
  });

  it('past its pair limit, counts every field broken from the active revision, and says so once', async () => {
    let warned = 0;
    const small = new LineageWalk({ maxPairs: 6, onLimit: () => warned++ });
    // Three fields on two types: 6 pairs. Then three more names, then the first one back.
    const first = revision([f('a'), f('b'), f('c')]);
    const second = revision([f('d'), f('e'), f('g')]);
    const third = revision([f('a'), f('d')]);
    const { lineage } = await walk([first, second, third], small);
    expect(lineage.overflowed).toBe(true);
    expect(lineage.of('server', 'a')).toEqual({ since: 3, broken: true });
    expect(lineage.of('server', 'd')).toEqual({ since: 3, broken: true });
    expect(warned).toBe(1);
    expect(MAX_LINEAGE_PAIRS).toBe(100_000);
  });

  it('reads a long history in rounds of at most LINEAGE_PARALLEL, and a warm walk only the new revisions', async () => {
    const one = revision([f('hostname')]);
    const chain: LineageRevision[] = Array.from({ length: 20 }, () => one);
    let inFlight = 0;
    let most = 0;
    const reads: number[] = [];
    const w = new LineageWalk();
    const read = async (n: number) => {
      reads.push(n);
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return chain[n - 1]!;
    };
    await w.lineage(20, one, read, forever);
    expect(reads).toEqual(Array.from({ length: 19 }, (_, i) => i + 1));
    expect(most).toBe(LINEAGE_PARALLEL);
    // The same active revision again: nothing is read.
    await w.lineage(20, one, read, forever);
    expect(reads).toHaveLength(19);
    // The active one moves on to 23: only 21 and 22 are read; 23 is the active one, given.
    chain.push(one, one, one);
    await w.lineage(23, one, read, forever);
    expect(reads.slice(19)).toEqual([21, 22]);
  });

  it('keeps what it read when a read fails or time runs out, and goes on from there next time', async () => {
    const one = revision([f('hostname')]);
    const w = new LineageWalk();
    const reads: number[] = [];
    let failAt: number | undefined = 5;
    const read = async (n: number) => {
      reads.push(n);
      if (n === failAt) throw new Error('throttled');
      return one;
    };
    await expect(w.lineage(20, one, read, forever)).rejects.toThrow('throttled');
    // Revisions 1 to 4 were applied; 6 to 8 were read in the same round but not after the failure.
    failAt = undefined;
    reads.length = 0;
    let checks = 0;
    // Time runs out after the first round of this request.
    const late: Deadline = { expired: () => checks++ > 0, signal: forever.signal };
    await expect(w.lineage(20, one, read, late)).rejects.toBeInstanceOf(ReadDeadline);
    expect(reads).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
    reads.length = 0;
    const done = await w.lineage(20, one, read, forever);
    expect(reads).toEqual([13, 14, 15, 16, 17, 18, 19]);
    expect(done.of('server', 'hostname')).toEqual({ since: 1, broken: false });
  });

  it('runs out of time after its last round: nothing is returned, and what it read is kept', async () => {
    const one = revision([f('hostname')]);
    const w = new LineageWalk();
    const reads: number[] = [];
    const read = async (n: number) => {
      reads.push(n);
      return one;
    };
    let checks = 0;
    // One round covers revisions 1 to 4; time runs out while it is read.
    const late: Deadline = { expired: () => checks++ > 0, signal: forever.signal };
    await expect(w.lineage(5, one, read, late)).rejects.toBeInstanceOf(ReadDeadline);
    expect(reads).toEqual([1, 2, 3, 4]);
    const done = await w.lineage(5, one, read, forever);
    expect(reads).toEqual([1, 2, 3, 4]);
    expect(done.of('server', 'hostname')).toEqual({ since: 1, broken: false });
  });

  it('throws a round’s first failure when it happens, cancels the rest of the round, and keeps the revisions before it', async () => {
    const one = revision([f('hostname')]);
    const w = new LineageWalk();
    const cancelled: number[] = [];
    const events: string[] = [];
    // The deadline is told of the failure the moment it happens, before anything is cancelled.
    const noting: Deadline = { ...forever, noteFailure: () => void events.push('failed') };
    const read = (n: number, within: Deadline) =>
      new Promise<LineageRevision>((resolve, reject) => {
        if (n <= 2) return resolve(one);
        if (n === 4) return void setTimeout(() => reject(new Error('timed out')), 1);
        // Revision 3 and the rest of the round stall until they are cancelled.
        within.signal.addEventListener('abort', () => {
          cancelled.push(n);
          events.push('cancelled');
          reject(new Error('cancelled'));
        });
      });
    await expect(w.lineage(10, one, read, noting)).rejects.toThrow('timed out');
    expect(cancelled.sort((a, b) => a - b)).toEqual([3, 5, 6, 7, 8]);
    expect(events).toEqual(['failed', ...cancelled.map(() => 'cancelled')]);
    // Revisions 1 and 2 were kept: the next request starts at 3.
    const reads: number[] = [];
    const done = await w.lineage(
      10,
      one,
      async (n) => {
        reads.push(n);
        return one;
      },
      forever,
    );
    expect(reads).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(done.of('server', 'hostname')).toEqual({ since: 1, broken: false });
  });

  it('reports an unusable revision when it applies it: once, though a failed round read it before', async () => {
    const one = revision([f('hostname')]);
    const seen: [number, string][] = [];
    const w = new LineageWalk({ onUnusable: (n, reason) => void seen.push([n, reason]) });
    let fail = true;
    const read = async (n: number): Promise<LineageRevision> => {
      if (n === 1 && fail) {
        fail = false;
        throw new Error('throttled');
      }
      return n === 2 ? { unusable: 'mislabelled' } : one;
    };
    // Revision 2 is read, but its round fails at revision 1, so it is not applied.
    await expect(w.lineage(4, one, read, forever)).rejects.toThrow('throttled');
    expect(seen).toEqual([]);
    const done = await w.lineage(4, one, read, forever);
    expect(seen).toEqual([[2, 'mislabelled']]);
    expect(done.of('server', 'hostname')).toEqual({ since: 3, broken: true });
    // Nothing is applied twice.
    await w.lineage(4, one, read, forever);
    expect(seen).toEqual([[2, 'mislabelled']]);
  });

  it('reports an unusable revision once even when the walk starts over below it', async () => {
    const one = revision([f('hostname')]);
    const seen: number[] = [];
    const w = new LineageWalk({ onUnusable: (n) => void seen.push(n) });
    const read = async (n: number): Promise<LineageRevision> =>
      n === 2 ? { unusable: 'missing' } : one;
    await w.lineage(4, one, read, forever);
    // The pointer moves back to 3: the walk starts over and applies revision 2 again.
    const back = await w.lineage(3, one, read, forever);
    expect(back.of('server', 'hostname')).toEqual({ since: 3, broken: true });
    expect(seen).toEqual([2]);
  });

  it('starts over when the active revision is older than what it walked', async () => {
    const one = revision([f('hostname')]);
    const two = revision([f('hostname'), f('rack')]);
    const w = new LineageWalk();
    await walk([one, two], w);
    const { lineage, reads } = await walk([one], w);
    expect(lineage.revision).toBe(1);
    expect(lineage.of('server', 'rack')).toBeUndefined();
    expect(reads).toEqual([]);
  });

  it('hands out answers no caller can change', async () => {
    const { lineage } = await walk([revision([f('hostname')])]);
    const got = lineage.of('server', 'hostname')!;
    expect(() => {
      (got as { since: number }).since = 99;
    }).toThrow(TypeError);
    expect(lineage.of('server', 'hostname')).toEqual({ since: 1, broken: false });
  });
});
