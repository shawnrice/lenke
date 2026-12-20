/**
 * Item 2973's edge-segment chain walk, moved out of `chain-fold-levels.ts` at item 3391 (that module hit its line cap
 * when the walk took a start filter). The forward walk counts over a chain of edge segments, each with an optional edge
 * filter, over one shared `csrFor` slot numbering.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Expr } from '../../ast.js';
import type { CompiledExpr, Params } from '../core.js';
import { compileExpr, compilePredicate } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import { predicateCannotRaise } from '../predicate-raise.js';
import { inlineHolds, predFor, type InlinePred } from '../routes/inline-gate.js';
import { asTruth } from '../scalars.js';

type FoldEnv = { binding: Map<string, unknown>; params: Params; graph: Graph };

/** One segment of an edge-variable chain (item 2973): its type, direction, far label, variable and edge filter. */
export type EdgeSegment = {
  readonly type: string;
  readonly forward: boolean;
  readonly label: string | undefined;
  readonly relVar: string | undefined;
  readonly filter: CompiledExpr | undefined;
  /** Item 3404: the same filter LIFTED (`compilePredicate`, read off the edge directly), for `countEdgeSegment`. */
  readonly lifted?: InlinePred;
};

/** Item 3404: a segment filter's lifted form (the conjuncts all read only `relVar`, `edgeChainOf`'s rule). */
export const liftedSegmentFilter = (
  own: readonly Expr[],
  relVar: string | undefined,
): InlinePred | undefined =>
  own.length === 0 || relVar === undefined
    ? undefined
    : predFor(
        compilePredicate(
          undefined,
          own.length === 1 ? own[0] : { kind: 'and', items: own },
          relVar,
        ),
        relVar,
        true,
      );

/**
 * An UNFILTERED segment's forward step over the cached `csrFor` tables (item 2974) — `levelWalk`'s own step and
 * label mask — where `stepEdgeSegment` reads every edge object and looks its far end up in a Map. The slot numbering
 * is the one `stepEdgeSegment`'s `idx` uses: every `csrFor` table shares it.
 */
export const stepTableSegment = (
  graph: Graph,
  u: Float64Array,
  segment: EdgeSegment,
): Float64Array => {
  const { off, nbr, order } = csrFor(graph, !segment.forward, [segment.type]);
  const next = new Float64Array(order.length);
  const want = segment.label;

  for (let v = 0; v < order.length; v += 1) {
    const m = u[v];

    if (m !== 0) {
      for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
        next[nbr[k]] += m;
      }
    }
  }

  if (want !== undefined) {
    for (let v = 0; v < order.length; v += 1) {
      if (next[v] !== 0 && !order[v].labelSet.has(want)) {
        next[v] = 0;
      }
    }
  }

  return next;
};

/** One edge segment's forward step over the vertex adjacency: kept edges add their source's walks to their far end. */
export const stepEdgeSegment = (
  order: readonly Vertex[],
  idx: ReadonlyMap<Vertex, number>,
  u: Float64Array,
  segment: EdgeSegment,
  env: FoldEnv,
  visit?: (edge: { from: Vertex; to: Vertex }, w: number) => void,
): Float64Array => {
  const { type, forward, label, relVar, filter, lifted } = segment;
  const { binding, params, graph } = env;
  const next = new Float64Array(order.length);

  for (let v = 0; v < order.length; v += 1) {
    const w = u[v];
    const bucket = w === 0 ? undefined : (forward ? order[v].adjFrom : order[v].adjTo)?.get(type);

    if (bucket === undefined) {
      continue;
    }

    for (const edge of bucket) {
      const far = forward ? edge.to : edge.from;

      if (label !== undefined && !far.labelSet.has(label)) {
        continue;
      }

      // Item 3411: a NON-last segment's filter through its LIFTED predicate too (item 3404's, read off the edge).
      if (lifted !== undefined) {
        if (!inlineHolds(lifted, edge, binding, params, graph)) {
          continue;
        }
      } else if (filter !== undefined && relVar !== undefined) {
        binding.set(relVar, edge);

        if (asTruth(filter(env)) !== true) {
          continue;
        }
      }

      next[idx.get(far) ?? 0] += w;
      visit?.(edge, w);
    }
  }

  return next;
};

