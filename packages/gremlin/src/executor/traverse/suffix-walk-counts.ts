/**
 * Item 3080: per vertex, the number of walks of a vertex-hop chain STARTING there — `v.out().out().count()` for every
 * `v` at once — from the CSR slot tables, backwards: `W(v) = 1` past the last hop, then each earlier hop's
 * `W_i(v) = Σ W_{i+1}(u)` over the neighbours `u` its table lists for `v`.
 *
 * A COUNT IS DUPLICATE-SENSITIVE, so the tables are exact only where they list each edge once: a single label, or no
 * multi-type edge in the graph (`chainCsrFor` appends one bucket per type, item 2951's guard). `both` sums the out and
 * in tables, so a self-loop counts twice, as `both()` emits it twice. A total past 2^53 declines.
 */
import type { Graph, Vertex } from '@lenke/core';

import { chainCsrFor } from '../routes/count-shortcut.js';

export type VertexHop = {
  readonly kind: 'out' | 'in' | 'both';
  readonly labels: readonly string[];
};

export const suffixWalkCounts = (
  graph: Graph,
  hops: readonly VertexHop[],
): { readonly slotOf: ReadonlyMap<Vertex, number>; readonly walks: Float64Array } | undefined => {
  if (hops.some((h) => h.labels.length !== 1 && graph.multiTypeEdgeCount !== 0)) {
    return undefined;
  }

  const tablesOf = (h: VertexHop) =>
    h.kind === 'both'
      ? [chainCsrFor(graph, true, h.labels), chainCsrFor(graph, false, h.labels)]
      : [chainCsrFor(graph, h.kind === 'out', h.labels)];
  const perHop = hops.map(tablesOf);
  const [[{ vtx, slotOf }]] = perHop;
  let walks = new Float64Array(vtx.length).fill(1);

  for (let h = perHop.length - 1; h >= 0; h -= 1) {
    const next = new Float64Array(vtx.length);

    for (const { memo } of perHop[h]) {
      const { flat, off, len } = memo;

      for (let slot = 0; slot < vtx.length; slot += 1) {
        let total = 0;

        for (let i = off[slot], end = off[slot] + len[slot]; i < end; i += 1) {
          total += walks[flat[i]];
        }

        next[slot] += total;
      }
    }

    walks = next;
  }

  return walks.every((w) => w <= Number.MAX_SAFE_INTEGER) ? { slotOf, walks } : undefined;
};
