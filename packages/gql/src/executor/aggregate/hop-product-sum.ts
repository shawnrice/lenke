/**
 * Item 3299: `MATCH (a[:L])-[:T]->(b[:M]) RETURN sum(a.p * b.q)` (either operand order, either hop direction) by
 * distributing the product: Σ over edges of a.p·b.q = Σ over starts of a.p · S(a), S(a) = Σ over a's passing edges of b.q.
 *
 * SEMANTICS, NOT RE-DERIVED BUT DECLINED. A null or absent operand makes the product null, which `sum` skips — so a start
 * whose `p` is null contributes nothing, and a far value that is null drops out of S(a). Anything else that is not a
 * number (the general path RAISES "arithmetic requires a number") or a total that is not exact makes the whole run
 * DECLINE, so the general path answers; the route therefore admits only SAFE INTEGERS with every product and partial
 * sum safe, where distributing cannot change a bit. `sum` over no rows is 0 (probed), as the empty total is.
 * `MATCH (a:Q)-[:E]->(b) RETURN sum(a.n * b.n)` read 126 ms (200,000 vertices / fanout 8), a binding and an `arith`
 * evaluation per edge.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr, LabelExpr } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes, relTypeNames } from '../adjacency.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { csrIfWarm, type CsrTables } from '../csr-cache.js';
import { plainNode, plainRel } from '../hop-sides.js';

const DECLINE = Symbol('decline');

/** `p`'s contribution as a factor: `null` for a null / absent value (the product is null), DECLINE for a non-safe-int. */
const factor = (v: Vertex, key: string): number | null | typeof DECLINE => {
  if (!Object.hasOwn(v.properties, key)) {
    return null;
  }

  const x: unknown = v.properties[key];

  if (x === null || x === undefined) {
    return null;
  }

  return typeof x === 'number' && Number.isSafeInteger(x) ? x : DECLINE;
};

const productKeys = (
  e: Expr,
  startVar: string,
  farVar: string,
): { startKey: string; farKey: string } | null => {
  if (e.kind !== 'arith' || e.tail.length !== 1 || e.tail[0][0] !== '*') {
    return null;
  }

  const l = e.head;
  const [[, r]] = e.tail;

  if (l.kind !== 'prop' || r.kind !== 'prop') {
    return null;
  }

  if (l.variable === startVar && r.variable === farVar) {
    return { startKey: l.key, farKey: r.key };
  }

  return l.variable === farVar && r.variable === startVar
    ? { startKey: r.key, farKey: l.key }
    : null;
};

/** A required one-pattern MATCH with no clause WHERE. */
const bareMatch = (m: Extract<Clause, { kind: 'match' }>): boolean =>
  !m.optional && m.where === undefined && m.patterns.length === 1;

/** A RETURN of one item with no DISTINCT, star, sort or page. */
const loneItemReturn = (ret: Clause | undefined): ret is Extract<Clause, { kind: 'return' }> =>
  ret?.kind === 'return' &&
  ret.projection.items.length === 1 &&
  !ret.projection.distinct &&
  !ret.projection.star &&
  (ret.projection.orderBy?.length ?? 0) === 0 &&
  ret.projection.skip === undefined &&
  ret.projection.limit === undefined;

