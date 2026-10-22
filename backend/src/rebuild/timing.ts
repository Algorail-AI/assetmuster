/**
 * The rebuild runner's request profile (ADR-0018 section 8): how many calls each store method
 * took and how long they ran, so a measured rate can be split into where its time went.
 */

/** Calls by store method: how many, and their summed milliseconds (overlapping calls add up). */
export type CallTimes = Record<string, { n: number; ms: number }>;

/**
 * `target` with every method call timed and passed to `record`. A method is looked up at each
 * call, so one replaced on the target is the one timed, and it runs with the target itself as
 * `this`, so a method calling another of its own is counted once.
 */
export function timed<T extends object>(
  target: T,
  now: () => number,
  record: (method: string, ms: number) => void,
): T {
  return new Proxy(target, {
    get(t, prop) {
      const value: unknown = (t as Record<string | symbol, unknown>)[prop];
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const began = now();
        const settle = () => record(prop, now() - began);
        let result: unknown;
        try {
          result = (value as (...a: unknown[]) => unknown).apply(t, args);
        } catch (err) {
          settle();
          throw err;
        }
        if (result instanceof Promise) return result.finally(settle);
        settle();
        return result;
      };
    },
  });
}

/** Add `from` into `into`. */
export function addCalls(into: CallTimes, from: CallTimes | undefined): CallTimes {
  for (const [method, c] of Object.entries(from ?? {})) {
    const t = (into[method] ??= { n: 0, ms: 0 });
    t.n += c.n;
    t.ms += c.ms;
  }
  return into;
}
