/**
 * Item 3050: `MATCH (a)-[]->(b)-[]->(z) RETURN DISTINCT <expr on b>` — the distinct values over the MIDDLE vertices
 * that some two-hop walk passes through. A middle `b` is on a walk exactly when it carries its label, has a
 * qualifying edge IN from a start and a qualifying edge OUT to a far vertex: two degree tests per vertex, no walk
 * enumerated. The general path built a row per walk and deduplicated them: 2.6 s at 200,000 nodes / fanout 8 for 98
 * rows, against `RETURN b.k, count(*)`'s 46 ms. Item 3017 tests a middle the same way for `count(DISTINCT b)`.
 *
 * The distinct value is keyed by `objectKeyInterner` (`valueKey`'s equivalence), keeping the first value seen; which
 * member represents a group, and the row order, are unspecified (2026-11-22). One projected item, reading only the
 * middle; declined: a `WHERE`, a sort or page, any chain that is not exactly two typed hops.
 */
import type { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { labelMask } from '../aggregate/two-hop-key-pairs.js';
import { chainShapeOf } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { compileExpr } from '../core.js';
import { type CsrTables, csrFor } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import type { RowsFn } from '../match/hop-projection.js';
import { objectKeyInterner } from '../rows.js';

/** Does any neighbour of `v` in `t` pass `mask` (absent: every neighbour does)? */
const anyNeighbour = (t: CsrTables, v: number, mask: Uint8Array | undefined): boolean => {
  for (let k = t.off[v], end = t.off[v + 1]; k < end; k += 1) {
    if (mask === undefined || mask[t.nbr[k]] === 1) {
      return true;
    }
  }

  return false;
};

export const detectMiddleDistinctProjection = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const shape = chainShapeOf(m, 2);
  const p = ret.projection;

  if (
    shape?.levels.length !== 2 ||
    !p.distinct ||
    p.star ||
    p.items.length !== 1 ||
    p.groupBy !== undefined ||
    p.having !== undefined ||
    (p.orderBy?.length ?? 0) > 0 ||
    p.skip !== undefined ||
    p.limit !== undefined
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const midVar = pattern.segments[0].node.variable;
  const farVar = pattern.segments[1].node.variable;
  const reads = freePredicateVars(p.items[0].expr);

  if (
    midVar === undefined ||
    midVar === startVar ||
    midVar === farVar ||
    reads.size !== 1 ||
    !reads.has(midVar) ||
    cret.projection.items[0].isAgg
  ) {
    return null;
  }

  const fn = compileExpr(p.items[0].expr);
  const [name] = cret.projection.items.map((item) => item.name);
  const [first, second] = levels;

  return (graph: Graph, params: Params) => {
    const back = csrFor(graph, first.forward, [first.type]);
    const ahead = csrFor(graph, !second.forward, [second.type]);
    const { order } = back;
    const sMask = labelMask(order, startLabel);
    const bMask = labelMask(order, first.label);
    const zMask = labelMask(order, second.label);
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const key = objectKeyInterner();
    const seen = new Set<unknown>();
    const rows: Row[] = [];

    for (let b = 0; b < order.length; b += 1) {
      if (bMask?.[b] === 0 || !anyNeighbour(back, b, sMask) || !anyNeighbour(ahead, b, zMask)) {
        continue;
      }

      binding.set(midVar, order[b]);

      const value = fn(env);
      const k = key(value);

      if (!seen.has(k)) {
        seen.add(k);
        rows.push({ [name]: value });
      }
    }

    return rows;
  };
};
