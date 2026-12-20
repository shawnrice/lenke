/**
 * Item 3013's two-hop `<start key> = <far key>` count, per middle vertex — moved here from `chain-fold-levels.ts` at
 * item 3036 (that file is at its line cap). See `detectChainKeyEqualityCount` below.
 */
import type { Graph } from '@lenke/core';

import type { Clause, Projection } from '../../ast.js';
import { chainShapeOf } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, CompiledExpr, Params, Row } from '../core.js';
import { compileExpr } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import { isLoneStarCount, withoutWhere } from './chain-fold-levels.js';
import { labelMask } from './two-hop-key-pairs.js';

type FoldEnv = { binding: Map<string, unknown>; params: Params; graph: Graph };

/** Item 3115's per-vertex key-id sentinels. */
const NOT_YET_ID = -2;
const NULL_ID = -1;
const UNSUPPORTED_ID = -3;

const readsOnly = (vars: ReadonlySet<string>, v: string | undefined): boolean =>
  vars.size === 1 && v !== undefined && vars.has(v);

/** A key whose GQL `=` is JS `===`, `null` for one that is never TRUE, or `unsupported` for any other value. */
const plainKey = (x: unknown, unsupported: symbol): unknown => {
  if (x === null || x === undefined) {
    return null;
  }

  if (
    typeof x === 'string' ||
    typeof x === 'boolean' ||
    (typeof x === 'number' && !Number.isNaN(x))
  ) {
    return x;
  }

  return unsupported;
};

/** Item 3013's slot composition: the key-equality rung, and on its run-time decline the per-pair rung. */
export const keyEqualityOrPairCount = (
  keyEq: ((graph: Graph, params: Params) => Row[] | null) | null,
  pair: ((graph: Graph, params: Params) => Row[]) | null,
): ((graph: Graph, params: Params) => Row[] | undefined) | null =>
  keyEq === null || pair === null
    ? pair
    : (graph, params) => keyEq(graph, params) ?? pair(graph, params);

/**
 * Item 3092: `RETURN sum(<far expr>)` / `avg(...)` / `count(...)` beside item 3013 / 3052's `count(*)`: each far vertex
 * `z` reached through a middle counts its qualifying walks `w` (`eq`, or `keyedStarts - eq` under `<>`), so the
 * aggregate is a weighted fold of `z`'s value. Exact only in safe integers with `Σ |x| · w ≤ 2^53`; any other value
 * declines (`null`), and so does an EMPTY `sum` / `avg`, whose null-or-zero answer is the pair rung's to give.
 * `MATCH (a)-->(b)-->(z) WHERE a.k <> z.k RETURN avg(z.n)` read 7,568 ms at 200,000 nodes / fanout 8.
 */
type FarAggregate = { readonly name: 'sum' | 'avg' | 'count'; readonly fn: CompiledExpr };

const farAggregateOf = (
  projection: Projection,
  farVar: string | undefined,
): FarAggregate | null => {
  const [item] = projection.items;
  const agg = item?.expr;

  if (
    farVar === undefined ||
    projection.items.length !== 1 ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.groupBy !== undefined ||
    agg?.kind !== 'func' ||
    (agg.name !== 'sum' && agg.name !== 'avg' && agg.name !== 'count') ||
    Boolean(agg.distinct) ||
    agg.star ||
    agg.args.length !== 1 ||
    !readsOnly(freePredicateVars(agg.args[0]), farVar)
  ) {
    return null;
  }

  return { name: agg.name, fn: compileExpr(agg.args[0]) };
};

const NOT_READ = Symbol('not read');

