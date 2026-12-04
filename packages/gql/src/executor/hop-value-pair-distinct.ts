/**
 * Item 3103: `MATCH (a[:L])-[:T]->(z[:M]) RETURN count(DISTINCT f(a.p, z.q))` over ONE hop, from the distinct VALUE
 * pairs `(a.p, z.q)`.
 *
 * WHY ONE HOP NEEDS ITS OWN RUNG. Item 2998 folds such an argument per distinct (start, far) NODE pair, and declines a
 * single segment (`chainShapeOf(…, 2)`). Over one hop the node pairs ARE the edges, so a node-pair fold would still
 * evaluate `f` once per edge: 1.6M times at 200,000 nodes / fanout 8, where the general path took 583 ms. The VALUE
 * pairs are few (97 keys a side, so at most ~98² here): `f` reads nothing of either end but those two properties, so
 * its value on a row is its value on that row's value pair.
 *
 * WHY ONLY `count(DISTINCT …)`. Its fold is a `valueKey` set (`distinctCountFold`), which ignores both multiplicity and
 * order, so the set over value pairs equals the set over rows. `sum` / `avg` / `count` without DISTINCT need the
 * multiplicities, `sum DISTINCT` / `avg DISTINCT` are order-sensitive in the last ulp (item 1311), and `min` / `max`
 * keep the FIRST of two values that compare equal, which is an order question too.
 *
 * WHAT `f` MAY READ (`readsOnlyEndProps`), A WHITELIST: literals, parameters, and `prop` reads of the start's ONE
 * property and the far node's ONE property, through pure operators, CASE and non-aggregate functions. A bare element
 * variable, a subquery, `PROPERTY_EXISTS`, a label or graph predicate, a `LET`, or any other variable declines. The
 * function table has no nondeterministic function, so every function admitted is a function of its arguments.
 *
 * RAISING. Every value pair is some row's pair, and every row's pair is evaluated, so `f` raises on some pair exactly
 * when it raises on some row. But WHICH error is an order question, so any raise declines to the general path, which
 * then raises its own.
 */
import type { Graph, Vertex } from '@lenke/core';

import { AGGREGATES } from '../ast.js';
import type { Clause, Expr } from '../ast.js';
import { chainShapeOf } from './chain-shape.js';
import { twoClauseReturn } from './clause-shape.js';
import type { CClause, CompiledExpr, Params } from './core.js';
import { compileExpr } from './core.js';
import { csrFor } from './csr-cache.js';
import type { RowsFn } from './hop-projection.js';
import { valueKey } from './rows.js';
import { isNullish } from './values.js';

/** The sub-expressions an admitted node evaluates, or `null` for a node that is refused outright. */
const childrenOf = (e: Expr): readonly (Expr | undefined)[] | null => {
  switch (e.kind) {
    case 'lit':
    case 'param':
    case 'prop':
      return [];
    case 'list':
    case 'concat':
    case 'and':
    case 'or':
    case 'xor':
      return e.items;
    case 'record':
      return e.fields.map((f) => f.value);
    case 'index':
      return [e.base, e.index];
    case 'field':
      return [e.base];
    case 'compare':
      return [e.left, e.right];
    case 'arith':
      return [e.head, ...e.tail.map(([, operand]) => operand)];
    case 'neg':
    case 'not':
    case 'isNull':
    case 'isTruth':
    case 'isTyped':
      return [e.expr];
    case 'in':
      return [e.expr, e.list];
    case 'case':
      return [e.subject, ...e.whens.flatMap((w) => [w.when, w.then]), e.elseExpr];
    case 'func':
      return AGGREGATES.has(e.name.toLowerCase()) ? null : e.args;
    default:
      return null;
  }
};