/** Item 2973's forward walk counts through every segment BUT the last, over one shared `csrFor` slot numbering. */
export const walkToLastSegment = (
  graph: Graph,
  startLabel: string | undefined,
  segments: readonly EdgeSegment[],
  env: FoldEnv,
  // Item 3391: the start conjuncts, evaluated with the start variable bound; a start they reject seeds 0.
  start?: { readonly variable: string | undefined; readonly filter: CompiledExpr | undefined },
): { order: readonly Vertex[]; idx: ReadonlyMap<Vertex, number>; u: Float64Array } => {
  const { order, idx } = csrFor(graph, false, [segments[0].type]);
  let u: Float64Array = new Float64Array(order.length);
  const keep = start?.filter;
  const name = start?.variable;

  for (let v = 0; v < order.length; v += 1) {
    if (startLabel !== undefined && !order[v].labelSet.has(startLabel)) {
      continue;
    }

    if (keep !== undefined && name !== undefined) {
      env.binding.set(name, order[v]);

      if (asTruth(keep(env)) !== true) {
        continue;
      }
    }

    u[v] = 1;
  }

  env.binding.clear();

  for (const segment of segments.slice(0, -1)) {
    u =
      segment.filter === undefined
        ? stepTableSegment(graph, u, segment)
        : stepEdgeSegment(order, idx, u, segment, env);
  }

  return { order, idx, u };
};

/**
 * Item 3404: the LAST segment of a `count(*)` — Σ over sources `v` of `u[v]` × (v's kept edges). `stepEdgeSegment` built
 * the next level's whole vector (a `Map` lookup per kept edge) and the caller pushed every kept edge and weight into
 * arrays, only to sum them: census P8 `MATCH (a:Q WHERE a.k < 50)-[:E]->(b)-[e:E WHERE e.w = 3]->(c) RETURN count(*)`
 * read 167 ms (200,000 vertices / fanout 8), `stepEdgeSegment`'s own frame the largest. The keep rule (far label, then
 * the filter with the relationship bound) is `stepEdgeSegment`'s exactly.
 */
export const countEdgeSegment = (
  order: readonly Vertex[],
  u: Float64Array,
  segment: EdgeSegment,
  env: FoldEnv,
): number => {
  const { type, forward, label, relVar, filter, lifted } = segment;
  const { binding, params, graph } = env;
  let total = 0;

  for (let v = 0; v < order.length; v += 1) {
    const w = u[v];
    const bucket = w === 0 ? undefined : (forward ? order[v].adjFrom : order[v].adjTo)?.get(type);

    if (bucket === undefined) {
      continue;
    }

    let kept = 0;

    for (const edge of bucket) {
      if (label !== undefined && !(forward ? edge.to : edge.from).labelSet.has(label)) {
        continue;
      }

      if (lifted !== undefined) {
        if (!inlineHolds(lifted, edge, binding, params, graph)) {
          continue;
        }
      } else if (filter !== undefined && relVar !== undefined) {
        binding.set(relVar, edge);

        if (asTruth(filter(env)) !== true) {
          continue;
        }
      }

      kept += 1;
    }

    total += w * kept;
  }

  return total;
};

/**
 * Item 3405: the LAST segment's kept edges handed to `visit` with their source's walk count — `stepEdgeSegment`'s visitor
 * pass without its next-level vector (a `Map` lookup per kept edge nobody read), and through the lifted filter as
 * `countEdgeSegment` (item 3404). For the aggregate folds over the last relationship: `MATCH (a:Q)-[:E]->(b)-[e:E]->(c)
 * WHERE e.w < 3 RETURN sum(e.w)` read ~310 ms (200,000 vertices / fanout 8). Kept rule: far label, then the filter.
 */
export const visitKeptEdges = (
  order: readonly Vertex[],
  u: Float64Array,
  segment: EdgeSegment,
  env: FoldEnv,
  visit: (edge: { from: Vertex; to: Vertex }, w: number) => void,
): void => {
  const { type, forward, label, relVar, filter, lifted } = segment;
  const { binding, params, graph } = env;

  for (let v = 0; v < order.length; v += 1) {
    const w = u[v];
    const bucket = w === 0 ? undefined : (forward ? order[v].adjFrom : order[v].adjTo)?.get(type);

    if (bucket === undefined) {
      continue;
    }

    for (const edge of bucket) {
      if (label !== undefined && !(forward ? edge.to : edge.from).labelSet.has(label)) {
        continue;
      }

      if (lifted !== undefined) {
        if (!inlineHolds(lifted, edge, binding, params, graph)) {
          continue;
        }
      } else if (filter !== undefined && relVar !== undefined) {
        binding.set(relVar, edge);

        if (asTruth(filter(env)) !== true) {
          continue;
        }
      }

      visit(edge, w);
    }
  }
};

/**
 * Item 3442: one `suffixWalks` step for a segment with NO relationship filter, over the type's CSR: its `nbr` holds each
 * neighbour's slot in the same vertex `order` (`csrFor`'s shared index), so the step reads `s[nbr[i]]` where the
 * bucket walk paid an `idx.get(far)` Map lookup per edge. The far label is still tested per neighbour. An edge carries
 * no identity here, which is why a filtered segment keeps the bucket walk.
 */