const weightedFarFold = (
  { name }: FarAggregate,
  valueOf: (z: number) => unknown,
  size: number,
): { add: (z: number, w: number) => boolean; finish: () => number | undefined } => {
  // Item 3115: a DENSE per-vertex cache, not a `Map` get per (middle, far) pair; and the weight ACCUMULATED per far
  // vertex, folded once per vertex in `finish`. Each value is still EVALUATED at its first add, in walk order, so a
  // raising far expression raises where it did; a non-integer still declines at that add. The magnitude check moves
  // to `finish`, which declines exactly when the running check would have (the magnitude only grows), and an exact
  // integer sum is the same in any order.
  const cache: unknown[] = Array.from({ length: size }, () => NOT_READ);
  const weights = new Float64Array(size);
  let count = 0;

  return {
    add: (z, w) => {
      if (w === 0) {
        return true;
      }

      let x = cache[z];

      if (x === NOT_READ) {
        x = valueOf(z);
        cache[z] = x;
      }

      if (x === null || x === undefined) {
        return true;
      }

      // `count(expr)` counts every non-null value, of any type.
      if (name === 'count') {
        count += w;

        return true;
      }

      if (typeof x !== 'number' || !Number.isSafeInteger(x)) {
        return false;
      }

      weights[z] += w;
      count += w;

      return true;
    },
    finish: () => {
      if (name === 'count') {
        return count;
      }

      if (count === 0) {
        return undefined;
      }

      let total = 0;
      let magnitude = 0;

      for (let z = 0; z < size; z += 1) {
        const w = weights[z];

        if (w > 0) {
          const x = cache[z] as number;

          magnitude += Math.abs(x) * w;
          total += x * w;
        }
      }

      // `>=` (item 3521): the float magnitude rounds 2^53 + 1 back to 2^53, so `>` let an inexact total through.
      if (magnitude >= 2 ** 53) {
        return undefined;
      }

      return name === 'sum' ? total : total / count;
    },
  };
};