/** The one property `f` reads of each end, or `null` when it reads anything else (see the module header). */
export const readsOnlyEndProps = (
  e: Expr,
  startVar: string,
  farVar: string,
): { readonly startKey: string; readonly farKey: string } | null => {
  const keys = new Map<string, string>();
  const stack: Expr[] = [e];

  for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
    if (x.kind === 'prop') {
      if (x.variable !== startVar && x.variable !== farVar) {
        return null;
      }

      const seen = keys.get(x.variable) ?? x.key;

      if (seen !== x.key) {
        return null;
      }

      keys.set(x.variable, x.key);
    }

    const kids = childrenOf(x);

    if (kids === null) {
      return null;
    }

    for (const k of kids) {
      if (k !== undefined) {
        stack.push(k);
      }
    }
  }

  const startKey = keys.get(startVar);
  const farKey = keys.get(farVar);

  return startKey === undefined || farKey === undefined ? null : { startKey, farKey };
};

/** Per-vertex interned ids of one property (`-1` off the label), and one representative vertex per id. */
const internEnd = (
  order: readonly Vertex[],
  label: string | undefined,
  read: (v: Vertex) => unknown,
): { readonly ids: Int32Array; readonly reps: Vertex[] } => {
  const ids = new Int32Array(order.length).fill(-1);
  const index = new Map<string, number>();
  const reps: Vertex[] = [];

  for (let i = 0; i < order.length; i += 1) {
    const v = order[i];

    if (label !== undefined && !v.labels.has(label)) {
      continue;
    }

    const key = valueKey(read(v));
    let id = index.get(key);

    if (id === undefined) {
      id = reps.length;
      index.set(key, id);
      reps.push(v);
    }

    ids[i] = id;
  }

  return { ids, reps };
};

export const detectHopValuePairDistinctCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const two = twoClauseReturn(clauses, compiled);
  const shape = two === null ? null : chainShapeOf(two.first, 1);

  if (two === null || shape?.levels.length !== 1) {
    return null;
  }

  const { projection } = two.ret;
  const [item] = projection.items;
  const agg = item?.expr;

  if (
    projection.items.length !== 1 ||
    projection.star ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.groupBy !== undefined ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.distinct ||
    agg?.kind !== 'func' ||
    agg.name.toLowerCase() !== 'count' ||
    !agg.distinct ||
    agg.star ||
    agg.args.length !== 1
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const [level] = levels;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[0].node.variable;

  if (startVar === undefined || farVar === undefined || startVar === farVar) {
    return null;
  }

  const reads = readsOnlyEndProps(agg.args[0], startVar, farVar);

  if (reads === null) {
    return null;
  }

  const inner = compileExpr(agg.args[0]);
  const readStart = compileExpr({ kind: 'prop', variable: startVar, key: reads.startKey });
  const readFar = compileExpr({ kind: 'prop', variable: farVar, key: reads.farKey });
  const outName = two.cret.projection.items[0].name;

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const readOne =
      (variable: string, fn: CompiledExpr) =>
      (v: Vertex): unknown => {
        binding.set(variable, v);

        return fn(env);
      };
    const { order, off, nbr } = csrFor(graph, !level.forward, [level.type]);
    const s = internEnd(order, startLabel, readOne(startVar, readStart));
    const f = internEnd(order, level.label, readOne(farVar, readFar));
    const width = f.reps.length;
    const seen = new Set<number>();

    for (let v = 0; v < order.length; v += 1) {
      const si = s.ids[v];

      if (si < 0) {
        continue;
      }

      const end = off[v + 1];

      for (let k = off[v]; k < end; k += 1) {
        const fi = f.ids[nbr[k]];

        if (fi >= 0) {
          seen.add(si * width + fi);
        }
      }
    }

    const results = new Set<string>();

    try {
      for (const pair of seen) {
        binding.set(startVar, s.reps[Math.floor(pair / width)]);
        binding.set(farVar, f.reps[pair % width]);

        const value = inner(env);

        if (!isNullish(value)) {
          results.add(valueKey(value));
        }
      }
    } catch {
      return null;
    }

    return [{ [outName]: results.size }];
  };
};
