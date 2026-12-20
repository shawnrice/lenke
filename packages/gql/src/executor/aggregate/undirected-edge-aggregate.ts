/**
 * Item 3575: `MATCH (a)-[r:T]-(b) RETURN <sum|avg|min|max|count>(r.k)` — an UNDIRECTED one-hop aggregate over one
 * relationship property, with plain unlabelled ends and no `WHERE`, from ONE pass over the type's edge bucket.
 *
 * The engine matches an undirected hop from BOTH ends: every edge yields two rows, a SELF-LOOP one (item 3539's
 * `relBoundUndirectedPass`, which this mirrors). So each edge's value enters the aggregate with multiplicity 2, or 1 on
 * a self-loop, and `min` / `max` are untouched by multiplicity. That pass built a projected row per edge per end and
 * folded the rows: census cC9 `MATCH ()-[e:E]-() RETURN sum(e.w) AS s` read 208 ms and 4.8M objects at 1.6M edges,
 * against 47 for the directed `sum` (item 3418's `detectEdgeHopAggregate`, which refuses `both`).
 *
 * EXACT ONLY, so the visit order cannot matter: every counted value must be a safe integer other than `-0`, with
 * `Σ mult·|v|` below 2^53. A null or absent value is skipped, as the aggregates skip it. Anything else — a float, a
 * string, a `-0`, an overflow — and an EMPTY result (whose answer is the general path's to give) decline at run time
 * (`null`), leaving the query where it was.
 */
import type { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import type { CClause } from '../core.js';
import { plainNode } from '../hop-sides.js';
import type { RowsFn } from '../match/hop-projection.js';
import { propOf } from '../values.js';
import { plainOneHop } from './grouped-hop.js';

const AGGS: ReadonlySet<string> = new Set(['sum', 'avg', 'min', 'max', 'count']);

let undirectedAggRuns = 0;

/** How many undirected one-hop aggregates this pass answered: a test's evidence of the route (item 3575). */
export const undirectedAggRunsForTest = (): number => undirectedAggRuns;

type Tally = { sum: number; magnitude: number; n: number; min: number; max: number };

/** One pass over the type's edges at multiplicity 2 (1 on a self-loop); `undefined` declines (a non-exact value). */
const tally = (graph: Graph, type: string, key: string): Tally | undefined => {
  const t: Tally = { sum: 0, magnitude: 0, n: 0, min: Infinity, max: -Infinity };
  let exact = true;

  // `forEach`, not `for…of` over the `Set`: the body calls out, so the iterator's `{ value, done }` result would
  // materialize once per edge (item 3559's mechanism).
  graph.edgesByLabel.get(type)?.forEach((edge) => {
    if (!exact) {
      return;
    }

    const v = propOf(edge, key);

    if (v === null || v === undefined) {
      return;
    }

    if (typeof v !== 'number' || !Number.isSafeInteger(v) || Object.is(v, -0)) {
      exact = false;

      return;
    }

    const mult = edge.from === edge.to ? 1 : 2;

    t.sum += mult * v;
    t.magnitude += mult * Math.abs(v);
    t.n += mult;
    t.min = Math.min(t.min, v);
    t.max = Math.max(t.max, v);
  });

  return exact ? t : undefined;
};

const answerOf = (name: string, t: Tally): number => {
  switch (name) {
    case 'sum':
      return t.sum;
    case 'avg':
      return t.sum / t.n;
    case 'min':
      return t.min;
    case 'max':
      return t.max;
    default:
      return t.n;
  }
};

/** An undirected hop of one named type between PLAIN, UNLABELLED ends, with a relationship variable; else `null`. */
const undirectedHopOf = (
  pattern: Parameters<typeof plainOneHop>[0],
): { type: string; relVar: string } | null => {
  const hop = plainOneHop(pattern);

  if (
    hop?.rel.direction !== 'both' ||
    hop.rel.variable === undefined ||
    hop.rel.label?.kind !== 'label' ||
    !plainNode(hop.start) ||
    !plainNode(hop.far) ||
    hop.start.label !== undefined ||
    hop.far.label !== undefined ||
    // `(a)-[r]-(a)` binds both ends to ONE vertex: only self-loops match, a different question. A SURVIVOR by item 1016's
    // rule: routing upstream already keeps that pattern off this rung (measured with this line removed: route 0, same
    // answer), so it is kept as the statement of the semantic this pass depends on.
    (hop.start.variable !== undefined && hop.start.variable === hop.far.variable)
  ) {
    return null;
  }

  return { type: hop.rel.label.name, relVar: hop.rel.variable };
};

/** ONE ungrouped, unpaged, non-DISTINCT `sum|avg|min|max|count(<relVar>.k)`: its key and name; else `null`. */
const loneRelAggregate = (
  projection: Extract<Clause, { kind: 'return' }>['projection'],
  relVar: string | undefined,
): { key: string; name: string } | null => {
  const [item] = projection.items;
  const agg = item?.expr;

  if (
    relVar === undefined ||
    projection.items.length !== 1 ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    agg?.kind !== 'func' ||
    !AGGS.has(agg.name.toLowerCase()) ||
    agg.distinct ||
    agg.star ||
    agg.args.length !== 1
  ) {
    return null;
  }

  const [arg] = agg.args;

  return arg.kind === 'prop' && arg.variable === relVar
    ? { key: arg.key, name: agg.name.toLowerCase() }
    : null;
};

export const detectUndirectedEdgeAggregate = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const [m, ret] = clauses;
  const [, cret] = compiled;

  if (
    clauses.length !== 2 ||
    m.kind !== 'match' ||
    m.optional ||
    m.where !== undefined ||
    m.patterns.length !== 1 ||
    ret.kind !== 'return' ||
    cret?.kind !== 'return'
  ) {
    return null;
  }

  const hop = undirectedHopOf(m.patterns[0]);
  const read = loneRelAggregate(ret.projection, hop?.relVar);

  if (hop === null || read === null) {
    return null;
  }

  const { type } = hop;
  const { key, name } = read;
  const outName = cret.projection.items[0].name;

  return (graph: Graph) => {
    const t = tally(graph, type, key);

    if (t === undefined || t.n === 0 || t.magnitude > Number.MAX_SAFE_INTEGER) {
      return null;
    }

    undirectedAggRuns += 1;

    return [{ [outName]: answerOf(name, t) }];
  };
};