export const detectChainKeyEqualityCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | null) | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const where = m.kind === 'match' ? m.where : undefined;
  const shape = where === undefined ? null : chainShapeOf(withoutWhere(m), 2);

  if (
    shape === null ||
    where?.kind !== 'compare' ||
    (where.op !== '=' && where.op !== '<>') ||
    shape.levels.length !== 2
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[1].node.variable;
  const left = freePredicateVars(where.left);
  const right = freePredicateVars(where.right);
  const leftIsStart = readsOnly(left, startVar) && readsOnly(right, farVar);

  if (
    startVar === farVar ||
    (!leftIsStart && !(readsOnly(left, farVar) && readsOnly(right, startVar)))
  ) {
    return null;
  }

  // Item 3092: besides `count(*)`, ONE `sum` / `avg` / `count` of an expression over the FAR node alone.
  const farAgg = isLoneStarCount(ret.projection)
    ? undefined
    : farAggregateOf(ret.projection, farVar);

  if (farAgg === null) {
    return null;
  }

  const startFn = compileExpr(leftIsStart ? where.left : where.right);
  const farFn = compileExpr(leftIsStart ? where.right : where.left);
  const [{ name: outName }] = cret.projection.items;
  const [first, second] = levels;
  /*
   * Item 3052: `<>` too. Over these plain keys `x <> y` is TRUE exactly when both are non-null and `x !== y` (a
   * cross-type pair is `<>`; `0 <> -0` is FALSE, as `!==` has it), so its count is the walks whose keys are BOTH
   * non-null minus the equal ones. 3191 ms -> see CLOSED.md at 200,000 nodes, on the per-pair rung.
   */
  const negated = where.op === '<>';

  return (graph: Graph, params: Params) => {
    const out1 = csrFor(graph, !first.forward, [first.type]);
    const in1 = csrFor(graph, first.forward, [first.type]);
    const out2 = csrFor(graph, !second.forward, [second.type]);
    const { order } = out1;
    // Item 3024: labels resolved once per vertex (item 3023's masks), not a `Set.has` per neighbour.
    const sMask = labelMask(order, startLabel);
    const bMask = labelMask(order, first.label);
    const zMask = labelMask(order, second.label);
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    // Dense per-vertex caches, `NOT_YET` until first read.
    const UNSUPPORTED = Symbol('unsupported');
    // Item 3115: each vertex's key INTERNED once into a shared id (`-1` null, `-3` unsupported, `-2` not yet read), so
    // the per-edge work is a typed-array read, not a `Map.get`. Far keys are interned too, not just looked up: a far
    // key no start has yet may arrive with a later middle's starts.
    const startIds = new Int32Array(order.length).fill(NOT_YET_ID);
    const farIds = new Int32Array(order.length).fill(NOT_YET_ID);
    const idOf = (cache: Int32Array, v: number, name: string, fn: CompiledExpr): number => {
      const known = cache[v];

      if (known !== NOT_YET_ID) {
        return known;
      }

      binding.set(name, order[v]);

      const key = plainKey(fn(env), UNSUPPORTED);
      let id = NULL_ID;

      if (key === UNSUPPORTED) {
        id = UNSUPPORTED_ID;
      } else if (key !== null) {
        id = keyIds.get(key) ?? -1;

        if (id < 0) {
          id = keyIds.size;
          keyIds.set(key, id);
          counts.push(0);
        }
      }

      cache[v] = id;

      return id;
    };
    // Item 3036: ONE interned id per distinct key, a dense count array and its touched list, and one reused `ends`
    // scratch — a fresh `ends` array and a `Map.clear()` per middle were most of this rung's +237 MiB peak at 200,000
    // nodes. A `Map` key is SameValueZero, so `0` and `-0` share an id, as GQL `=` and the old tally both had them.
    const keyIds = new Map<unknown, number>();
    const counts: number[] = [];
    const touched: number[] = [];
    const ends: number[] = [];
    let total = 0;
    let both = 0;
    const farFold =
      farAgg === undefined
        ? undefined
        : weightedFarFold(
            farAgg,
            (z) => {
              binding.set(farVar!, order[z]);

              return farAgg.fn(env);
            },
            order.length,
          );

    for (let b = 0; b < order.length; b += 1) {
      if (bMask?.[b] === 0) {
        continue;
      }

      ends.length = 0;

      for (let k = out2.off[b], end = out2.off[b + 1]; k < end; k += 1) {
        const z = out2.nbr[k];

        if (zMask === undefined || zMask[z] === 1) {
          ends.push(z);
        }
      }

      if (ends.length === 0) {
        continue;
      }

      for (const id of touched) {
        counts[id] = 0;
      }

      touched.length = 0;

      let keyedStarts = 0;

      for (let k = in1.off[b], end = in1.off[b + 1]; k < end; k += 1) {
        const s = in1.nbr[k];

        if (sMask?.[s] === 0) {
          continue;
        }

        const id = idOf(startIds, s, startVar!, startFn);

        if (id === UNSUPPORTED_ID) {
          return null;
        }

        if (id >= 0) {
          if (counts[id] === 0) {
            touched.push(id);
          }

          counts[id] += 1;
          keyedStarts += 1;
        }
      }

      if (touched.length === 0) {
        // No start with a usable key — but the ends are still BOUND by walks when some start exists, so their keys
        // must still be evaluated (a raise there is the general path's).
        let anyStart = false;

        for (let k = in1.off[b], end = in1.off[b + 1]; k < end && !anyStart; k += 1) {
          anyStart = sMask === undefined || sMask[in1.nbr[k]] === 1;
        }

        if (!anyStart) {
          continue;
        }
      }

      for (const z of ends) {
        const id = idOf(farIds, z, farVar!, farFn);

        if (id === UNSUPPORTED_ID) {
          return null;
        }

        if (id >= 0) {
          const eq = counts[id];

          if (farFold === undefined) {
            total += eq;
            both += keyedStarts;
          } else if (!farFold.add(z, negated ? keyedStarts - eq : eq)) {
            return null;
          }
        }
      }
    }

    if (farFold !== undefined) {
      const value = farFold.finish();

      return value === undefined ? null : [{ [outName]: value }];
    }

    return [{ [outName]: negated ? both - total : total }];
  };
};
