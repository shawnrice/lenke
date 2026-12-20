/**
 * Item 3018's last-hop pair count (`detectLastHopPairCount`), moved here from `chain-fold-levels.ts` at item 3450 (that
 * file sits at its line cap), with item 3450's column arm (`columnCompareCount`).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { isLoneStarCount, levelWalk, withoutWhere } from '../aggregate/chain-fold-levels.js';
import { chainShapeOf } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params } from '../core.js';
import { compileExpr } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import { asTruth } from '../scalars.js';
import { column, compareOf, holds } from './hop-compare-count.js';
import type { AlwaysRowsFn } from './hop-projection.js';

type FoldEnv = { binding: Map<string, unknown>; params: Params; graph: Graph };

/**
 * Item 3450: Σ over last-hop edges x -> z of (walks reaching x) · [x.p <op> z.q], from item 3138's per-vertex NUMBER
 * columns. A null or absent value is UNKNOWN and never counts; any other non-number, or a NaN, makes `column` decline
 * (`null`), so the compiled per-edge predicate answers and raises as before.
 */
const columnCompareCount = (
  order: readonly Vertex[],
  walk: { readonly u: Float64Array; readonly off: Int32Array; readonly nbr: Int32Array },
  lastLabel: string | undefined,
  cmp: NonNullable<ReturnType<typeof compareOf>>,
): number | null => {
  const xs = column(order, cmp.startKey, undefined);
  const zs = column(order, cmp.farKey, lastLabel);

  if (xs === null || zs === null) {
    return null;
  }

  const { u, off, nbr } = walk;
  let total = 0;

  for (let x = 0; x < order.length; x += 1) {
    const w = u[x];

    if (w === 0 || xs.ok[x] === 0) {
      continue;
    }

    const vx = xs.val[x];

    for (let k = off[x], end = off[x + 1]; k < end; k += 1) {
      const z = nbr[k];

      if (zs.ok[z] === 1 && holds(cmp.op, vx, zs.val[z])) {
        total += w;
      }
    }
  }

  return total;
};

/**
 * Item 3018: `MATCH <plain chain of two or more hops> WHERE <predicate reading only the LAST HOP's two endpoints>
 * RETURN count(*)` — e.g. `WHERE b.k <> z.k` over `(a)->(b)->(z)`. Every walk's last edge `x -> z` binds both
 * variables the predicate reads, so the count is Σ over last-hop edges of (walks reaching `x`) · [predicate(x, z) is
 * TRUE]: the weights from one forward `levelWalk` over the earlier hops, the predicate the ENGINE'S OWN compiled
 * `WHERE`, evaluated once per weighted EDGE rather than per walk — on exactly the (x, z) pairs some walk binds, so a
 * raise is the general path's. The general path built a row per walk (495 ms at 800,000 two-hop walks).
 */
export const detectLastHopPairCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): AlwaysRowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const where = m.kind === 'match' ? m.where : undefined;
  const shape = where === undefined ? null : chainShapeOf(withoutWhere(m), 2);

  if (shape === null || where === undefined || !isLoneStarCount(ret.projection)) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const { segments } = pattern;
  const xVar = segments[segments.length - 2].node.variable;
  const zVar = segments[segments.length - 1].node.variable;
  const others = new Set([
    pattern.start.variable,
    ...segments.slice(0, -2).map((seg) => seg.node.variable),
  ]);
  const reads = freePredicateVars(where);

  if (
    xVar === undefined ||
    zVar === undefined ||
    xVar === zVar ||
    others.has(xVar) ||
    others.has(zVar) ||
    reads.size !== 2 ||
    !reads.has(xVar) ||
    !reads.has(zVar)
  ) {
    return null;
  }

  const test = compileExpr(where);
  // Item 3450: one comparison of two plain properties reads item 3138's number columns, not the compiled predicate per
  // edge; a column holding anything but non-NaN numbers and nulls declines to the per-edge loop below.
  const cmp = compareOf(where, xVar, zVar);
  const [{ name: outName }] = cret.projection.items;
  const last = levels[levels.length - 1];

  return (graph: Graph, params: Params) => {
    const { u, order } = levelWalk(graph, levels.slice(0, -1), startLabel);
    const { off, nbr } = csrFor(graph, !last.forward, [last.type]);
    const columns =
      cmp === null ? null : columnCompareCount(order, { u, off, nbr }, last.label, cmp);

    if (columns !== null) {
      return [{ [outName]: columns }];
    }

    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    let total = 0;

    for (let x = 0; x < order.length; x += 1) {
      const w = u[x];

      if (w === 0) {
        continue;
      }

      binding.set(xVar, order[x]);

      for (let k = off[x], end = off[x + 1]; k < end; k += 1) {
        const z = nbr[k];

        if (last.label !== undefined && !order[z].labelSet.has(last.label)) {
          continue;
        }

        binding.set(zVar, order[z]);

        if (asTruth(test(env)) === true) {
          total += w;
        }
      }
    }

    return [{ [outName]: total }];
  };
};
