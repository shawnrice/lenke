/**
 * Item 3012's multi-aggregate far fold (`detectChainMultiFarFold`), moved here from `chain-fold-levels.ts` at item 3449
 * (that file sits at its line cap; item 3449 added its `count(*)` arm).
 */
import type { Graph } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import { chainShapeOf } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, CompiledExpr, Params, Row } from '../core.js';
import { compileExpr } from '../core.js';
import { freePredicateVars } from '../expr-analysis.js';
import type { RowsFn } from '../match/hop-projection.js';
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

type FoldEnv = { binding: Map<string, unknown>; params: Params; graph: Graph };

/** Item 3449: a constant non-null argument, so `count` over it counts every walk. */
const ONE = compileExpr({ kind: 'lit', value: 1 });

/** Item 3451: is this a population / sample standard deviation call? */
const isStddev = (e: Expr | undefined): boolean =>
  e?.kind === 'func' && (e.name === 'stddev_pop' || e.name === 'stddev_samp');

/** `x * x` for a number; anything else passes through, so the weighted `sum`'s bail hands the query back. */
const squared =
  (argFn: CompiledExpr): CompiledExpr =>
  (env) => {
    const x = argFn(env);

    return typeof x === 'number' ? x * x : x;
  };

/**
 * Item 3451: the general path's one-pass deviation (`core.ts`: `(sq - s*s/n) / (n or n-1)`, clamped at 0, null below
 * one / two values) over WEIGHTED sums: `s = Σ w·x`, `sq = Σ w·x²`, `n = Σ w` over non-null values. The same formula
 * re-associated, inside item 2401's precision contract for `stddev_pop` / `stddev_samp`. A bail in any part bails.
 */
const deviation = (kind: 'pop' | 'samp', s: unknown, sq: unknown, n: unknown): unknown => {
  if (s === WEIGHTED_BAIL || sq === WEIGHTED_BAIL || n === WEIGHTED_BAIL) {
    return WEIGHTED_BAIL;
  }

  const count = Number(n);

  if (kind === 'samp' ? count < 2 : count === 0) {
    return null;
  }

  const sum = Number(s);
  const variance = (Number(sq) - (sum * sum) / count) / (kind === 'samp' ? count - 1 : count);

  return Math.sqrt(Math.max(0, variance));
};

type ItemFold = {
  name: FoldPass['name'];
  distinct: boolean;
  argFn: CompiledExpr;
  out: string;
  stddev?: 'pop' | 'samp';
};

/** One RETURN item as its fold, or `null` to decline the whole query. */
const itemFold = (agg: Expr, farVar: string, out: string): ItemFold | null => {
  if (agg.kind !== 'func') {
    return null;
  }

  // Item 3449: `count(*)` beside the far aggregates is `count(1)`, the walk count (census bU11, 135 ms).
  if (agg.name === 'count' && agg.star && !agg.distinct) {
    return { name: 'count', distinct: false, argFn: ONE, out };
  }

  const reads = freePredicateVars(agg);

  if (agg.star || agg.args.length !== 1 || reads.size !== 1 || !reads.has(farVar)) {
    return null;
  }

  // Item 3451: `stddev_pop` / `stddev_samp`, from weighted `sum(x)`, `sum(x*x)` and `count(x)`.
  if (isStddev(agg)) {
    return agg.distinct
      ? null
      : {
          name: 'sum',
          distinct: false,
          argFn: compileExpr(agg.args[0]),
          out,
          stddev: agg.name === 'stddev_samp' ? 'samp' : 'pop',
        };
  }

  const { name } = agg;
  const distinct = Boolean(agg.distinct);

  if (
    (name !== 'min' && name !== 'max' && name !== 'count' && name !== 'sum' && name !== 'avg') ||
    (distinct && name !== 'count' && name !== 'sum' && name !== 'avg')
  ) {
    return null;
  }

  return { name, distinct, argFn: compileExpr(agg.args[0]), out };
};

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
    (projection.items.length < 2 && !isStddev(projection.items[0]?.expr)) ||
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

  const folds: ItemFold[] = [];

  for (const [i, item] of projection.items.entries()) {
    const fold = itemFold(item.expr, farVar, cret.projection.items[i].name);

    if (fold === null) {
      return null;
    }

    folds.push(fold);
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
    for (const { name, distinct, argFn, out, stddev } of folds) {
      const fold = (n: FoldPass['name'], fn: CompiledExpr): unknown =>
        foldLevel({ u, order, name: n, distinct, argFn: fn, env, binding, farVar, gate });
      const value =
        stddev === undefined
          ? fold(name, argFn)
          : deviation(
              stddev,
              fold('sum', argFn),
              fold('sum', squared(argFn)),
              fold('count', argFn),
            );

      if (value === WEIGHTED_BAIL) {
        return null;
      }

      row[out] = value;
    }

    return [row];
  };
};
