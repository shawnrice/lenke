/**
 * Item 3051: `MATCH (a)-[]->(b)-[]->(z) RETURN <expr on z>, <agg>(<expr on b>)` — an aggregate over the MIDDLE node,
 * grouped by a key on the FAR node, over exactly two typed hops. Every walk through `b` to a far vertex `z` contributes
 * `b`'s value once, and there are `in(b)` such walks per edge `b -> z`, where `in(b)` is the number of qualifying
 * start edges into `b`. So one pass over the middles credits each qualifying out-edge's far-key group with weight
 * `in(b)`: `count` adds the weight, `sum` adds `weight · x`, `avg` is their quotient, `min` / `max` need only a weight
 * above zero. No walk is enumerated. The general path built one row per walk: 8.5 s at 200,000 nodes / fanout 8.
 *
 * A `sum` is EXACT for integers and within item 2401's precision contract otherwise (a weighted sum reassociates the
 * per-walk fold). A value that is not a plain number, a `NaN` or a `-0` under `min` / `max` (whose ordering rules live
 * in the general fold) DECLINES the whole query at run time, so the general path answers and raises as it always did.
 * Declined at compile time: DISTINCT, a `WHERE`, a key on anything but the far node, more than one aggregate.
 */
import type { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { chainShapeOf } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { compileExpr } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import type { RowsFn } from '../match/hop-projection.js';
import { objectKeyInterner } from '../rows.js';
import { labelMask } from './two-hop-key-pairs.js';

type AggName = 'count' | 'sum' | 'avg' | 'min' | 'max';

const AGGS = new Set<string>(['count', 'sum', 'avg', 'min', 'max']);

/** Per far-key group: walks, non-null weight, weighted sum, and the extremum (NaN until set). */
type Group = { key: unknown; walks: number; n: number; sum: number; best: number };

/** Can this value be folded here, or must the whole query decline to the general path? */
const foldable = (name: AggName, x: unknown): boolean => {
  if (x === null || x === undefined || name === 'count') {
    return true;
  }

  if (typeof x !== 'number') {
    return false;
  }

  return name === 'sum' || name === 'avg' || !(Number.isNaN(x) || Object.is(x, -0));
};

const cell = (name: AggName, g: Group): unknown => {
  if (name === 'count') {
    return g.n;
  }

  if (name === 'sum') {
    return g.sum;
  }

  if (name === 'avg') {
    return g.n === 0 ? null : g.sum / g.n;
  }

  return g.n === 0 ? null : g.best;
};

export const detectMiddleAggregateGrouped = (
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
    p.distinct ||
    p.star ||
    p.items.length !== 2 ||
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

  if (midVar === undefined || farVar === undefined || midVar === farVar || midVar === startVar) {
    return null;
  }

  const aggAt = cret.projection.items.findIndex((item) => item.isAgg);
  const keyAt = 1 - aggAt;
  const agg = p.items[aggAt]?.expr;
  const keyReads = freePredicateVars(p.items[keyAt]?.expr ?? { kind: 'lit', value: null });

  if (
    aggAt === -1 ||
    cret.projection.items[keyAt].isAgg ||
    agg?.kind !== 'func' ||
    !AGGS.has(agg.name) ||
    agg.distinct ||
    agg.star ||
    agg.args.length !== 1 ||
    keyReads.size !== 1 ||
    !keyReads.has(farVar)
  ) {
    return null;
  }

  const argReads = freePredicateVars(agg.args[0]);

  if (argReads.size !== 1 || !argReads.has(midVar)) {
    return null;
  }

  const name = agg.name as AggName;
  const argFn = compileExpr(agg.args[0]);
  const keyFn = compileExpr(p.items[keyAt].expr);
  const names = cret.projection.items.map((item) => item.name);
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
    const groupKey = objectKeyInterner();
    const groupOf = new Map<unknown, Group>();
    const farGroup: (Group | undefined)[] = new Array<Group | undefined>(order.length);

    for (let b = 0; b < order.length; b += 1) {
      if (bMask?.[b] === 0) {
        continue;
      }

      let inB = 0;

      for (let k = back.off[b], end = back.off[b + 1]; k < end; k += 1) {
        if (sMask === undefined || sMask[back.nbr[k]] === 1) {
          inB += 1;
        }
      }

      if (inB === 0 || ahead.off[b] === ahead.off[b + 1]) {
        continue;
      }

      binding.set(midVar, order[b]);

      const x = argFn(env);

      if (!foldable(name, x)) {
        return null;
      }

      const present = x !== null && x !== undefined;

      for (let k = ahead.off[b], end = ahead.off[b + 1]; k < end; k += 1) {
        const z = ahead.nbr[k];

        if (zMask?.[z] === 0) {
          continue;
        }

        let g = farGroup[z];

        if (g === undefined) {
          binding.set(farVar, order[z]);

          const key = keyFn(env);
          const id = groupKey(key);

          g = groupOf.get(id);

          if (g === undefined) {
            g = { key, walks: 0, n: 0, sum: 0, best: Number.NaN };
            groupOf.set(id, g);
          }

          farGroup[z] = g;
        }

        g.walks += inB;

        if (present) {
          const v = x as number;

          g.n += inB;
          g.sum += name === 'sum' || name === 'avg' ? v * inB : 0;

          if (
            (name === 'min' || name === 'max') &&
            (Number.isNaN(g.best) || (name === 'min' ? v < g.best : v > g.best))
          ) {
            g.best = v;
          }
        }
      }
    }

    const rows: Row[] = [];

    // Columns in PROJECTION order: column order is observable, and the aggregate may be the first item.
    for (const g of groupOf.values()) {
      const row: Row = {};

      row[names[0]] = aggAt === 0 ? cell(name, g) : g.key;
      row[names[1]] = aggAt === 0 ? g.key : cell(name, g);
      rows.push(row);
    }

    return rows;
  };
};
