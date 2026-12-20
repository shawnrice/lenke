/**
 * Item 3191: `MATCH (a[:L])-[r:T1]-(b[:M])-[s:T2]-(c[:N]) WHERE r.k1 = s.k2 RETURN count(*)` (each hop directed either
 * way) per MIDDLE vertex: tally the first hop's edges into `b` by `r.k1`, then each second-hop edge out of `b` adds the
 * tally of its own `s.k2`. A written-out chain is a WALK (probed: one self-loop plus one edge gives 2 with or without
 * edge variables, so `r` and `s` may be the same edge), which is exactly what a per-middle product counts.
 * `(a:Q)-[r:F]->(b)-[s:F]->(c) WHERE r.w = s.w` enumerated 1.6M x 8 pairs (288 ms at 200,000 vertices / fanout 8).
 *
 * `=` AS A MAP KEY, probed against the engine: `1 = 1`, `'1' = '1'`, `true = true`, `0 = -0` and `Infinity = Infinity`
 * hold, `1 = '1'` does not, and `NaN` equals nothing — which is a `Map`'s SameValueZero keying except for NaN, so a NaN
 * (and a null / missing value, whose `=` is null) is never tallied or matched. Any other value (a list, a map, a
 * temporal) hands the query back (`null`), since its equality is not a key.
 *
 * Only that one conjunct, distinct variables, label-only node tests, no inline properties, no quantifier or path
 * selector, and a bare `RETURN count(*)`.
 */
import type { Graph } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes, relTypeNames } from '../adjacency.js';
import { onePatternMatchReturn } from '../clause-shape.js';
import type { CClause } from '../core.js';
import { needsGeneralMatcher } from '../paths/reachability.js';
import type { RowsFn } from './hop-projection.js';

type Shape = NonNullable<ReturnType<typeof onePatternMatchReturn>>;
type Segment = Shape['m']['patterns'][number]['segments'][number];
type NodeP = Segment['node'];

const BAIL: unique symbol = Symbol('edge-pair-equal-count bail');

/** A tally key for `=`: the value itself, `undefined` to skip it (null, missing, NaN), `BAIL` for a non-key value. */
const keyOf = (x: unknown): unknown => {
  if (x === null || x === undefined || Number.isNaN(x)) {
    return undefined;
  }

  return typeof x === 'number' || typeof x === 'string' || typeof x === 'boolean' ? x : BAIL;
};

const nodeIsBare = (n: NodeP): boolean =>
  (n.properties?.length ?? 0) === 0 && n.where === undefined;

const segmentOf = (
  seg: Segment,
): { variable: string; types: string[] | undefined; out: boolean } | undefined => {
  const { rel } = seg;
  const types = relTypeNames(rel.label);

  return rel.quantifier === undefined &&
    (seg.unitRest?.length ?? 0) === 0 &&
    seg.innerQ === undefined &&
    rel.variable !== undefined &&
    rel.direction !== 'both' &&
    (rel.properties?.length ?? 0) === 0 &&
    rel.where === undefined &&
    types !== null &&
    nodeIsBare(seg.node)
    ? { variable: rel.variable, types, out: rel.direction === 'out' }
    : undefined;
};

/** `r.k1 = s.k2` in either order, as `[first-hop key, second-hop key]`. */
const keysOf = (where: Expr | undefined, r: string, s: string): [string, string] | undefined => {
  if (where?.kind !== 'compare' || where.op !== '=') {
    return undefined;
  }

  const { left, right } = where;

  if (left.kind !== 'prop' || right.kind !== 'prop') {
    return undefined;
  }

  if (left.variable === r && right.variable === s) {
    return [left.key, right.key];
  }

  return left.variable === s && right.variable === r ? [right.key, left.key] : undefined;
};

/** Every named variable in the pattern distinct (a repeat would be a join this tally does not do). */
const distinctVars = (names: readonly (string | undefined)[]): boolean => {
  const named = names.filter((x): x is string => x !== undefined);

  return new Set(named).size === named.length;
};

