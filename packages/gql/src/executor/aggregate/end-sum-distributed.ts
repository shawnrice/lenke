/**
 * Item 3089: `MATCH <plain chain> RETURN sum(a.p + z.q)` (or `-`, either operand order) without a `WHERE`, where `a`
 * is the chain's start and `z` its far node. Item 2998 answers the shape per distinct (start, far) pair, which is
 * O(pairs): 2,030 ms at two hops over 200,000 nodes / fanout 8.
 *
 * THE SUM DISTRIBUTES OVER THE WALKS. A walk contributes `a.p ± z.q` when BOTH ends hold a value (`+` / `-` with a
 * null is null, which `sum` skips), so the total is `Σ_a a.p · N(a) ± Σ_z z.q · M(z)`:
 *
 * - `M(z)`: the walks into `z` from starts holding `p` (`levelWalk` with that start keep);
 * - `N(a)`: the walks from fars holding `q` back to `a` (the same walk over the REVERSED chain).
 *
 * That is O(V + E) per level. It is EXACT only in safe integers with `Σ |x| · walks ≤ 2^53`. So a fractional value,
 * a non-number (which `+` would not simply add) or an oversized total makes the returned function answer `null`, and
 * item 2998's pair walk answers through `orRows`. So does an empty sum, whose value is that path's.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import { chainShapeOf } from '../chain-shape.js';
import type { Level } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause } from '../core.js';
import type { RowsFn } from '../match/hop-projection.js';
import { levelWalk, withoutWhere } from './chain-fold-levels.js';

type EndSumSplit = {
  readonly startKey: string;
  readonly farKey: string;
  readonly startSign: 1 | -1;
  readonly farSign: 1 | -1;
};

const endSumSplit = (arg: Expr, startVar: string, farVar: string): EndSumSplit | undefined => {
  if (arg.kind !== 'arith' || arg.tail.length !== 1) {
    return undefined;
  }

  const [[op, right]] = arg.tail;
  const left = arg.head;

  if ((op !== '+' && op !== '-') || left.kind !== 'prop' || right.kind !== 'prop') {
    return undefined;
  }

  const sign = op === '+' ? 1 : -1;

  if (left.variable === startVar && right.variable === farVar) {
    return { startKey: left.key, farKey: right.key, startSign: 1, farSign: sign };
  }

  if (left.variable === farVar && right.variable === startVar) {
    return { startKey: right.key, farKey: left.key, startSign: sign, farSign: 1 };
  }

  return undefined;
};

/** The chain read backwards: the far label first, each hop flipped, each node label shifted one level. */
const reversedLevels = (
  levels: readonly Level[],
  startLabel: string | undefined,
): { levels: Level[]; startLabel: string | undefined } => {
  const n = levels.length;

  return {
    startLabel: levels[n - 1].label,
    levels: levels.map((_, j) => {
      const hop = levels[n - 1 - j];

      return {
        type: hop.type,
        forward: !hop.forward,
        label: j === n - 1 ? startLabel : levels[n - 2 - j].label,
      };
    }),
  };
};

const holds =
  (key: string) =>
  (v: Vertex): boolean => {
    const x = v.properties[key];

    return x !== undefined && x !== null;
  };

type Tally = { total: number; magnitude: number; walks: number };

/** Adds `sign · x · w` per vertex holding `key`; `false` for a value the exact sum cannot take. */
const addEnd = (
  tally: Tally,
  u: Float64Array,
  order: readonly Vertex[],
  key: string,
  sign: number,
  counts: boolean,
): boolean => {
  for (let v = 0; v < order.length; v += 1) {
    const w = u[v];
    const x = w === 0 ? undefined : order[v].properties[key];

    if (x === undefined || x === null) {
      continue;
    }

    if (typeof x !== 'number' || !Number.isSafeInteger(x)) {
      return false;
    }

    tally.magnitude += Math.abs(x) * w;
    tally.total += sign * x * w;
    tally.walks += counts ? w : 0;
  }

  // `<` (item 3521): the float magnitude rounds 2^53 + 1 back to 2^53, so `<=` let an inexact sum through.
  return tally.magnitude < 2 ** 53;
};

const distributedEndSum = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  { startKey, farKey, startSign, farSign }: EndSumSplit,
): number | undefined => {
  const into = levelWalk(graph, levels, startLabel, holds(startKey));
  const back = reversedLevels(levels, startLabel);
  const outOf = levelWalk(graph, back.levels, back.startLabel, holds(farKey));
  const tally: Tally = { total: 0, magnitude: 0, walks: 0 };

  if (
    !addEnd(tally, into.u, into.order, farKey, farSign, true) ||
    !addEnd(tally, outOf.u, outOf.order, startKey, startSign, false)
  ) {
    return undefined;
  }

  return tally.walks > 0 ? tally.total : undefined;
};

export const detectChainEndSum = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const shape =
    m.kind === 'match' && m.where === undefined ? chainShapeOf(withoutWhere(m), 2) : null;
  const [item] = ret.projection.items;
  const agg = item?.expr;

  if (
    shape === null ||
    ret.projection.items.length !== 1 ||
    !cret.projection.aggregating ||
    (ret.projection.orderBy?.length ?? 0) > 0 ||
    ret.projection.groupBy !== undefined ||
    agg?.kind !== 'func' ||
    agg.name !== 'sum' ||
    Boolean(agg.distinct) ||
    agg.star ||
    agg.args.length !== 1
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;
  const split =
    startVar === undefined || farVar === undefined || startVar === farVar
      ? undefined
      : endSumSplit(agg.args[0], startVar, farVar);

  if (split === undefined) {
    return null;
  }

  const outName = cret.projection.items[0].name;

  return (graph) => {
    const total = distributedEndSum(graph, levels, startLabel, split);

    return total === undefined ? null : [{ [outName]: total }];
  };
};
