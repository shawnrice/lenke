/**
 * Item 3190: `MATCH (a…)-[:T]->{lo,hi}(b[:L]) RETURN sum(b.k)` with `hi <= 2`, from per-vertex level sums.
 *
 * A quantified path is a TRAIL (no edge twice; probed: one self-loop plus one edge gives `{2,2}` count 1 where the
 * written-out chain gives 2). Up to length 2 a directed walk can only repeat an edge by taking the SAME self-loop twice
 * (`s -e-> s -e-> s`), so with `val(y)` the endpoint's value (0 when `L` fails or the value is null / missing):
 *
 *   S0(s) = val(s)
 *   S1(s) = Σ_{s→y} val(y)
 *   S2(s) = Σ_{s→y} S1(y) − loops(s) · val(s)
 *
 * and the answer is `Σ_seeds Σ_{j=lo..hi} Sj(s)`. `MATCH (a:Q)-[:F]->{1,2}(z) RETURN sum(z.n)` enumerated trails
 * (360 ms at 200,000 vertices / fanout 8).
 *
 * EXACT OR DECLINED: every value a safe integer and not `-0`, and `Σ |val| · paths` at most 2^53 so no partial sum
 * rounds, which makes the reassociation invisible. A non-number (the general path RAISES), `-0`, or a total past that
 * bound returns `null` and hands the query back. An empty match sums to 0 (probed), as here.
 *
 * ONE edge type only (a two-label edge then sits in that type's table once), directed, default mode (not ACYCLIC,
 * which also forbids `s → y → s`), no clause / edge / far-node predicate, no path selector, a far variable distinct
 * from the start, and a bare single-row `RETURN` (no ORDER BY / SKIP / LIMIT / GROUP BY / DISTINCT).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause } from '../ast.js';
import { matchesLabel } from '../graph-queries.js';
import { relTypeNames } from './adjacency.js';
import { matchNode } from './bindings.js';
import { detectChainMultiFarFold } from './chain-multi-far-fold.js';
import { onePatternMatchReturn } from './clause-shape.js';
import type { CClause } from './core.js';
import { csrFor } from './csr-cache.js';
import { detectEdgeExistsDistinct } from './edge-exists-distinct.js';
import { detectEdgePairEqualCount } from './edge-pair-equal-count.js';
import type { RowsFn } from './hop-projection.js';
import { seedVertices } from './matching.js';
import { isAcyclicMode, needsGeneralMatcher } from './reachability.js';
import { propOf } from './values.js';

const LIMIT = Number.MAX_SAFE_INTEGER;

type Shape = NonNullable<ReturnType<typeof onePatternMatchReturn>>;

type Rel = NonNullable<Shape['m']['patterns'][number]['segments'][number]['rel']>;

/** A directed relationship with no variable, inline properties or `WHERE`. */
const relIsBare = (rel: Rel): boolean =>
  rel.variable === undefined &&
  rel.direction !== 'both' &&
  (rel.properties?.length ?? 0) === 0 &&
  rel.where === undefined;

/** The quantified segment, when it is one this rung reads: `{lo, hi}` with `hi <= 2`, one type, directed, bare. */
const segmentOf = (
  m: Shape['m'],
): { lo: number; hi: number; types: string[]; out: boolean; bVar: string } | undefined => {
  const [pattern] = m.patterns;
  const [seg, ...more] = pattern.segments;
  const rel = seg?.rel;
  const q = rel?.quantifier;
  const lo = q?.min ?? 0;
  const hi = q?.max ?? undefined;
  const types = rel === undefined ? null : relTypeNames(rel.label);
  const bVar = seg?.node.variable;
  const bare =
    seg !== undefined &&
    more.length === 0 &&
    (seg.unitRest?.length ?? 0) === 0 &&
    seg.innerQ === undefined &&
    !needsGeneralMatcher(pattern) &&
    !isAcyclicMode(pattern) &&
    m.where === undefined &&
    (seg.node.properties?.length ?? 0) === 0 &&
    seg.node.where === undefined;
  const relBare = rel !== undefined && relIsBare(rel);

  if (
    !bare ||
    !relBare ||
    hi === undefined ||
    hi > 2 ||
    lo > hi ||
    types?.length !== 1 ||
    bVar === undefined ||
    bVar === pattern.start.variable
  ) {
    return undefined;
  }

  return { lo, hi, types, out: rel.direction === 'out', bVar };
};