export const detectEdgePairEqualCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const shape = onePatternMatchReturn(clauses, compiled);

  if (shape === null) {
    return null;
  }

  const { m, ret, cret } = shape;
  const [pattern] = m.patterns;
  const [first, second, ...more] = pattern.segments;
  const one = first === undefined ? undefined : segmentOf(first);
  const two = second === undefined ? undefined : segmentOf(second);
  const keys =
    one === undefined || two === undefined
      ? undefined
      : keysOf(m.where, one.variable, two.variable);
  const { projection } = ret;
  const [item] = projection.items;
  const e = item?.expr;

  if (
    one === undefined ||
    two === undefined ||
    keys === undefined ||
    more.length > 0 ||
    needsGeneralMatcher(pattern) ||
    !nodeIsBare(pattern.start) ||
    !distinctVars([
      pattern.start.variable,
      one.variable,
      first.node.variable,
      two.variable,
      second.node.variable,
    ]) ||
    projection.items.length !== 1 ||
    projection.distinct ||
    projection.groupBy !== undefined ||
    projection.having !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    e?.kind !== 'func' ||
    e.name !== 'count' ||
    !e.star
  ) {
    return null;
  }

  const [{ name }] = cret.projection.items;
  const labels = { a: pattern.start.label, b: first.node.label, c: second.node.label };

  return (graph) => {
    const total = pairCount(graph, one, two, keys, labels);

    return total === BAIL ? null : [{ [name]: total }];
  };
};

type Hop = { types: string[] | undefined; out: boolean };
type Labels = { a: NodeP['label']; b: NodeP['label']; c: NodeP['label'] };

/**
 * The per-middle tally: small non-negative integers (`0 <= x < 64`, the usual edge weight; `-0` lands on slot 0, as
 * `=` says it should) in a typed array, anything else in a `Map`. A `Map` op per edge was most of a first cut's 205 ms.
 */
class Tally {
  private readonly small = new Float64Array(64);
  private readonly touched: number[] = [];
  private readonly big = new Map<unknown, number>();

  get size(): number {
    return this.touched.length + this.big.size;
  }

  clear(): void {
    for (const i of this.touched) {
      this.small[i] = 0;
    }

    this.touched.length = 0;
    this.big.clear();
  }

  add(key: unknown): void {
    if (typeof key === 'number' && Number.isInteger(key) && key >= 0 && key < 64) {
      if (this.small[key] === 0) {
        this.touched.push(key);
      }

      this.small[key] += 1;
    } else {
      this.big.set(key, (this.big.get(key) ?? 0) + 1);
    }
  }

  get(key: unknown): number {
    return typeof key === 'number' && Number.isInteger(key) && key >= 0 && key < 64
      ? this.small[key]
      : (this.big.get(key) ?? 0);
  }
}

const pairCount = (
  graph: Graph,
  one: Hop,
  two: Hop,
  [k1, k2]: [string, string],
  labels: Labels,
): number | typeof BAIL => {
  const tally = new Tally();
  let total = 0;

  for (const b of graph.vertices) {
    if (!matchesLabel(b, labels.b)) {
      continue;
    }

    tally.clear();

    // First hop `a -[r]-> b` (or `a <-[r]- b`): the edges at `b` whose OTHER end is the start.
    for (const r of edgesOfTypes(one.out ? b.adjTo : b.adjFrom, one.types)) {
      const key = keyOf(r.properties[k1]);

      if (key === BAIL) {
        return BAIL;
      }

      if (key !== undefined && matchesLabel(one.out ? r.from : r.to, labels.a)) {
        tally.add(key);
      }
    }

    if (tally.size === 0) {
      continue;
    }

    for (const s of edgesOfTypes(two.out ? b.adjFrom : b.adjTo, two.types)) {
      const key = keyOf(s.properties[k2]);

      if (key === BAIL) {
        return BAIL;
      }

      if (key !== undefined && matchesLabel(two.out ? s.to : s.from, labels.c)) {
        total += tally.get(key);
      }
    }
  }

  return total;
};
