/**
 * Item 3013's two-hop `<start key> = <far key>` count, per middle vertex — moved here from `chain-fold-levels.ts` at
 * item 3036 (that file is at its line cap). See `detectChainKeyEqualityCount` below.
 */
import type { Graph } from '@lenke/core';

import type { Clause } from '../ast.js';
import { isLoneStarCount, withoutWhere } from './chain-fold-levels.js';
import { chainShapeOf } from './chain-shape.js';
import { twoClauseReturn } from './clause-shape.js';
import type { CClause, CompiledExpr, Params, Row } from './core.js';
import { compileExpr } from './core.js';
import { csrFor } from './csr-cache.js';
import { freePredicateVars } from './expr-analysis.js';
import { labelMask } from './two-hop-key-pairs.js';

type FoldEnv = { binding: Map<string, unknown>; params: Params; graph: Graph };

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
    shape.levels.length !== 2 ||
    !isLoneStarCount(ret.projection)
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
    const NOT_YET = Symbol('not yet');
    const UNSUPPORTED = Symbol('unsupported');
    const startKey: unknown[] = Array.from({ length: order.length }, () => NOT_YET);
    const farKey: unknown[] = Array.from({ length: order.length }, () => NOT_YET);
    const keyOf = (cache: unknown[], v: number, name: string, fn: CompiledExpr): unknown => {
      const known = cache[v];

      if (known !== NOT_YET) {
        return known;
      }

      binding.set(name, order[v]);

      const key = plainKey(fn(env), UNSUPPORTED);

      cache[v] = key;

      return key;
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

        const key = keyOf(startKey, s, startVar!, startFn);

        if (key === UNSUPPORTED) {
          return null;
        }

        if (key !== null) {
          let id = keyIds.get(key);

          if (id === undefined) {
            id = keyIds.size;
            keyIds.set(key, id);
            counts.push(0);
          }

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
        const key = keyOf(farKey, z, farVar!, farFn);

        if (key === UNSUPPORTED) {
          return null;
        }

        if (key !== null) {
          const id = keyIds.get(key);

          total += id === undefined ? 0 : counts[id];
          both += keyedStarts;
        }
      }
    }

    return [{ [outName]: negated ? both - total : total }];
  };
};
