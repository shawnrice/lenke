/**
 * Item 3017: `MATCH (a)-[]->(b)-[]->(z) RETURN <key on z>, count(DISTINCT b)` — over EXACTLY two hops, the number of
 * distinct MIDDLE vertices per far-key group — without a row per walk.
 *
 * A middle `b` is in group K exactly when some walk passes it and ends at a `z` keyed K: `b` has at least one
 * admitted start behind it (the first hop's reverse adjacency, the start label) and at least one admitted end ahead
 * of it whose key is K. So each group's distinct count is the number of such `b`: one pass over the middles, each
 * adding 1 to every DISTINCT key among its ends (a per-key stamp dedupes a key reached twice from one `b`). Keys are
 * the engine's grouping equivalence (`objectKeyInterner`), each evaluated once per END vertex that some walk binds —
 * only `b`s with a start reach their ends — and a group's output key is its first-seen member. The general path
 * built a row per walk and a distinct set per group (746 ms at 800,000 walks). Group order is unspecified.
 *
 * Declined: other than two hops, a `WHERE`, any other aggregate or a non-DISTINCT count, a key reading anything but
 * the far node, a middle variable repeated elsewhere in the pattern.
 */
import type { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { labelMask } from '../aggregate/two-hop-key-pairs.js';
import { chainShapeOf } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { compileExpr } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import type { RowsFn } from '../match/hop-projection.js';
import { objectKeyInterner } from '../rows.js';

export const detectMiddleDistinctGroupedCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const shape = chainShapeOf(m, 2);
  const { projection } = ret;

  if (
    shape?.levels.length !== 2 ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length !== 2
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const midVar = pattern.segments[0].node.variable;
  const farVar = pattern.segments[1].node.variable;

  if (midVar === undefined || farVar === undefined || midVar === farVar || midVar === startVar) {
    return null;
  }

  const countAt = projection.items.findIndex(
    ({ expr }) =>
      expr.kind === 'func' &&
      expr.name === 'count' &&
      !expr.star &&
      Boolean(expr.distinct) &&
      expr.args.length === 1 &&
      expr.args[0].kind === 'var' &&
      expr.args[0].name === midVar,
  );
  const keyAt = 1 - countAt;

  if (countAt === -1) {
    return null;
  }

  const reads = freePredicateVars(projection.items[keyAt].expr);

  if (cret.projection.items[keyAt].isAgg || reads.size !== 1 || !reads.has(farVar)) {
    return null;
  }

  const keyFn = compileExpr(projection.items[keyAt].expr);
  const names = cret.projection.items.map((it) => it.name);
  const [first, second] = levels;

  return (graph: Graph, params: Params) => {
    const back = csrFor(graph, first.forward, [first.type]);
    const ahead = csrFor(graph, !second.forward, [second.type]);
    const { order } = back;
    // Item 3024: labels resolved once per vertex (item 3023's masks), not a `Set.has` per neighbour.
    const sMask = labelMask(order, startLabel);
    const bMask = labelMask(order, first.label);
    const zMask = labelMask(order, second.label);
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const groupId = objectKeyInterner();
    const ids = new Map<unknown, number>();
    const keys: unknown[] = [];
    const counts: number[] = [];
    const stamp: number[] = [];
    const farId = new Int32Array(order.length).fill(-1);

    for (let b = 0; b < order.length; b += 1) {
      if (bMask?.[b] === 0) {
        continue;
      }

      let hasStart = false;

      for (let k = back.off[b], end = back.off[b + 1]; k < end && !hasStart; k += 1) {
        hasStart = sMask === undefined || sMask[back.nbr[k]] === 1;
      }

      if (!hasStart) {
        continue;
      }

      for (let k = ahead.off[b], end = ahead.off[b + 1]; k < end; k += 1) {
        const z = ahead.nbr[k];

        if (zMask?.[z] === 0) {
          continue;
        }

        let id = farId[z];

        if (id === -1) {
          binding.set(farVar, order[z]);

          const key = keyFn(env);
          const gid = groupId(key);
          const known = ids.get(gid);

          if (known === undefined) {
            id = keys.length;
            ids.set(gid, id);
            keys.push(key);
            counts.push(0);
            stamp.push(-1);
          } else {
            id = known;
          }

          farId[z] = id;
        }

        if (stamp[id] !== b) {
          stamp[id] = b;
          counts[id] += 1;
        }
      }
    }

    // Columns in PROJECTION order: column order is observable.
    return keys.map((key, id): Row => {
      const row: Row = {};

      for (const [i, name] of names.entries()) {
        row[name] = i === keyAt ? key : counts[id];
      }

      return row;
    });
  };
};
