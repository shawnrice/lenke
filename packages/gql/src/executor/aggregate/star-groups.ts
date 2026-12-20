/**
 * Item 3195's `count(*)`-only arm of `detectChainGroupedFoldLevels` (moved here because `chain-fold-levels.ts` is at its
 * line cap).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Params, Row } from '../core.js';
import { asTruth } from '../scalars.js';

type FoldEnv = { binding: Map<string, unknown>; params: Params; graph: Graph };

/**
 * Item 3195: the far-grouped fold when every aggregate is `count(*)`: a group's value is the SUM of its vertices' walk
 * counts `u_v`, which is exactly what `foldLevel` computes for `count` over `PRESENT` (a non-null cell per path), so
 * each group needs an index and a running sum, not an `at` array, a `Float64Array`, a vertex array and a `foldLevel`
 * call. At 200,000 distinct `z.n` keys that was ~65 ms of `RETURN z.n, count(*)` over one hop. Keys, key order (first
 * seen in vertex order) and the walk-count sums are the general arm's, and the gate is applied identically.
 */
export const starGroups = (input: {
  order: readonly Vertex[];
  u: Float64Array;
  binding: Map<string, unknown>;
  env: FoldEnv;
  farVar: string;
  gate: ((env: FoldEnv) => unknown) | undefined;
  keyFn: (env: FoldEnv) => unknown;
  groupId: (key: unknown) => unknown;
  /** Per output column: `true` for THE key, `false` for a `count(*)`. */
  isKey: readonly boolean[];
  names: readonly string[];
}): Row[] => {
  const { order, u, binding, env, farVar, gate, keyFn, groupId, isKey, names } = input;
  const index = new Map<unknown, number>();
  const keys: unknown[] = [];
  const sums: number[] = [];

  for (let v = 0; v < order.length; v += 1) {
    if (u[v] === 0) {
      continue;
    }

    binding.set(farVar, order[v]);

    if (gate !== undefined && asTruth(gate(env)) !== true) {
      continue;
    }

    const key = keyFn(env);
    const id = groupId(key);
    const at = index.get(id);

    if (at === undefined) {
      index.set(id, keys.length);
      keys.push(key);
      sums.push(u[v]);
    } else {
      sums[at] += u[v];
    }
  }

  const rows: Row[] = [];

  for (let g = 0; g < keys.length; g += 1) {
    const row: Row = {};

    // Item 3605: an index loop. `for (const [i, key] of isKey.entries())` built an `[i, key]` pair per column per GROUP
    // (census cE15's in-degree top-k: 133k arrays at 66,667 groups).
    for (let i = 0; i < isKey.length; i += 1) {
      row[names[i]] = isKey[i] ? keys[g] : sums[g];
    }

    rows.push(row);
  }

  return rows;
};
