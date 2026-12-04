/**
 * Item 3138: `MATCH (a[:L])-[:T]->(z[:M]) WHERE a.k1 <op> z.k2 RETURN count(*)` (op one of `<` `<=` `>` `>=`, either
 * side order) from per-vertex NUMBER columns over the cached CSR, instead of `countShortcut`'s per-edge tally, which
 * bound both ends and ran the interpreted predicate for every edge (169 ms at 200,000 nodes / fanout 8).
 *
 * SEMANTICS KEPT BY DECLINING, not re-derived: a NULL or absent value makes the comparison UNKNOWN, which `count(*)`
 * under `WHERE` drops, so such a vertex simply never counts. Any other non-number (a string, a boolean, a temporal, a
 * list) or a NaN DECLINES the whole query at run time, so the general path's own comparison rules answer it.
 *
 * Item 3194: `=` and `<>` too. This header refused them as "item 3013's / 2972's ground, and NaN equality is a policy
 * question", but item 3013's rung is TWO hops (one hop fell to `countShortcut`'s interpreted tally: `WHERE a.k = z.k`
 * 104-111 ms), and NaN never reaches the compare, because a NaN anywhere in either column declines the query. Over two
 * non-NaN numbers GQL `=` is `===` (probed: `0 = -0` holds; item 3191 recorded the same) and `<>` its negation, with
 * a null / absent side UNKNOWN (never counted) exactly as for the orderings.
 *
 * BUILDS A CSR, so it runs behind `csrIfWarm`'s second-ask policy (item 3127): a first ask in a topology generation
 * declines to the tally unchanged (bench-methodology: a rung that builds a cached index is A/B'd cold too).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, CompareOp, Expr } from '../ast.js';
import { twoClauseReturn } from './clause-shape.js';
import type { CClause, CProjection, Params, Row } from './core.js';
import { csrIfWarm } from './csr-cache.js';
import { plainNode, plainRel } from './hop-sides.js';

type Op = '<' | '<=' | '>' | '>=' | '=' | '<>';

const FLIP: Readonly<Record<Op, Op>> = {
  '<': '>',
  '<=': '>=',
  '>': '<',
  '>=': '<=',
  '=': '=',
  '<>': '<>',
};

const isOp = (op: CompareOp): op is Op => Object.hasOwn(FLIP, op);

/** A column of `key` over `order`: `ok[v]` when the value is a non-NaN number; `null` to DECLINE. */
const column = (
  order: readonly Vertex[],
  key: string,
  label: string | undefined,
): { val: Float64Array; ok: Uint8Array } | null => {
  const val = new Float64Array(order.length);
  const ok = new Uint8Array(order.length);

  for (let v = 0; v < order.length; v += 1) {
    const vertex = order[v];

    if (label !== undefined && !vertex.labelSet.has(label)) {
      continue;
    }

    const x = vertex.properties[key];

    if (x === undefined || x === null) {
      continue;
    }

    if (typeof x !== 'number' || Number.isNaN(x)) {
      return null;
    }

    val[v] = x;
    ok[v] = 1;
  }

  return { val, ok };
};

const holds = (op: Op, x: number, y: number): boolean => {
  switch (op) {
    case '<': {
      return x < y;
    }
    case '<=': {
      return x <= y;
    }
    case '>': {
      return x > y;
    }
    case '=': {
      return x === y;
    }
    case '<>': {
      return x !== y;
    }
    default: {
      return x >= y;
    }
  }
};

/** `<startVar>.k1 op <farVar>.k2`, normalised to start-on-the-left, or `null`. */
const compareOf = (
  where: Expr | undefined,
  startVar: string,
  farVar: string,
): { op: Op; startKey: string; farKey: string } | null => {
  if (where?.kind !== 'compare' || !isOp(where.op)) {
    return null;
  }

  const { left, right, op } = where;

  if (left.kind !== 'prop' || right.kind !== 'prop') {
    return null;
  }

  if (left.variable === startVar && right.variable === farVar) {
    return { op, startKey: left.key, farKey: right.key };
  }

  if (left.variable === farVar && right.variable === startVar) {
    return { op: FLIP[op], startKey: right.key, farKey: left.key };
  }

  return null;
};

/** A lone `count(*)`: no grouping, DISTINCT, paging or ordering (`LIMIT 0` must yield no row, so it is refused). */
const loneCountStar = (proj: CProjection): boolean =>
  proj.aggregating &&
  proj.countedGroups &&
  proj.items.length === 1 &&
  !proj.star &&
  !proj.distinct &&
  (proj.groupKeys?.length ?? 0) === 0 &&
  proj.skip === undefined &&
  proj.limit === undefined &&
  (proj.orderBy?.length ?? 0) === 0;

export const detectHopCompareCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, cret } = twoClause;
  const proj = cret.projection;

  if (m.kind !== 'match' || m.optional || m.patterns.length !== 1 || !loneCountStar(proj)) {
    return null;
  }

  const [pattern] = m.patterns;
  const [segment] = pattern.segments;
  const { start } = pattern;

  if (
    pattern.segments.length !== 1 ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk' ||
    !plainNode(start) ||
    !plainNode(segment.node) ||
    !plainRel(segment.rel) ||
    segment.rel.variable !== undefined ||
    segment.rel.label?.kind !== 'label' ||
    (segment.rel.direction !== 'out' && segment.rel.direction !== 'in') ||
    (start.label !== undefined && start.label.kind !== 'label') ||
    (segment.node.label !== undefined && segment.node.label.kind !== 'label') ||
    start.variable === undefined ||
    segment.node.variable === undefined ||
    start.variable === segment.node.variable
  ) {
    return null;
  }

  const cmp = compareOf(m.where, start.variable, segment.node.variable);

  if (cmp === null) {
    return null;
  }

  const { op, startKey, farKey } = cmp;
  const types = [segment.rel.label.name];
  // `csrFor(graph, inward, …)`: inward = false reads each vertex's OUT-edges (`walksFromStart`'s convention).
  const inward = segment.rel.direction === 'in';
  const startLabel = start.label?.name;
  const farLabel = segment.node.label?.name;
  const outName = proj.items[0].name;

  return (graph: Graph) => {
    const csr = csrIfWarm(graph, inward, types);

    if (csr === null) {
      return undefined;
    }

    const { order, off, nbr } = csr;
    const a = column(order, startKey, startLabel);
    const z = a === null ? null : column(order, farKey, farLabel);

    if (a === null || z === null) {
      return undefined;
    }

    let n = 0;

    for (let v = 0; v < order.length; v += 1) {
      if (a.ok[v] === 0) {
        continue;
      }

      const x = a.val[v];

      for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
        const u = nbr[k];

        if (z.ok[u] === 1 && holds(op, x, z.val[u])) {
          n += 1;
        }
      }
    }

    return [{ [outName]: n }];
  };
};
