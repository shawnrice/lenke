/**
 * Items 3103 / 3104: `MATCH (a[:L])-[:T]->…->(z[:M]) RETURN count(DISTINCT f(a.p, z.q))` from the distinct VALUE pairs
 * `(a.p, z.q)`: one hop by a CSR scan (item 3103), two and up by propagating start-key bitsets (item 3104,
 * `reachedPairs`).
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

import { AGGREGATES } from '../../ast.js';
import type { Clause, Expr } from '../../ast.js';
import { labelMask } from '../aggregate/two-hop-key-pairs.js';
import { chainShapeOf } from '../chain-shape.js';
import type { Level } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, CompiledExpr, Params } from '../core.js';
import { compileExpr } from '../core.js';
import { csrFor } from '../csr-cache.js';
import type { RowsFn } from '../match/hop-projection.js';
import { valueKey } from '../rows.js';
import { isNullish } from '../values.js';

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

/** One hop: each start's CSR range, marking `(start id, far id)` as `si * width + fi`. */
const oneHopPairs = (
  graph: Graph,
  level: Level,
  sIds: Int32Array,
  fIds: Int32Array,
  width: number,
): Set<number> => {
  const { off, nbr } = csrFor(graph, !level.forward, [level.type]);
  const seen = new Set<number>();

  for (let v = 0; v < sIds.length; v += 1) {
    const si = sIds[v];

    if (si < 0) {
      continue;
    }

    const end = off[v + 1];

    for (let k = off[v]; k < end; k += 1) {
      const fi = fIds[nbr[k]];

      if (fi >= 0) {
        seen.add(si * width + fi);
      }
    }
  }

  return seen;
};

/**
 * Item 3104: the widest start-key bitset carried per vertex, in 32-bit words (512 distinct start values). Past it the
 * run declines to item 2998's node-pair fold rather than allocate |V| x words per level.
 */
const MAX_START_WORDS = 16;

/**
 * Item 3104: two hops and up. Each vertex carries the SET of start-key ids with a walk to it, as a bitset, propagated
 * level by level over each level's CSR (`walksFromStart`'s tables and direction) and cleared at a landing whose label
 * the vertex lacks. A walk exists iff the bit arrives, and a fixed chain counts walks (edge reuse allowed), so the
 * pairs read off the far end are exactly the rows' value pairs.
 */
const reachedPairs = (
  graph: Graph,
  levels: readonly Level[],
  start: { readonly ids: Int32Array; readonly reps: readonly Vertex[] },
  fIds: Int32Array,
  width: number,
): Set<number> => {
  // At most `MAX_START_WORDS`: the start end was interned with that limit.
  const words = (start.reps.length + 31) >>> 5;

  const n = start.ids.length;
  let cur = new Uint32Array(n * words);

  for (let v = 0; v < n; v += 1) {
    const si = start.ids[v];

    if (si >= 0) {
      cur[v * words + (si >>> 5)] |= 1 << (si & 31);
    }
  }

  for (const [i, level] of levels.entries()) {
    const { off, nbr, order } = csrFor(graph, !level.forward, [level.type]);
    // The far landing's label is `fIds`'s -1; a MIDDLE landing's is cleared here.
    const keep = i === levels.length - 1 ? undefined : labelMask(order, level.label);
    const next = new Uint32Array(n * words);

    for (let v = 0; v < n; v += 1) {
      const base = v * words;
      let any = 0;

      for (let w = 0; w < words; w += 1) {
        any |= cur[base + w];
      }

      if (any === 0) {
        continue;
      }

      const end = off[v + 1];

      for (let k = off[v]; k < end; k += 1) {
        const t = nbr[k];

        if (keep?.[t] === 0) {
          continue;
        }

        const to = t * words;

        for (let w = 0; w < words; w += 1) {
          next[to + w] |= cur[base + w];
        }
      }
    }

    cur = next;
  }

  const seen = new Set<number>();

  for (let v = 0; v < n; v += 1) {
    const fi = fIds[v];

    if (fi < 0) {
      continue;
    }

    for (let w = 0; w < words; w += 1) {
      let word = cur[v * words + w];

      while (word !== 0) {
        const bit = 31 - Math.clz32(word & -word);

        seen.add(((w << 5) + bit) * width + fi);
        word &= word - 1;
      }
    }
  }

  return seen;
};

/** Per-vertex interned ids of one property (`-1` off the label), and one representative vertex per id. */
const internEnd = (
  order: readonly Vertex[],
  label: string | undefined,
  read: (v: Vertex) => unknown,
  // Item 3104: stop (`null`) past this many distinct values, so a key too wide for the bitsets costs a prefix scan.
  limit = Number.POSITIVE_INFINITY,
): { readonly ids: Int32Array; readonly reps: Vertex[] } | null => {
  const ids = new Int32Array(order.length).fill(-1);
  const index = new Map<string, number>();
  const reps: Vertex[] = [];

  for (let i = 0; i < order.length; i += 1) {
    const v = order[i];

    if (label !== undefined && !v.labelSet.has(label)) {
      continue;
    }

    const key = valueKey(read(v));
    let id = index.get(key);

    if (id === undefined) {
      id = reps.length;

      if (id >= limit) {
        return null;
      }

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

  if (two === null || shape === null) {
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
  const last = levels[levels.length - 1];
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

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
    const { order } = csrFor(graph, !levels[0].forward, [levels[0].type]);
    const s = internEnd(
      order,
      startLabel,
      readOne(startVar, readStart),
      levels.length === 1 ? undefined : MAX_START_WORDS * 32,
    );
    const f = s === null ? null : internEnd(order, last.label, readOne(farVar, readFar));

    if (s === null || f === null) {
      return null;
    }

    const width = f.reps.length;
    const seen =
      levels.length === 1
        ? oneHopPairs(graph, levels[0], s.ids, f.ids, width)
        : reachedPairs(graph, levels, s, f.ids, width);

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
