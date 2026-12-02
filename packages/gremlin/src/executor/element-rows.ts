/**
 * PER-ELEMENT ROW BUILDERS shared by the generic projection steps and the fused hop walks (item 2909).
 * A LEAF MODULE: `projection.ts` and `hop-chain-values.ts` both import it, and neither imports the other.
 */
import type { Edge, Vertex } from '@lenke/core';

/** The first label in INSERTION order (a `Set` keeps it), or `undefined` for none. */
export const firstLabel = (s: ReadonlySet<string>): string | undefined => {
  for (const l of s) {
    return l;
  }

  return undefined;
};

/**
 * Copy the requested properties of an element into `out`.
 *
 * THE `k in props` GUARD IS ONLY NEEDED FOR REQUESTED KEYS. With no keys given the targets come
 * FROM the bag, so the test can only ever be true — it was a lookup per property per traverser to
 * re-answer what `Object.keys` had just answered. A requested key genuinely may be absent, so that
 * arm keeps the test.
 *
 * ASSIGNMENT, NOT A SPREAD. `out[k] = v` and `{ ...props }` differ for the key `__proto__`
 * (assignment sets the prototype; spread defines an own property), and that behaviour is settled —
 * a perf item is not the place to change it.
 *
 * Shared by `valueMap` and `elementMap`, which carried byte-identical copies of this loop. Two
 * copies of one rule is what drifts, and a drift here is a wrong answer in the output bytes.
 */
export const copyProps = (
  out: Record<string, unknown>,
  props: Record<string, unknown>,
  keys: readonly string[] | undefined,
): void => {
  if (keys !== undefined && keys.length > 0) {
    for (const k of keys) {
      if (k in props) {
        out[k] = props[k];
      }
    }

    return;
  }

  for (const k of Object.keys(props)) {
    out[k] = props[k];
  }
};

/**
 * One `valueMap(keys…)` row for an element — `projectValueMap`'s body, for the hop walks' fused
 * `valueMap` (item 2909). A FRESH object per call: the walks precompute per-vertex values, and a map
 * built there would be ONE object shared by every row reaching that vertex, which a caller mutating a
 * row would see. So the walk carries the vertex, and this runs per row.
 */
export const valueMapRow = (
  el: Vertex | Edge,
  keys: readonly string[] | undefined,
  includeTokens: boolean,
): Record<string, unknown> => {
  const out: Record<string, unknown> = includeTokens
    ? { id: el.id, label: firstLabel(el.labels) ?? null }
    : {};

  copyProps(out, el.properties, keys);

  return out;
};
