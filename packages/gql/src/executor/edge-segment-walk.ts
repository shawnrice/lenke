/**
 * Item 2973's edge-segment chain walk, moved out of `chain-fold-levels.ts` at item 3391 (that module hit its line cap
 * when the walk took a start filter). The forward walk counts over a chain of edge segments, each with an optional edge
 * filter, over one shared `csrFor` slot numbering.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { CompiledExpr, Params } from './core.js';
import { csrFor } from './csr-cache.js';
import { asTruth } from './scalars.js';

type FoldEnv = { binding: Map<string, unknown>; params: Params; graph: Graph };

/** One segment of an edge-variable chain (item 2973): its type, direction, far label, variable and edge filter. */
export type EdgeSegment = {
  readonly type: string;
  readonly forward: boolean;
  readonly label: string | undefined;
  readonly relVar: string | undefined;
  readonly filter: CompiledExpr | undefined;
};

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
  const { type, forward, label, relVar, filter } = segment;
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

      if (filter !== undefined && relVar !== undefined) {
        env.binding.set(relVar, edge);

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
