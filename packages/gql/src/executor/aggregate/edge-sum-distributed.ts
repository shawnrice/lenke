/**
 * Item 3128: `MATCH (a[:L])-[r:T]-(b[:M])-[s:U]-(z[:N]) RETURN sum(r.p ± s.q)` (or `sum(r.p)` / `sum(s.q)`) over a
 * TWO-hop chain with named relationships, distributed over the MIDDLE vertex. Each walk pairs one edge `r` into `b` with
 * one edge `s` out of `b`, so
 *
 *     Σ (r.p ± s.q) = Σ_b [ R(b) · out(b) ± in(b) · S(b) ]
 *
 * with `R` / `in` the sum and count of `r.p` over `b`'s admitted first-hop edges and `S` / `out` those of `s.q` over its
 * second-hop edges: one pass over the edges instead of a row per walk. `MATCH (a:Q)-[r:F]->(b)-[s:F]->(z) RETURN
 * sum(r.w + s.w)` read 353 ms at 200,000 nodes / fanout 8. A self-loop at `b` may serve as both `r` and `s`, which is
 * the engine's walk semantics (item 3104 measured edge reuse) and which the formula counts too.
 *
 * NULL: a NULL or absent value drops its edge from that side's sum AND count, which drops exactly the walks whose
 * value is NULL (`r.w + s.w` is NULL when either side is), as `sum` does. EXACT ONLY: every other admitted value must
 * be a safe integer (a float would sum in another order) and `Σ |terms| ≤ 2^53`; anything else declines (`null`), and
 * so does an EMPTY result, whose answer is the general path's to give. The node-end twin is item 3089's
 * `end-sum-distributed.ts`.
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Clause, Expr, NodePattern, RelPattern } from '../../ast.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause } from '../core.js';
import { plainNode, plainRel } from '../hop-sides.js';
import type { RowsFn } from '../match/hop-projection.js';
import { propOf } from '../values.js';

type Hop = { readonly type: string; readonly out: boolean; readonly variable: string };
type Term = { readonly key: string; readonly sign: 1 | -1 } | undefined;

const hopOf = (rel: RelPattern): Hop | null => {
  if (
    !plainRel(rel) ||
    rel.variable === undefined ||
    (rel.direction !== 'out' && rel.direction !== 'in') ||
    rel.label?.kind !== 'label'
  ) {
    return null;
  }

  return { type: rel.label.name, out: rel.direction === 'out', variable: rel.variable };
};

const labelOf = (n: NodePattern): string | undefined | null => {
  if (!plainNode(n)) {
    return null;
  }

  if (n.label === undefined) {
    return undefined;
  }

  return n.label.kind === 'label' ? n.label.name : null;
};

/** The summed argument as a signed property read of each relationship (either may be absent), or `null`. */
const termsOf = (arg: Expr, first: string, second: string): readonly [Term, Term] | null => {
  const read = (e: Expr): { variable: string; key: string } | null =>
    e.kind === 'prop' && (e.variable === first || e.variable === second)
      ? { variable: e.variable, key: e.key }
      : null;
  const one = read(arg);

  if (one !== null) {
    return one.variable === first
      ? [{ key: one.key, sign: 1 }, undefined]
      : [undefined, { key: one.key, sign: 1 }];
  }

  if (arg.kind !== 'arith' || arg.tail.length !== 1) {
    return null;
  }

  const [[op, rightExpr]] = arg.tail;
  const left = read(arg.head);
  const right = read(rightExpr);

  if (
    (op !== '+' && op !== '-') ||
    left === null ||
    right === null ||
    left.variable === right.variable
  ) {
    return null;
  }

  const sign: 1 | -1 = op === '+' ? 1 : -1;
  const l = { key: left.key, sign: 1 as const };
  const r = { key: right.key, sign };

  return left.variable === first ? [l, r] : [r, l];
};

/** Sum and count of one hop's admitted edges at `b`, or `null` when a value is not a safe integer. */
const sideOf = (
  b: Vertex,
  hop: Hop,
  towardB: boolean,
  endLabel: string | undefined,
  term: Term,
): { readonly sum: number; readonly abs: number; readonly n: number } | null => {
  // The first hop ARRIVES at `b`; the second LEAVES it. `out` is the hop's written direction.
  const fromB = towardB ? !hop.out : hop.out;
  const bucket: ReadonlySet<Edge> | undefined = (fromB ? b.adjFrom : b.adjTo)?.get(hop.type);
  let sum = 0;
  let abs = 0;
  let n = 0;

  for (const edge of bucket ?? []) {
    const end = fromB ? edge.to : edge.from;

    if (endLabel !== undefined && !end.labelSet.has(endLabel)) {
      continue;
    }

    if (term !== undefined) {
      const x = propOf(edge, term.key);

      // A NULL / absent value makes every walk through this edge NULL, which `sum` drops: the edge leaves this side's
      // sum AND count, so exactly those walks leave the total (`r.w + s.w` is NULL when either side is).
      if (x === null || x === undefined) {
        continue;
      }

      if (typeof x !== 'number' || !Number.isSafeInteger(x)) {
        return null;
      }

      sum += x;
      abs += Math.abs(x);
    }

    n += 1;
  }

  return { sum, abs, n };
};

export const detectEdgeSumDistributed = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const two = twoClauseReturn(clauses, compiled);
  const m = two?.first;

  if (
    two === null ||
    m?.kind !== 'match' ||
    m.optional ||
    m.where !== undefined ||
    m.patterns.length !== 1
  ) {
    return null;
  }

  const [pattern] = m.patterns;
  const { projection } = two.ret;
  const [item] = projection.items;
  const agg = item?.expr;

  if (
    pattern.pathVar !== undefined ||
    pattern.segments.length !== 2 ||
    projection.items.length !== 1 ||
    projection.distinct ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    agg?.kind !== 'func' ||
    agg.name.toLowerCase() !== 'sum' ||
    agg.distinct ||
    agg.star ||
    agg.args.length !== 1
  ) {
    return null;
  }

  const [seg0, seg1] = pattern.segments;
  const h0 = hopOf(seg0.rel);
  const h1 = hopOf(seg1.rel);
  const startLabel = labelOf(pattern.start);
  const midLabel = labelOf(seg0.node);
  const farLabel = labelOf(seg1.node);

  if (
    h0 === null ||
    h1 === null ||
    h0.variable === h1.variable ||
    startLabel === null ||
    midLabel === null ||
    farLabel === null
  ) {
    return null;
  }

  const terms = termsOf(agg.args[0], h0.variable, h1.variable);

  if (terms === null) {
    return null;
  }

  const [t0, t1] = terms;
  const outName = two.cret.projection.items[0].name;

  return (graph: Graph) => {
    const mids =
      midLabel === undefined ? graph.vertices : (graph.verticesByLabel.get(midLabel) ?? []);
    let total = 0;
    let magnitude = 0;
    let walks = 0;

    for (const b of mids) {
      const into = sideOf(b, h0, true, startLabel, t0);
      const away = into === null || into.n === 0 ? into : sideOf(b, h1, false, farLabel, t1);

      if (into === null || away === null) {
        return null;
      }

      if (into.n === 0 || away.n === 0) {
        continue;
      }

      const s0 = t0?.sign ?? 1;
      const s1 = t1?.sign ?? 1;

      total += s0 * into.sum * away.n + s1 * into.n * away.sum;
      magnitude += into.abs * away.n + into.n * away.abs;
      walks += into.n * away.n;
    }

    return walks === 0 || magnitude > Number.MAX_SAFE_INTEGER ? null : [{ [outName]: total }];
  };
};
