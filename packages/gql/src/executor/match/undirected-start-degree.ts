import type { Graph } from '@lenke/core';

import type { LabelExpr } from '../../ast.js';

/**
 * Item 3181: a LABELLED start with an unconstrained far end, as a sum over the start label's bucket of each vertex's
 * out- plus in-degree of the type, less its self-loops (a self-loop sits in both boxes and is emitted ONCE). Taken only
 * when that bucket is smaller than the type's edges — the edge pass below is O(E) — and only where per-type bucket
 * sizes sum soundly (one type, or no edge in two). `MATCH (a:Q)-[:F]-(z) RETURN count(*)` passed over 400,000 F edges
 * testing both ends (56 ms at 200,000 vertices) where 66,667 starts suffice.
 */
export const startDegreeSum = (
  graph: Graph,
  types: readonly string[] | undefined,
  a: LabelExpr | undefined,
  b: LabelExpr | undefined,
  perType: boolean,
): number | undefined => {
  if (types === undefined || !perType || b !== undefined) {
    return undefined;
  }

  // VACUOUS endpoints: `2 * |E_t| - loops(t)` per type, straight from the bucket size and `selfLoopsByLabel` (item
  // 482's O(1) arm, moved here from `undirectedHopCount` unchanged).
  if (a === undefined) {
    return types.reduce(
      (n, t) =>
        n + 2 * (graph.edgesByLabel.get(t)?.size ?? 0) - (graph.selfLoopsByLabel.get(t) ?? 0),
      0,
    );
  }

  if (a.kind !== 'label') {
    return undefined;
  }

  const starts = graph.verticesByLabel.get(a.name);
  const edges = types.reduce((n, t) => n + (graph.edgesByLabel.get(t)?.size ?? 0), 0);

  if (starts === undefined || starts.size >= edges) {
    return starts === undefined ? 0 : undefined;
  }

  let n = 0;

  for (const v of starts) {
    for (const t of types) {
      const out = v.adjFrom?.get(t);
      const into = v.adjTo?.get(t);

      n += (out?.size ?? 0) + (into?.size ?? 0);

      if (out !== undefined && into !== undefined) {
        for (const e of out) {
          if (e.to === v) {
            n -= 1;
          }
        }
      }
    }
  }

  return n;
};
