import { describe, expect, it } from 'vitest';
import { addCalls, timed, type CallTimes } from '../src/rebuild/timing.js';

class Store {
  base = 2;
  async read(n: number) {
    return n * this.base;
  }
  async both(n: number) {
    // A method calling another of its own is counted once.
    return (await this.read(n)) + 1;
  }
  fail(): Promise<never> {
    return Promise.reject(new Error('throttled'));
  }
  throwNow(): never {
    throw new Error('at once');
  }
}

function setup() {
  let clock = 0;
  const calls: CallTimes = {};
  const store = new Store();
  const t = timed(
    store,
    () => (clock += 5),
    (m, ms) => addCalls(calls, { [m]: { n: 1, ms } }),
  );
  return { store, t, calls };
}

describe('timed store (ADR-0018 section 8 profile)', () => {
  it('counts and times each method call, with the target as this', async () => {
    const { t, calls } = setup();
    expect(await t.read(3)).toBe(6);
    expect(await t.read(4)).toBe(8);
    expect(await t.both(1)).toBe(3);
    expect(calls).toEqual({ read: { n: 2, ms: 10 }, both: { n: 1, ms: 5 } });
  });

  it('times failures too, and passes them on', async () => {
    const { t, calls } = setup();
    await expect(t.fail()).rejects.toThrow('throttled');
    expect(() => t.throwNow()).toThrow('at once');
    expect(calls).toEqual({ fail: { n: 1, ms: 5 }, throwNow: { n: 1, ms: 5 } });
  });

  it('times a method replaced on the target after wrapping, and leaves other values alone', async () => {
    const { store, t, calls } = setup();
    store.read = async () => 42;
    expect(await t.read(1)).toBe(42);
    expect(t.base).toBe(2);
    expect(calls).toEqual({ read: { n: 1, ms: 5 } });
  });

  it('adds call times together', () => {
    expect(addCalls({ a: { n: 1, ms: 2 } }, { a: { n: 2, ms: 3 }, b: { n: 1, ms: 1 } })).toEqual({
      a: { n: 3, ms: 5 },
      b: { n: 1, ms: 1 },
    });
    expect(addCalls({}, undefined)).toEqual({});
  });
});
