/**
 * Item 3494: `sum` / `count` / `avg` of ONE chain node's property over a chain CLOSED on its start —
 * `MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN sum(b.n)` (census D9's comma spelling after item 3273's splice), or
 * the explicit `… <-[:F]-(z) WHERE a = z`. Both took the general matcher: 2.3-2.5 s at 200,000 nodes / fanout 8,
 * against 45 ms for the same chain's `count(*)` (items 2730 / 2735 / 3033 / 3137).
 *
 * THE SAME WALKS AS `closedWalkCounts` (item 3033), met from the last hop's side, with ONE weight multiplied in at the
 * aggregated variable's position: Σ over closed walks of `w(x)` is, per start, the walks through each vertex at that
 * position times its weight. The start and the far position (which IS the start) take the start's weight times its
 * closed-walk count.
 *
 * WEIGHTS ARE `var-length-count.ts`' (items 3462 / 3469): a number weighs itself, null / absent 0 (`sum` skips it),
 * anything else NaN; `count(x)` weighs 1 per non-null value; `avg` is the `sum` total over the `count` total, null when
 * that is 0. A weight is multiplied in only where its walk total is NON-ZERO, so a non-number on no closed walk cannot
 * poison the total; a NaN total means a closed row really holds one, and the rung DECLINES so the general path raises
 * (or answers a stored NaN) itself. Empty: `sum` / `count` 0, `avg` null, as the general path answers over no rows.
 *
 * A float total re-associates against the general path's row order: item 2401's precision contract, not bit-identity.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import { chainShapeOf } from '../chain-shape.js';
import type { Level } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { endpointWithStart } from '../match/endpoint-compare.js';
import { columnName } from '../rows.js';
import { withoutWhere } from './chain-fold-levels.js';
import { labelMask } from './two-hop-key-pairs.js';

type Table = ReturnType<typeof csrFor>;

const CLOSED_FOLDS: ReadonlySet<string> = new Set(['sum', 'count', 'avg']);

/** Σ over walks of `tables[h..]` from `v` of `mark[end]`, times `weight[w]` where position `pos` lands on `w`. */
const forwardWeighted = (
  tables: readonly Table[],
  masks: readonly (Uint8Array | undefined)[],
  v: number,
  h: number,
  mark: Float64Array,
  at: Readonly<{ pos: number; weight: Float64Array }>,
): number => {
  if (h === tables.length) {
    return mark[v];
  }

  const { off, nbr } = tables[h];
  const mask = masks[h];
  let total = 0;

  for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
    const w = nbr[k];

    if (mask?.[w] !== 0) {
      const r = forwardWeighted(tables, masks, w, h + 1, mark, at);

      if (r !== 0) {
        total += h + 1 === at.pos ? at.weight[w] * r : r;
      }
    }
  }

  return total;
};

/** Σ over every closed walk of the weight at position `pos` (0 = the start, which is also the far position). */
const closedWeighted = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  pos: number,
  weightOf: (v: Vertex) => number,
): number => {
  const forward = levels.slice(0, -1).map((level) => csrFor(graph, !level.forward, [level.type]));
  const last = levels[levels.length - 1];
  const back = csrFor(graph, last.forward, [last.type]);
  const { order, off, nbr } = back;
  const n = order.length;
  const masks = levels.slice(0, -1).map((level) => labelMask(order, level.label));
  const sMask = labelMask(order, startLabel);
  const farMask = labelMask(order, last.label);
  const weight = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    weight[v] = weightOf(order[v]);
  }

  // The start's weight multiplies its closed count; the walk itself then carries no weight (position -1 never lands).
  const at = { pos: pos === 0 ? -1 : pos, weight };
  const mark = new Float64Array(n);
  let total = 0;

  for (let s = 0; s < n; s += 1) {
    if (sMask?.[s] === 0 || farMask?.[s] === 0) {
      continue;
    }

    for (let k = off[s], end = off[s + 1]; k < end; k += 1) {
      mark[nbr[k]] += 1;
    }

    const r = forwardWeighted(forward, masks, s, 0, mark, at);

    if (r !== 0) {
      total += pos === 0 ? weight[s] * r : r;
    }

    for (let k = off[s], end = off[s + 1]; k < end; k += 1) {
      mark[nbr[k]] = 0;
    }
  }

  return total;
};