/** The summed key, when the RETURN is exactly one bare `sum(<bVar>.<key>)` row. */
const sumKeyOf = (projection: Shape['ret']['projection'], bVar: string): string | undefined => {
  const [item] = projection.items;
  const e = item?.expr;
  const plain =
    projection.items.length === 1 &&
    !projection.distinct &&
    projection.groupBy === undefined &&
    projection.having === undefined &&
    (projection.orderBy?.length ?? 0) === 0 &&
    projection.skip === undefined &&
    projection.limit === undefined;

  if (
    !plain ||
    e?.kind !== 'func' ||
    e.name !== 'sum' ||
    e.distinct ||
    e.star ||
    e.args.length !== 1
  ) {
    return undefined;
  }

  const [arg] = e.args;

  return arg.kind === 'prop' && arg.variable === bVar ? arg.key : undefined;
};

export const detectTrailSum = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const shape = onePatternMatchReturn(clauses, compiled);
  const segment = shape === null ? undefined : segmentOf(shape.m);
  const key =
    shape === null || segment === undefined
      ? undefined
      : sumKeyOf(shape.ret.projection, segment.bVar);

  if (shape === null || segment === undefined || key === undefined) {
    return null;
  }

  const { m, cm, cret } = shape;
  const { lo, hi, types, out } = segment;
  const bLabel = m.patterns[0].segments[0].node.label;
  const cstart = cm.patterns[0].start;
  const [{ name }] = cret.projection.items;

  return (graph: Graph, params) =>
    levelSum(graph, params, { cstart, types, out, lo, hi, bLabel, key, name });
};

type Spec = {
  cstart: Shape['cm']['patterns'][number]['start'];
  types: string[];
  out: boolean;
  lo: number;
  hi: number;
  bLabel: Shape['m']['patterns'][number]['segments'][number]['node']['label'];
  key: string;
  name: string;
};

const levelSum = (graph: Graph, params: Parameters<RowsFn>[1], spec: Spec): ReturnType<RowsFn> => {
  const { cstart, types, out, lo, hi, bLabel, key, name } = spec;
  const seeds = [...seedVertices(graph, cstart, new Map(), params)].filter(
    (v) => matchNode(new Map(), cstart, v, params, graph) !== null,
  );
  const { order, idx, off, nbr } = csrFor(graph, !out, types);
  const n = order.length;
  const val = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    const vertex: Vertex = order[v];
    const x = matchesLabel(vertex, bLabel) ? propOf(vertex, key) : null;

    if (x === null || x === undefined) {
      continue;
    }

    if (typeof x !== 'number' || !Number.isSafeInteger(x) || Object.is(x, -0)) {
      return null;
    }

    val[v] = x;
  }

  // S1 (and its |·| twin for the exactness bound) per slot, needed by every S2.
  const s1 = new Float64Array(n);
  const a1 = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    for (let j = off[v]; j < off[v + 1]; j += 1) {
      s1[v] += val[nbr[j]];
      a1[v] += Math.abs(val[nbr[j]]);
    }
  }

  let total = 0;
  let bound = 0;

  for (const sv of seeds) {
    const s = idx.get(sv)!;

    if (lo === 0) {
      total += val[s];
      bound += Math.abs(val[s]);
    }

    if (lo <= 1 && hi >= 1) {
      total += s1[s];
      bound += a1[s];
    }

    if (hi >= 2) {
      let loops = 0;

      for (let j = off[s]; j < off[s + 1]; j += 1) {
        const y = nbr[j];

        total += s1[y];
        bound += a1[y];
        loops += y === s ? 1 : 0;
      }

      total -= loops * val[s];
    }
  }

  return bound <= LIMIT ? [{ [name]: total }] : null;
};

/**
 * The later chain folds sharing one slot in `rewrites.ts`: item 3012's several far-node aggregates, item 3190's
 * short-trail `sum`, item 3191's two-hop edge-pair equality count, and item 3192's edge-filtered `count(DISTINCT a)`.
 */
export const laterChainFolds = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null =>
  detectChainMultiFarFold(clauses, compiled) ??
  detectTrailSum(clauses, compiled) ??
  detectEdgePairEqualCount(clauses, compiled) ??
  detectEdgeExistsDistinct(clauses, compiled);