const csrSuffixStep = (
  graph: Graph,
  order: readonly Vertex[],
  segment: EdgeSegment,
  s: Float64Array,
): Float64Array => {
  const { off, nbr } = csrFor(graph, !segment.forward, [segment.type]);
  const { label } = segment;
  const next = new Float64Array(order.length);

  for (let v = 0; v < order.length; v += 1) {
    let total = 0;

    for (let i = off[v], end = off[v + 1]; i < end; i += 1) {
      const far = nbr[i];

      if (label === undefined || order[far].labelSet.has(label)) {
        total += s[far];
      }
    }

    next[v] = total;
  }

  return next;
};

/**
 * Item 3422: per vertex, the walks LEAVING it over `segments` (each kept by the segment's far label and filter, as
 * `stepEdgeSegment` keeps them), computed backward from 1 at the end. With `segments` empty every vertex has one walk.
 * Item 2973's chain aggregate over a NON-last relationship weights each kept edge by its source's prefix count times
 * this count at its far end.
 */
export const suffixWalks = (
  order: readonly Vertex[],
  idx: ReadonlyMap<Vertex, number>,
  segments: readonly EdgeSegment[],
  env: FoldEnv,
): Float64Array => {
  const { binding, params, graph } = env;
  let s: Float64Array = new Float64Array(order.length).fill(1);

  for (let j = segments.length - 1; j >= 0; j -= 1) {
    const { type, forward, label, relVar, filter, lifted } = segments[j];

    if (filter === undefined && lifted === undefined) {
      s = csrSuffixStep(graph, order, segments[j], s);
      continue;
    }

    const next = new Float64Array(order.length);

    for (let v = 0; v < order.length; v += 1) {
      const bucket = (forward ? order[v].adjFrom : order[v].adjTo)?.get(type);

      if (bucket === undefined) {
        continue;
      }

      let total = 0;

      for (const edge of bucket) {
        const far = forward ? edge.to : edge.from;

        if (label !== undefined && !far.labelSet.has(label)) {
          continue;
        }

        if (lifted !== undefined) {
          if (!inlineHolds(lifted, edge, binding, params, graph)) {
            continue;
          }
        } else if (filter !== undefined && relVar !== undefined) {
          binding.set(relVar, edge);

          if (asTruth(filter(env)) !== true) {
            continue;
          }
        }

        total += s[idx.get(far) ?? 0];
      }

      next[v] = total;
    }

    s = next;
  }

  return s;
};

/**
 * Item 3422: segment `at`'s kept edges, each weighted by (walks reaching its source) x (walks leaving its far end): the
 * prefix over segments `0..at` (`walkToLastSegment`) times `suffixWalks` over the rest. Edges of weight 0 are dropped.
 */
export const innerEdgeWeights = (
  graph: Graph,
  startLabel: string | undefined,
  segments: readonly EdgeSegment[],
  at: number,
  env: FoldEnv,
  start: { readonly variable: string | undefined; readonly filter: CompiledExpr | undefined },
): { edges: unknown[]; weights: Float64Array } => {
  const segment = segments[at];
  const { order, idx, u } = walkToLastSegment(
    graph,
    startLabel,
    segments.slice(0, at + 1),
    env,
    start,
  );
  const suffix = suffixWalks(order, idx, segments.slice(at + 1), env);
  const edges: unknown[] = [];
  const weights: number[] = [];

  visitKeptEdges(order, u, segment, env, (edge, w) => {
    const weight = w * suffix[idx.get(segment.forward ? edge.to : edge.from) ?? 0];

    if (weight !== 0) {
      edges.push(edge);
      weights.push(weight);
    }
  });

  return { edges, weights: Float64Array.from(weights) };
};

/** Item 3407: a WHERE as a compiled START gate — `undefined` for none, `null` when it reads more than the start or can raise. */
export const startOnlyGate = (
  where: Expr | undefined,
  startVar: string | undefined,
): CompiledExpr | undefined | null => {
  if (where === undefined) {
    return undefined;
  }

  return startVar !== undefined &&
    [...freePredicateVars(where)].every((v) => v === startVar) &&
    predicateCannotRaise(where)
    ? compileExpr(where)
    : null;
};

/** Item 3422: the segment whose relationship the aggregate reads (the last for `count(*)`), or -1. */
export const aggregateSegment = (
  agg: Expr | undefined,
  segments: readonly EdgeSegment[],
): number => {
  const reads = agg === undefined ? undefined : freePredicateVars(agg);

  if (reads === undefined) {
    return segments.length - 1;
  }

  return reads.size === 1
    ? segments.findIndex((seg) => seg.relVar !== undefined && reads.has(seg.relVar))
    : -1;
};
