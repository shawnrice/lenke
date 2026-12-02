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