/** Item 3462's `sum` weight: a number weighs itself, null / absent 0, anything else NaN (the decline). */
const valueWeight =
  (key: string) =>
  (v: Vertex): number => {
    const x = v.properties[key];

    if (x === undefined || x === null) {
      return 0;
    }

    return typeof x === 'number' ? x : Number.NaN;
  };

/** Item 3469's `count(x)` weight: 1 for a non-null value. */
const presentWeight =
  (key: string) =>
  (v: Vertex): number => {
    const x = v.properties[key];

    return x === undefined || x === null ? 0 : 1;
  };

/** The single aggregate item `sum|count|avg(<var>.k)`: its fold, variable, key and output column, or `null`. */
const closedFoldItem = (
  ret: Extract<Clause, { kind: 'return' }>,
): { name: string; variable: string; key: string; column: string } | null => {
  const proj = ret.projection;
  const [item] = proj.items;
  const e: Expr | undefined = item?.expr;

  if (
    proj.star ||
    proj.distinct ||
    proj.groupBy !== undefined ||
    proj.having !== undefined ||
    proj.skip !== undefined ||
    proj.limit !== undefined ||
    (proj.orderBy?.length ?? 0) > 0 ||
    proj.items.length !== 1 ||
    e?.kind !== 'func' ||
    !CLOSED_FOLDS.has(e.name) ||
    e.distinct ||
    e.args.length !== 1
  ) {
    return null;
  }

  const [arg] = e.args;

  return arg.kind === 'prop'
    ? { name: e.name, variable: arg.variable, key: arg.key, column: item.alias ?? columnName(e) }
    : null;
};

/**
 * The rung, over `[match, return]` whose chain (two or more hops) is closed on its start — either the opened form
 * `openClosedChainClauses` hands over, or the written `WHERE start = far` with no other conjunct. `null` when the shape
 * is anything else; the closure returns `undefined` (the general path runs) when a closed row holds a non-number.
 */
export const detectClosedChainSum = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  const two = twoClauseReturn(clauses, compiled);

  if (two === null) {
    return null;
  }

  const { first: m, ret } = two;
  const bare = chainShapeOf(withoutWhere(m), 2);

  if (bare === null || bare.pattern.pathVar !== undefined) {
    return null;
  }

  const startVar = bare.pattern.start.variable;
  const { segments } = bare.pattern;
  const farVar = segments.at(-1)?.node.variable;
  const middleVars = segments.slice(0, -1).map((seg) => seg.node.variable);
  const split = endpointWithStart(m, startVar, farVar, middleVars);
  const fold = closedFoldItem(ret);

  if (
    split?.endpoint !== 'eq' ||
    split.startGate !== undefined ||
    (split.middleGates?.some((gate) => gate !== undefined) ?? false) ||
    fold === null
  ) {
    return null;
  }

  const middleAt = middleVars.indexOf(fold.variable);
  const pos = fold.variable === startVar || fold.variable === farVar ? 0 : middleAt + 1;

  if (pos === 0 && fold.variable !== startVar && fold.variable !== farVar) {
    return null;
  }

  const { levels, startLabel } = bare;
  const total = (graph: Graph, weightOf: (v: Vertex) => number): number =>
    closedWeighted(graph, levels, startLabel, pos, weightOf);

  return (graph) => {
    const present = (): number => total(graph, presentWeight(fold.key));

    if (fold.name === 'count') {
      return [{ [fold.column]: present() }];
    }

    const sum = total(graph, valueWeight(fold.key));

    if (Number.isNaN(sum)) {
      return undefined;
    }

    if (fold.name === 'sum') {
      return [{ [fold.column]: sum }];
    }

    const count = present();

    return [{ [fold.column]: count === 0 ? null : sum / count }];
  };
};
