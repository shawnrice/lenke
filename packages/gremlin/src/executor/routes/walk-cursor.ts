/**
 * THE CURSOR PROTOCOL for fused value walks (item 2900). A LEAF MODULE so both the walks and the folds
 * can import it without a cycle.
 *
 * A walk exposes `cursor()`, returning `next(buf)`: it fills `buf` from the front and returns how many
 * values it wrote, `0` when exhausted, keeping its own place between calls. The walk never calls
 * consumer code. Item 2899 measured why that matters: a per-consumer `sink` callback made the walk's
 * optimized code depend on WHICH folds had run, and once three distinct ones had, the next ran ~3x slow
 * for ~9 calls while JavaScriptCore re-optimized. Each consumer instead runs its own loop over `buf`.
 */
/** The buffer a cursor consumer reuses across `next` calls; never retained past the loop. */
export const CURSOR_CHUNK = 4096;

export const cursorBuffer = (): unknown[] => Array.from({ length: CURSOR_CHUNK }, () => undefined);

/** Every value a cursor yields, in order — `drain` on top of a cursor. */
export const drainCursor = (next: (buf: unknown[]) => number): unknown[] => {
  const acc: unknown[] = [];
  const buf = cursorBuffer();

  for (let m = next(buf); m > 0; m = next(buf)) {
    for (let i = 0; i < m; i += 1) {
      acc.push(buf[i]);
    }
  }

  return acc;
};

/**
 * A walk whose every value is an ARRAY, flattened into its elements in order (item 2907) — how a
 * multi-key `values(a, b)` (or `values()`) rides the single-value hop walks: the walk's `pick` returns
 * the far vertex's present values, computed ONCE PER VERTEX by the unseeded walks, and this expands them.
 *
 * MIXED-PROCESS NOTE, measured: after this shape runs, the other folds in the process read 7-10% slower
 * (`fold` 46 -> 50, `groupCount` 38.7 -> 41.5). That is NOT specific to it: a STRING `values(s)`
 * projection, which predates this item, causes the same 7-10% on the same folds in the PRE build. The
 * walks lose their numeric specialization once any non-numeric value has passed through them. A version
 * that carried the far VERTEX instead (to keep arrays out of the walk) showed the same effect AND was
 * slower on its own rows (`values().count()` 273 vs 109 ms), so it was dropped.
 *
 * The cursor keeps its place INSIDE an array across calls, so values that straddle the caller's buffer
 * boundary are split, never dropped or repeated. It exposes no `count`: the inner walk's would count
 * vertices, not values.
 */
export const flattenWalk = (inner: {
  [Symbol.iterator](): Iterator<unknown>;
  cursor?: () => (buf: unknown[]) => number;
}): {
  [Symbol.iterator](): Iterator<unknown>;
  drain: () => unknown[];
  cursor?: () => (buf: unknown[]) => number;
} => {
  const source = inner.cursor;
  const cursor =
    source === undefined
      ? undefined
      : (): ((buf: unknown[]) => number) => {
          const next = source();
          const tmp = cursorBuffer();
          let m = 0;
          let i = 0;
          let arr: readonly unknown[] = [];
          let j = 0;

          return (buf: unknown[]): number => {
            const cap = buf.length;
            let k = 0;

            for (;;) {
              while (j < arr.length) {
                if (k === cap) {
                  return k;
                }

                buf[k] = arr[j];
                k += 1;
                j += 1;
              }

              if (i >= m) {
                m = next(tmp);
                i = 0;

                if (m === 0) {
                  return k;
                }
              }

              arr = tmp[i] as readonly unknown[];
              i += 1;
              j = 0;
            }
          };
        };

  return {
    *[Symbol.iterator]() {
      for (const arr of inner) {
        yield* arr as readonly unknown[];
      }
    },
    drain: (): unknown[] => {
      if (cursor !== undefined) {
        return drainCursor(cursor());
      }

      const out: unknown[] = [];

      for (const arr of inner) {
        out.push(...(arr as readonly unknown[]));
      }

      return out;
    },
    cursor,
  };
};

/**
 * A walk whose every value is REPLACED by `row(value)` (item 2909) — how a per-row projection (a
 * `valueMap` map, built FRESH per row) rides the hop walks: the walk carries the far vertex and this maps
 * each chunk in place. Same length, same order.
 *
 * `count` NEVER CALLS `row` (item 2913): a mapping cannot change the row count, so `….elementMap().count()`
 * counts the inner walk's rows instead of building millions of maps it would throw away (378-391 -> ~35 ms
 * at three hops).
 */
export const mapWalk = (
  inner: {
    [Symbol.iterator](): Iterator<unknown>;
    cursor?: () => (buf: unknown[]) => number;
  },
  row: (value: unknown) => unknown,
): {
  [Symbol.iterator](): Iterator<unknown>;
  drain: () => unknown[];
  cursor?: () => (buf: unknown[]) => number;
  count: () => number;
} => {
  const source = inner.cursor;
  const cursor =
    source === undefined
      ? undefined
      : (): ((buf: unknown[]) => number) => {
          const next = source();

          return (buf: unknown[]): number => {
            const m = next(buf);

            for (let i = 0; i < m; i += 1) {
              buf[i] = row(buf[i]);
            }

            return m;
          };
        };

  return {
    *[Symbol.iterator]() {
      for (const v of inner) {
        yield row(v);
      }
    },
    drain: (): unknown[] => {
      if (cursor !== undefined) {
        return drainCursor(cursor());
      }

      const out: unknown[] = [];

      for (const v of inner) {
        out.push(row(v));
      }

      return out;
    },
    cursor,
    count: (): number => {
      let n = 0;

      if (source === undefined) {
        for (const _ of inner) {
          n += 1;
        }

        return n;
      }

      const next = source();
      const buf = cursorBuffer();

      for (let m = next(buf); m > 0; m = next(buf)) {
        n += m;
      }

      return n;
    },
  };
};
