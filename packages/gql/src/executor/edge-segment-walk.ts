/**
 * Item 2973's edge-segment chain walk, moved out of `chain-fold-levels.ts` at item 3391 (that module hit its line cap
 * when the walk took a start filter). The forward walk counts over a chain of edge segments, each with an optional edge
 * filter, over one shared `csrFor` slot numbering.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Expr } from '../ast.js';
import type { CompiledExpr, Params } from './core.js';
import { compilePredicate } from './core.js';
import { csrFor } from './csr-cache.js';
import { inlineHolds, predFor, type InlinePred } from './inline-gate.js';
import { asTruth } from './scalars.js';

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