export const detectHopProductSum = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  const shape = twoClauseReturn(clauses, compiled);
  const m = shape?.first;
  const [, ret] = clauses;

  if (shape === null || m?.kind !== 'match' || !bareMatch(m) || !loneItemReturn(ret)) {
    return null;
  }

  const [pattern] = m.patterns;
  const [item] = ret.projection.items;
  const agg = item.expr;

  if (
    pattern.pathVar !== undefined ||
    pattern.segments.length !== 1 ||
    agg.kind !== 'func' ||
    agg.name !== 'sum' ||
    agg.distinct ||
    agg.args.length !== 1
  ) {
    return null;
  }

  const { start } = pattern;
  const [{ rel, node: far }] = pattern.segments;
  const types = relTypeNames(rel.label);

  if (
    !plainNode(start) ||
    !plainNode(far) ||
    !plainRel(rel) ||
    rel.variable !== undefined ||
    (rel.direction !== 'out' && rel.direction !== 'in') ||
    types?.length !== 1 ||
    start.variable === undefined ||
    far.variable === undefined ||
    start.variable === far.variable ||
    (start.label !== undefined && start.label.kind !== 'label')
  ) {
    return null;
  }

  const keys = productKeys(agg.args[0], start.variable, far.variable);

  if (keys === null) {
    return null;
  }

  const { startKey, farKey } = keys;
  const out = rel.direction === 'out';
  const name = start.label?.name;
  const farLabel = far.label;
  const outName = shape.cret.projection.items[0].name;

  return (graph: Graph): Row[] | undefined => {
    const q = { out, types, startKey, farKey, name, farLabel };
    const csr = csrIfWarm(graph, !out, types);
    const total = csr === null ? walkTotal(graph, q) : csrTotal(csr, q);

    return total === undefined ? undefined : [{ [outName]: total }];
  };
};

type Q = {
  readonly out: boolean;
  readonly types: string[];
  readonly startKey: string;
  readonly farKey: string;
  readonly name: string | undefined;
  readonly farLabel: LabelExpr | undefined;
};

/** `total + p · s` when exact, else `undefined` (a decline). */
const accumulate = (total: number, p: number | null, s: number): number | undefined => {
  if (p === null || s === 0) {
    return total;
  }

  const add = p * s;

  return Number.isSafeInteger(s) && Number.isSafeInteger(add) && Number.isSafeInteger(total + add)
    ? total + add
    : undefined;
};

/**
 * The warm route: each far vertex's `q` read ONCE into a column over the CSR order (a vertex the far label refuses, or a
 * null, is 0), then each start sums its CSR row against it. A non-integer anywhere in the column declines, even on a
 * vertex no start reaches: a decline is always safe.
 */
const csrTotal = (csr: CsrTables, q: Q): number | undefined => {
  const { order, off, nbr } = csr;
  const col = new Float64Array(order.length);

  for (let v = 0; v < order.length; v += 1) {
    if (q.farLabel === undefined || matchesLabel(order[v], q.farLabel)) {
      const f = factor(order[v], q.farKey);

      if (f === DECLINE) {
        return undefined;
      }

      col[v] = f ?? 0;
    }
  }

  let total: number | undefined = 0;

  for (let v = 0; v < order.length && total !== undefined; v += 1) {
    const a = order[v];

    if (q.name !== undefined && !a.labelSet.has(q.name)) {
      continue;
    }

    const p = factor(a, q.startKey);

    if (p === DECLINE) {
      return undefined;
    }

    let s = 0;

    for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
      s += col[nbr[k]];
    }

    total = accumulate(total, p, s);
  }

  return total;
};

/** The cold route (item 3127's second-ask policy: the first ask builds no CSR): each start's typed edges, walked. */
const walkTotal = (graph: Graph, q: Q): number | undefined => {
  const starts: Iterable<Vertex> =
    q.name === undefined ? graph.verticesById.values() : (graph.verticesByLabel.get(q.name) ?? []);
  let total: number | undefined = 0;

  for (const a of starts) {
    const p = factor(a, q.startKey);

    if (p === DECLINE) {
      return undefined;
    }

    let s = 0;

    for (const e of edgesOfTypes(q.out ? a.adjFrom : a.adjTo, q.types)) {
      const b = q.out ? e.to : e.from;

      if (q.farLabel === undefined || matchesLabel(b, q.farLabel)) {
        const f = factor(b, q.farKey);

        if (f === DECLINE) {
          return undefined;
        }

        s += f ?? 0;
      }
    }

    total = accumulate(total, p, s);

    if (total === undefined) {
      return undefined;
    }
  }

  return total;
};
