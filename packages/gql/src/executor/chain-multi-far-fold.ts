/**
 * Item 3012's multi-aggregate far fold (`detectChainMultiFarFold`), moved here from `chain-fold-levels.ts` at item 3449
 * (that file sits at its line cap; item 3449 added its `count(*)` arm).
 */
import type { Graph } from '@lenke/core';

import type { Clause } from '../ast.js';
import {
  chainGatesOf,
  endpointAdjust,
  foldLevel,
  type FoldPass,
  levelWalk,
  startKeepOf,
  WEIGHTED_BAIL,
  withoutWhere,
} from './chain-fold-levels.js';
import { chainShapeOf } from './chain-shape.js';
import { twoClauseReturn } from './clause-shape.js';
import type { CClause, CompiledExpr, Params, Row } from './core.js';
import { compileExpr } from './core.js';
import { freePredicateVars } from './expr-analysis.js';
import type { RowsFn } from './hop-projection.js';

type FoldEnv = { binding: Map<string, unknown>; params: Params; graph: Graph };

/** Item 3449: a constant non-null argument, so `count` over it counts every walk. */
const ONE = compileExpr({ kind: 'lit', value: 1 });

/**
 * Item 3012: SEVERAL far-node aggregates in one `RETURN` (`RETURN min(z.n), max(z.n), avg(z.n)`), each exactly
 * `detectChainFoldLevels`' single item: every item IS a `min` / `max` / `count` / `sum` / `avg` over an argument that
 * reads ONLY the far node. The walk counts are computed ONCE and `foldLevel` runs per item over them; a weighted
 * item's bail (a non-number) hands the WHOLE query back, as the single-item rung does. The general path built a row
 * per path (two hops, 800,000 rows, 521 ms) where each of the three items alone folds in ~3 ms.
 *
 * ~~TWO OR MORE HOPS: a one-hop multi-aggregate stays with `hopAggregate`, which this slot being set would hand away
 * (`rewrites.ts`), along with its index seeks.~~ Item 3438: ONE hop too, a lone undirected one included (item 3436's
 * rule for the single fold). The index-seek concern is answered at run time since items 3415/3416: `seekDeclining`
 * wraps this slot and declines when a gated start could seek. And the one-hop shape was not `hopAggregate`'s at all:
 * `multiHopAggregate` answered it, 126-140 ms directed and 252 undirected, against ~15 for each item folded alone.
 */
export const detectChainMultiFarFold = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const shape = chainShapeOf(withoutWhere(m), 1, true);
  const { projection } = ret;

  if (
    shape === null ||
    projection.items.length < 2 ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    projection.having !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (farVar === undefined) {
    return null;
  }

  const folds: { name: FoldPass['name']; distinct: boolean; argFn: CompiledExpr; out: string }[] =
    [];

  for (const [i, item] of projection.items.entries()) {
    const agg = item.expr;

    // Item 3449: `count(*)` beside the far aggregates is `count(1)`, the walk count (census bU11, 135 ms).
    if (agg.kind === 'func' && agg.name === 'count' && agg.star && !agg.distinct) {
      folds.push({
        name: 'count',
        distinct: false,
        argFn: ONE,
        out: cret.projection.items[i].name,
      });
      continue;
    }

    if (
      agg.kind !== 'func' ||
      agg.star ||
      agg.args.length !== 1 ||
      (agg.name !== 'min' &&
        agg.name !== 'max' &&
        agg.name !== 'count' &&
        agg.name !== 'sum' &&
        agg.name !== 'avg')
    ) {
      return null;
    }

    const distinct = Boolean(agg.distinct);
    const reads = freePredicateVars(agg);

    if (
      (distinct && agg.name !== 'count' && agg.name !== 'sum' && agg.name !== 'avg') ||
      reads.size !== 1 ||
      !reads.has(farVar)
    ) {
      return null;
    }

    folds.push({
      name: agg.name,
      distinct,
      argFn: compileExpr(agg.args[0]),
      out: cret.projection.items[i].name,
    });
  }

  const plan = chainGatesOf(m, pattern, farVar, levels.length);

  if (plan === null) {
    return null;
  }

  const { endpoint, middleKeeps, gates } = plan;
  const { startGate, farGate: gate } = gates;

  return (graph: Graph, params: Params) => {
    const walked = levelWalk(
      graph,
      levels,
      startLabel,
      startKeepOf(startGate, pattern.start.variable, params, graph),
      middleKeeps?.(params, graph),
    );
    const { order } = walked;
    const u =
      endpoint === 'eq' || endpoint === 'neq'
        ? endpointAdjust(graph, levels, startLabel, walked.u, order, endpoint)
        : walked.u;
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const row: Row = {};

    // Columns in PROJECTION order: column order is observable.
    for (const { name, distinct, argFn, out } of folds) {
      const value = foldLevel({ u, order, name, distinct, argFn, env, binding, farVar, gate });

      if (value === WEIGHTED_BAIL) {
        return null;
      }

      row[out] = value;
    }

    return [row];
  };
};
