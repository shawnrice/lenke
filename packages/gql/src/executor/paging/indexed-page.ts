/**
 * Item 3526: `orderedLevelRows`' (item 2920) page ranked on vertex POSITIONS, projecting only the winners. Kept out of
 * `chain-fold-levels.ts`, which is at its line cap.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { CProjection, Params, Row } from '../core.js';
import type { ColSort } from '../ordered-rows.js';
import { projectRow } from '../rows.js';
import { asTruth } from '../scalars.js';
import { compareSort, propOf } from '../values.js';

/** The fold walk's evaluation env (`chain-fold-levels.ts`' `FoldEnv`). */
type FoldEnv = { binding: Map<string, unknown>; params: Params; graph: Graph };

/**
 * Item 3526: per sort column of `orderedLevelRows`' page, how to read the key off the BOUND far vertex without projecting
 * the row: an output column is its compiled item, a hidden one `propOf` the far vertex itself or of an output column, as
 * the row path fills it. `null` when any sort column is neither (that query keeps the row path).
 */
export const rankKeysOf = (
  proj: CProjection,
  sorts: readonly ColSort[],
  self: string,
): ((env: FoldEnv, far: Vertex) => unknown)[] | null => {
  const itemFn = new Map(proj.items.map((it) => [it.name, it.fn]));
  const out: ((env: FoldEnv, far: Vertex) => unknown)[] = [];

  for (const sort of sorts) {
    const { from } = sort;

    if (from === undefined) {
      const fn = itemFn.get(sort.col);

      if (fn === undefined) {
        return null;
      }

      out.push((env) => fn(env));
    } else if (from.col === self) {
      const { prop } = from;

      out.push((_env, far) => propOf(far, prop));
    } else {
      const fn = itemFn.get(from.col);

      if (fn === undefined) {
        return null;
      }

      const { prop } = from;

      out.push((env) => propOf(fn(env), prop));
    }
  }

  return out;
};

/**
 * Item 3526: the page from vertex POSITIONS. Each sort key is evaluated once per kept vertex into ONE array per column, a
 * bounded heap keeps the best `cap` positions with `compareSort` and the POSITION as the tiebreak (`boundedTopRows`'
 * order, which is the stable full sort's), and only the winners are projected, each repeated up to its multiplicity.
 * Census bY13 `MATCH (a)-[:E]->(b) RETURN b.n ORDER BY b.k DESC, b.n DESC LIMIT 10` projected 200,000 rows (400k
 * objects) for ten.
 */
let indexedPageRuns = 0;

/** How many times the position-ranked page ran: a test's machine-independent evidence of the route. */
export const indexedPageRunsForTest = (): number => indexedPageRuns;

export const indexedPage = (q: {
  readonly u: ArrayLike<number>;
  readonly order: readonly Vertex[];
  readonly binding: Map<string, unknown>;
  readonly env: FoldEnv;
  readonly farVar: string;
  readonly gate: ((env: FoldEnv) => unknown) | undefined;
  readonly keyFns: readonly ((env: FoldEnv, far: Vertex) => unknown)[];
  readonly sorts: readonly ColSort[];
  readonly cap: number;
  readonly proj: CProjection;
}): Row[] => {
  const { u, order, binding, env, farVar, gate, keyFns, sorts, cap, proj } = q;

  indexedPageRuns += 1;
  const cols: unknown[][] = keyFns.map(() => []);
  const at: number[] = [];

  for (let v = 0; v < order.length; v += 1) {
    if (u[v] === 0) {
      continue;
    }

    binding.set(farVar, order[v]);

    if (gate !== undefined && asTruth(gate(env)) !== true) {
      continue;
    }

    for (let c = 0; c < keyFns.length; c += 1) {
      cols[c].push(keyFns[c](env, order[v]));
    }

    at.push(v);
  }

  const less = (x: number, y: number): boolean => {
    for (let c = 0; c < sorts.length; c += 1) {
      const s = sorts[c];
      const d = compareSort(cols[c][x], cols[c][y], s.descending, s.nullsFirst);

      if (d !== 0) {
        return d < 0;
      }
    }

    return x < y;
  };
  const winners = topPositions(at.length, cap, less);
  const out: Row[] = [];

  for (const p of winners) {
    const v = at[p];

    binding.set(farVar, order[v]);

    const row = projectRow(proj, binding, env.params, env.graph);

    for (let k = 0; k < u[v] && out.length < cap; k += 1) {
      out.push(k === 0 ? row : { ...row });
    }

    if (out.length >= cap) {
      break;
    }
  }

  return out;
};

/**
 * The best `cap` of positions `0..n-1` under `less`, best first: a max-heap of the worst kept, as `boundedTopRows`. Swaps
 * through a temporary (item 3527): a destructuring swap built a two-element array per swap, ~5,000 a page.
 */
export const topPositions = (
  n: number,
  cap: number,
  less: (x: number, y: number) => boolean,
): number[] => {
  const h: number[] = [];

  if (cap <= 0) {
    return h;
  }

  const down = (): void => {
    let i = 0;

    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let m = i;

      if (l < h.length && less(h[m], h[l])) {
        m = l;
      }

      if (r < h.length && less(h[m], h[r])) {
        m = r;
      }

      if (m === i) {
        return;
      }

      const t = h[m];

      h[m] = h[i];
      h[i] = t;
      i = m;
    }
  };

  for (let x = 0; x < n; x += 1) {
    if (h.length < cap) {
      h.push(x);

      for (let i = h.length - 1; i > 0;) {
        const parent = (i - 1) >> 1;

        if (!less(h[parent], h[i])) {
          break;
        }

        const t = h[parent];

        h[parent] = h[i];
        h[i] = t;
        i = parent;
      }
    } else if (less(x, h[0])) {
      h[0] = x;
      down();
    }
  }

  return h.sort((x, y) => {
    if (less(x, y)) {
      return -1;
    }

    return less(y, x) ? 1 : 0;
  });
};
