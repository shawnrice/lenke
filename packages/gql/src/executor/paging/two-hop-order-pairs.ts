/**
 * Item 3027: a two-hop `count(*)` whose WHERE ORDERS a start value against a far value (`WHERE z.n > a.n`), counted per
 * MIDDLE vertex in O(d log d) instead of per (start, far) pair. Every walk passes one middle `b`, so the count is Σ over
 * `b` of #{(start, end) value pairs of `b` with `x OP y`}: sort `b`'s start values and its end values, and count the
 * pairs with two pointers. Multiplicity is per EDGE, as the walks are.
 *
 * ONLY PLAIN NUMBERS: a null side is never TRUE and drops; a non-NaN number orders as JS numbers do (the numeric model
 * is one f64). ANY OTHER value (NaN, a string, a temporal, a list) answers `null`, and the caller falls back to item
 * 2991's per-pair rung, which evaluates the engine's own compiled comparison. Values are evaluated only for vertices a
 * walk binds (a start of a middle with an end, an end of a middle with a start), as item 3022 does. Label tests read
 * per-vertex masks (item 3023).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Expr } from '../../ast.js';
import { labelMask } from '../aggregate/two-hop-key-pairs.js';
import type { Level } from '../chain-shape.js';
import type { CompiledExpr, Params } from '../core.js';
import { compileExpr } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';

/** `x OP y` for x a START value and y a FAR value. */
export type OrderOp = '<' | '<=' | '>' | '>=';

/** #{(a, b) : a < b} (`strict`) or a <= b, over two ASCENDING arrays. */
const countBelow = (xs: Float64Array, ys: Float64Array, strict: boolean): number => {
  let i = 0;
  let total = 0;

  for (const y of ys) {
    while (i < xs.length && (strict ? xs[i] < y : xs[i] <= y)) {
      i += 1;
    }

    total += i;
  }

  return total;
};

const pairsSatisfying = (xs: Float64Array, ys: Float64Array, op: OrderOp): number => {
  switch (op) {
    case '<':
      return countBelow(xs, ys, true);
    case '<=':
      return countBelow(xs, ys, false);
    case '>':
      return countBelow(ys, xs, true);
    default:
      return countBelow(ys, xs, false);
  }
};

const grow = (a: Float64Array): Float64Array => {
  const b = new Float64Array(a.length * 2);

  b.set(a);

  return b;
};

const NOT_YET = 0;
const NUMBER = 1;
const NULLISH = 2;

/** Per-vertex numeric cache: `undefined` when some value is not a plain number or null (the caller declines). */
const numberOf = (
  state: Uint8Array,
  vals: Float64Array,
  v: number,
  read: (v: Vertex) => unknown,
  vertex: Vertex,
): number | null | undefined => {
  if (state[v] === NOT_YET) {
    // The reader and its vertex are PASSED, not closed over: a closure per lookup was ~3.2M allocations at scale.
    const x = read(vertex);

    if (x === null || x === undefined) {
      state[v] = NULLISH;
    } else if (typeof x === 'number' && !Number.isNaN(x)) {
      state[v] = NUMBER;
      vals[v] = x;
    } else {
      return undefined;
    }
  }

  return state[v] === NUMBER ? vals[v] : null;
};

export const twoHopOrderedPairCount = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  values: { readonly start: (v: Vertex) => unknown; readonly far: (v: Vertex) => unknown },
  op: OrderOp,
): number | null => {
  const [first, second] = levels;
  const back = csrFor(graph, first.forward, [first.type]);
  const ahead = csrFor(graph, !second.forward, [second.type]);
  const { order } = back;
  const n = order.length;
  const sMask = labelMask(order, startLabel);
  const bMask = labelMask(order, first.label);
  const zMask = labelMask(order, second.label);
  const sState = new Uint8Array(n);
  const zState = new Uint8Array(n);
  const sVals = new Float64Array(n);
  const zVals = new Float64Array(n);
  // Item 3035: SCRATCH typed arrays, grown on demand and sorted in place over their used prefix — two
  // `Float64Array.from(...)` per middle (400,000 at 200,000 nodes) were most of this rung's +455 MiB peak.
  let xs: Float64Array = new Float64Array(64);
  let ys: Float64Array = new Float64Array(64);
  let total = 0;

  for (let b = 0; b < n; b += 1) {
    if (bMask?.[b] === 0) {
      continue;
    }

    let nx = 0;
    let ny = 0;

    let starts = 0;
    let ends = 0;

    for (let k = back.off[b], end = back.off[b + 1]; k < end; k += 1) {
      starts += sMask === undefined || sMask[back.nbr[k]] === 1 ? 1 : 0;
    }

    for (let k = ahead.off[b], end = ahead.off[b + 1]; k < end; k += 1) {
      ends += zMask === undefined || zMask[ahead.nbr[k]] === 1 ? 1 : 0;
    }

    if (starts === 0 || ends === 0) {
      continue;
    }

    for (let k = back.off[b], end = back.off[b + 1]; k < end; k += 1) {
      const s = back.nbr[k];

      if (sMask?.[s] !== 0) {
        const x = numberOf(sState, sVals, s, values.start, order[s]);

        if (x === undefined) {
          return null;
        }

        if (x !== null) {
          if (nx === xs.length) {
            xs = grow(xs);
          }

          xs[nx] = x;
          nx += 1;
        }
      }
    }

    for (let k = ahead.off[b], end = ahead.off[b + 1]; k < end; k += 1) {
      const z = ahead.nbr[k];

      if (zMask?.[z] !== 0) {
        const y = numberOf(zState, zVals, z, values.far, order[z]);

        if (y === undefined) {
          return null;
        }

        if (y !== null) {
          if (ny === ys.length) {
            ys = grow(ys);
          }

          ys[ny] = y;
          ny += 1;
        }
      }
    }

    total += pairsSatisfying(xs.subarray(0, nx).sort(), ys.subarray(0, ny).sort(), op);
  }

  return total;
};

const FLIPPED: Record<OrderOp, OrderOp> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

const readsOnly = (vars: ReadonlySet<string>, v: string): boolean => vars.size === 1 && vars.has(v);

/**
 * `<start expr> OP <far expr>` (either order) over EXACTLY two hops, compiled to a counter that answers `null` to
 * decline (a value that is not a plain number); `null` here when the `WHERE` is not that shape.
 */
export const compileOrderedPairCount = (
  where: Expr,
  startVar: string,
  farVar: string,
  levels: readonly Level[],
  startLabel: string | undefined,
): ((graph: Graph, params: Params) => number | null) | null => {
  if (where.kind !== 'compare' || where.op === '=' || where.op === '<>') {
    return null;
  }

  const l = freePredicateVars(where.left);
  const r = freePredicateVars(where.right);
  let op: OrderOp = where.op;
  let start: CompiledExpr;
  let far: CompiledExpr;

  if (readsOnly(l, startVar) && readsOnly(r, farVar)) {
    start = compileExpr(where.left);
    far = compileExpr(where.right);
  } else if (readsOnly(l, farVar) && readsOnly(r, startVar)) {
    op = FLIPPED[where.op];
    start = compileExpr(where.right);
    far = compileExpr(where.left);
  } else {
    return null;
  }

  return (graph, params) => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };

    return twoHopOrderedPairCount(
      graph,
      levels,
      startLabel,
      {
        start: (v) => {
          binding.set(startVar, v);

          return start(env);
        },
        far: (v) => {
          binding.set(farVar, v);

          return far(env);
        },
      },
      op,
    );
  };
};
