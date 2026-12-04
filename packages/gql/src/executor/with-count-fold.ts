/**
 * Item 3116: `MATCH <plain chain> WITH <end>, count(*) AS c [WHERE <test of c>] RETURN <one aggregate over c, or
 * count(*)>` from per-vertex WALK COUNTS, with no row.
 *
 * Each `WITH` row is one end vertex with a non-zero walk count, and its `c` IS that count: `levelWalk`'s `u[v]` for the
 * FAR end, `walksFromStart`'s `f[v]` for the START. So the `WHERE` is tested on `c` alone, once per vertex, and the
 * `RETURN` folds over the survivors. Item 2977's `withPrefix` answered it by building the prefix's rows (200,000 here)
 * and running the suffix over them: `… WITH z, count(*) AS c WHERE c > 50 RETURN count(*)` read 148 ms two hops, and
 * 185 ms ONE hop, whose counts are in-degrees.
 *
 * EXACT. Walk counts are integers in f64, exact below 2^53, and so is a `sum` the rung checks stays below it (else it
 * declines). `avg` divides that exact sum by an exact count, as the general path's `avg` does. An EMPTY `sum` / `avg`
 * / `min` / `max` declines (`null`): its null-or-zero answer is the general path's to give.
 *
 * Declined: a `WHERE` on the `MATCH` (the chain shape carries none), a `WITH` key on a middle node or reading anything
 * but the bare end variable, a `WITH` with DISTINCT, a sort or a page, a `WHERE` reading anything but `c`, and a
 * `RETURN` with more than one item, a group key, DISTINCT, a sort or a page.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr } from '../ast.js';
import { levelWalk, reversedChainMatch } from './chain-fold-levels.js';
import { chainShapeOf, walksFromStart } from './chain-shape.js';
import type { ChainShape } from './chain-shape.js';
import type { CClause, Params } from './core.js';
import { compileExpr } from './core.js';
import { csrFor } from './csr-cache.js';
import { freePredicateVars } from './expr-analysis.js';
import type { RowsFn } from './hop-projection.js';
import { asTruth } from './scalars.js';
import { propOf } from './values.js';

type Fold = 'count*' | 'count' | 'sum' | 'avg' | 'min' | 'max';

const isStarCount = (e: Expr): boolean =>
  e.kind === 'func' && e.name.toLowerCase() === 'count' && e.star;

/** The `RETURN`'s one aggregate as a fold over `c`, or `null`. */
const foldOf = (e: Expr, countVar: string): Fold | null => {
  if (isStarCount(e)) {
    return 'count*';
  }

  if (e.kind !== 'func' || e.distinct || e.star || e.args.length !== 1) {
    return null;
  }

  const [arg] = e.args;
  const name = e.name.toLowerCase();

  if (arg.kind !== 'var' || arg.name !== countVar) {
    return null;
  }

  return name === 'count' || name === 'sum' || name === 'avg' || name === 'min' || name === 'max'
    ? name
    : null;
};

const plainProjection = (p: Extract<Clause, { kind: 'with' }>['projection']): boolean =>
  !p.distinct &&
  !p.star &&
  p.groupBy === undefined &&
  (p.orderBy?.length ?? 0) === 0 &&
  p.skip === undefined &&
  p.limit === undefined;

/** The `WITH`'s aggregate: `count(*)`, or item 3117's `sum` / `count` of ONE property of a named variable. */
type WithAgg =
  | { readonly kind: 'star' }
  | { readonly kind: 'sum' | 'count'; readonly variable: string; readonly prop: string };

const withAggOf = (e: Expr): WithAgg | null => {
  if (isStarCount(e)) {
    return { kind: 'star' };
  }

  if (e.kind !== 'func' || e.distinct || e.star || e.args.length !== 1) {
    return null;
  }

  const name = e.name.toLowerCase();
  const [arg] = e.args;

  if ((name !== 'sum' && name !== 'count') || arg.kind !== 'prop') {
    return null;
  }

  return { kind: name, variable: arg.variable, prop: arg.key };
};

/** The `WITH` as (end variable, aggregate alias, aggregate), or `null`. */
const withCountOf = (
  w: Extract<Clause, { kind: 'with' }>,
): { readonly key: string; readonly count: string; readonly agg: WithAgg } | null => {
  const { items } = w.projection;

  if (!plainProjection(w.projection) || items.length !== 2) {
    return null;
  }

  const [k, c] = items;
  const agg = withAggOf(c.expr);

  if (
    k.expr.kind !== 'var' ||
    (k.alias !== undefined && k.alias !== k.expr.name) ||
    agg === null ||
    c.alias === undefined
  ) {
    return null;
  }

  return { key: k.expr.name, count: c.alias, agg };
};

/**
 * Item 3117: per-vertex seeds of one property for the seeded walk (`walksFromStart`'s `seed`): the value where it is a
 * safe integer, a 1 where it is non-null (for `count`), and the largest magnitude. `null` for any other value, which
 * the general path's `sum` would type-check: the run declines.
 */
