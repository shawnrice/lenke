/**
 * Item 3461: `MATCH (a)-[r:T1]->(b)-[s:T2]->(c) WHERE r.p <op> s.q RETURN count(*)` — a comparison between the two
 * hops' EDGES — is, per middle vertex b, the number of (in-edge, out-edge) pairs whose values satisfy the comparison.
 * Sorting b's out-values once and binary-searching each in-value counts them in O(deg log deg), where the general path
 * enumerated every path and evaluated the predicate per path: census bW20 read 1,740 ms (200,000 vertices / fanout 8).
 *
 * Admitted: one non-optional MATCH of exactly two plain DIRECTED single-type hops, each with its own relationship
 * variable, plain nodes (a single label at most, no node read by the WHERE), and a WHERE that is ONE comparison of a
 * property of each relationship variable, under a lone `count(*)`. A fixed chain may use the same edge twice (a
 * self-loop at b, as the engine's walk semantics count it), and this counts those pairs too.
 *
 * A null or absent value is UNKNOWN and never counts. Any other non-number, or a NaN, declines at run time
 * (`undefined`) to the rungs after it, which evaluate the compiled predicate.
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Clause, PathPattern } from '../../ast.js';
import { isLoneStarCount, withoutWhere } from '../aggregate/chain-fold-levels.js';
import { chainShapeOf } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params } from '../core.js';
import { compareOf } from './hop-compare-count.js';

type Rows = Record<string, unknown>[];
type Op = NonNullable<ReturnType<typeof compareOf>>['op'];

/** The value of an edge's property as a number, `undefined` for UNKNOWN (null / absent), `null` to decline. */
const numberOf = (edge: Edge, key: string): number | null | undefined => {
  const x = edge.properties[key];

  if (x === undefined || x === null) {
    return undefined;
  }

  return typeof x === 'number' && !Number.isNaN(x) ? x : null;
};

/** The first index whose value is >= x (`strict` false) or > x (`strict` true), in a sorted array. */
const bound = (ys: Float64Array, n: number, x: number, strict: boolean): number => {
  let lo = 0;
  let hi = n;

  while (lo < hi) {
    const mid = (lo + hi) >>> 1;

    if (strict ? ys[mid] <= x : ys[mid] < x) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  return lo;
};

/** How many of the n sorted ys satisfy `x <op> y`. */
const pairsFor = (op: Op, x: number, ys: Float64Array, n: number): number => {
  switch (op) {
    case '<': {
      return n - bound(ys, n, x, true);
    }
    case '<=': {
      return n - bound(ys, n, x, false);
    }
    case '>': {
      return bound(ys, n, x, false);
    }
    case '>=': {
      return bound(ys, n, x, true);
    }
    case '=': {
      return bound(ys, n, x, true) - bound(ys, n, x, false);
    }
    default: {
      return n - (bound(ys, n, x, true) - bound(ys, n, x, false));
    }
  }
};

/** The pattern with its relationship variables removed, so `chainShapeOf` (which refuses them) reads its levels. */
const anonymous = (pattern: PathPattern): PathPattern => ({
  ...pattern,
  segments: pattern.segments.map((seg) => ({ ...seg, rel: { ...seg.rel, variable: undefined } })),
});

export const detectEdgePairCompareCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Rows | undefined) | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;

  if (
    m.kind !== 'match' ||
    m.where === undefined ||
    m.patterns.length !== 1 ||
    !isLoneStarCount(ret.projection)
  ) {
    return null;
  }

  const [pattern] = m.patterns;
  const [r, s] = pattern.segments;
  const rVar = r?.rel.variable;
  const sVar = s?.rel.variable;
  const shape = chainShapeOf(withoutWhere({ ...m, patterns: [anonymous(pattern)] }), 2);
  const cmp =
    rVar === undefined || sVar === undefined || rVar === sVar
      ? null
      : compareOf(m.where, rVar, sVar);

  if (shape === null || cmp === null || shape.levels.length !== 2) {
    return null;
  }

  const [inLevel, outLevel] = shape.levels;
  const nodeVars = new Set([pattern.start.variable, r.node.variable, s.node.variable]);

  // Directed, single-type hops only (an undirected or union level carries a mark or separator in its `type`), and no
  // node variable sharing a relationship variable's name.
  if (
    r.rel.label?.kind !== 'label' ||
    s.rel.label?.kind !== 'label' ||
    r.rel.direction === 'both' ||
    s.rel.direction === 'both' ||
    nodeVars.has(rVar) ||
    nodeVars.has(sVar)
  ) {
    return null;
  }

  const { startLabel } = shape;
  const [{ name: outName }] = cret.projection.items;

  /** The numbers on `edges` whose far end passes `label` into `into` (grown as needed); `null` = a non-number. */
  const valuesOf = (
    edges: ReadonlySet<Edge>,
    level: typeof inLevel,
    arriving: boolean,
    label: string | undefined,
    key: string,
    into: { buf: Float64Array },
  ): number | null => {
    if (into.buf.length < edges.size) {
      into.buf = new Float64Array(edges.size * 2);
    }

    let n = 0;

    for (const edge of edges) {
      // An ARRIVING edge's far end is where it came from (a), a leaving edge's is where it goes (c).
      const far = level.forward === arriving ? edge.from : edge.to;

      if (label !== undefined && !far.labelSet.has(label)) {
        continue;
      }

      const v = numberOf(edge, key);

      if (v === null) {
        return null;
      }

      if (v !== undefined) {
        into.buf[n] = v;
        n += 1;
      }
    }

    return n;
  };

  return (graph: Graph) => {
    const xs = { buf: new Float64Array(16) };
    const ys = { buf: new Float64Array(16) };
    let total = 0;

    for (const b of graph.verticesById.values() as Iterable<Vertex>) {
      if (inLevel.label !== undefined && !b.labelSet.has(inLevel.label)) {
        continue;
      }

      // The first hop ARRIVES at b: forward means a -> b, so b's IN bucket; the second LEAVES b.
      const ins = (inLevel.forward ? b.adjTo : b.adjFrom)?.get(inLevel.type);
      const outs = (outLevel.forward ? b.adjFrom : b.adjTo)?.get(outLevel.type);

      if (ins === undefined || outs === undefined || ins.size === 0 || outs.size === 0) {
        continue;
      }

      // The IN side first: most middles have no qualifying start, and then the out side is never read.
      const inCount = valuesOf(ins, inLevel, true, startLabel, cmp.startKey, xs);

      if (inCount === null) {
        return undefined;
      }

      if (inCount === 0) {
        continue;
      }

      const n = valuesOf(outs, outLevel, false, outLevel.label, cmp.farKey, ys);

      if (n === null) {
        return undefined;
      }

      if (n === 0) {
        continue;
      }

      const sorted = ys.buf.subarray(0, n).sort();

      for (let i = 0; i < inCount; i += 1) {
        total += pairsFor(cmp.op, xs.buf[i], sorted, n);
      }
    }

    return [{ [outName]: total }];
  };
};