const seedsOf = (
  order: readonly Vertex[],
  prop: string,
): { readonly x: Float64Array; readonly nn: Float64Array; readonly maxAbs: number } | null => {
  const x = new Float64Array(order.length);
  const nn = new Float64Array(order.length);
  let maxAbs = 0;

  for (let i = 0; i < order.length; i += 1) {
    const value = propOf(order[i], prop);

    if (value === null || value === undefined) {
      continue;
    }

    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
      return null;
    }

    x[i] = value;
    nn[i] = 1;
    maxAbs = Math.max(maxAbs, Math.abs(value));
  }

  return { x, nn, maxAbs };
};

/**
 * Item 3117: each end vertex's `WITH` value, or `null` to decline. `count(*)` is the walk count. `sum(x)` / `count(x)`
 * over the OTHER end's property are the walk recurrence SEEDED with `x` (and with 1 where `x` is non-null) at that end:
 * forward for a START key, over the REVERSED chain (item 2983) for a FAR key. A vertex with walks but no non-null `x`
 * gets `sum` 0, as the general path's `sum` over all-NULL does (measured, item 3117). A sum past 2^53 declines, bounded
 * by `max |x| * Σ walks`.
 */
const withValues = (
  graph: Graph,
  shape: ChainShape,
  reversed: ChainShape | null,
  onStart: boolean,
  agg: WithAgg,
): { readonly walks: Float64Array; readonly values: Float64Array } | null => {
  const { levels, startLabel } = shape;
  const walks = onStart
    ? walksFromStart(graph, levels, startLabel).f
    : levelWalk(graph, levels, startLabel).u;

  if (agg.kind === 'star') {
    return { walks, values: walks };
  }

  const seeded = onStart ? shape : reversed;

  if (seeded === null) {
    return null;
  }

  const { order } = csrFor(graph, !seeded.levels[0].forward, [seeded.levels[0].type]);
  const seeds = seedsOf(order, agg.prop);

  if (seeds === null) {
    return null;
  }

  let total = 0;

  for (const w of walks) {
    total += w;
  }

  if (seeds.maxAbs * total > Number.MAX_SAFE_INTEGER) {
    return null;
  }

  const nonNull = walksFromStart(graph, seeded.levels, seeded.startLabel, seeds.nn).f;

  if (agg.kind === 'count') {
    return { walks, values: nonNull };
  }

  return { walks, values: walksFromStart(graph, seeded.levels, seeded.startLabel, seeds.x).f };
};

const valueOf = (fold: Fold, sum: number, rows: number, min: number, max: number): number => {
  switch (fold) {
    case 'sum':
      return sum;
    case 'avg':
      return sum / rows;
    case 'min':
      return min;
    case 'max':
      return max;
    default:
      return rows;
  }
};

export const detectWithCountFold = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const [m, w, r] = clauses;
  const [, , cr] = compiled;

  if (
    clauses.length !== 3 ||
    m.kind !== 'match' ||
    w.kind !== 'with' ||
    r.kind !== 'return' ||
    cr?.kind !== 'return'
  ) {
    return null;
  }

  const shape = chainShapeOf(m, 1);
  const wc = withCountOf(w);

  if (
    shape === null ||
    wc === null ||
    !plainProjection(r.projection) ||
    r.projection.items.length !== 1
  ) {
    return null;
  }

  const { pattern } = shape;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;
  const onStart = wc.key === startVar;

  if ((!onStart && wc.key !== farVar) || startVar === farVar) {
    return null;
  }

  // Item 3117: a `sum` / `count` reads the OTHER end's property, and a far key needs the reversed chain.
  if (wc.agg.kind !== 'star' && wc.agg.variable !== (onStart ? farVar : startVar)) {
    return null;
  }

  const reversedMatch = onStart || wc.agg.kind === 'star' ? null : reversedChainMatch(m);
  const reversed = reversedMatch === null ? null : chainShapeOf(reversedMatch, 1);
  const [item] = r.projection.items;
  const fold = foldOf(item.expr, wc.count);
  const { where } = w;

  if (
    fold === null ||
    (where !== undefined && [...freePredicateVars(where)].some((n) => n !== wc.count))
  ) {
    return null;
  }

  const test = where === undefined ? undefined : compileExpr(where);
  const outName = cr.projection.items[0].name;

  return (graph: Graph, params: Params) => {
    const got = withValues(graph, shape, reversed, onStart, wc.agg);

    if (got === null) {
      return null;
    }

    const { walks, values } = got;
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    let rows = 0;
    let sum = 0;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;

    for (let v = 0; v < walks.length; v += 1) {
      if (walks[v] === 0) {
        continue;
      }

      const c = values[v];

      if (test !== undefined) {
        binding.set(wc.count, c);

        if (asTruth(test(env)) !== true) {
          continue;
        }
      }

      rows += 1;
      sum += c;
      min = Math.min(min, c);
      max = Math.max(max, c);
    }

    if (fold === 'count*' || fold === 'count') {
      return [{ [outName]: rows }];
    }

    if (rows === 0 || sum > Number.MAX_SAFE_INTEGER) {
      return null;
    }

    return [{ [outName]: valueOf(fold, sum, rows, min, max) }];
  };
};
