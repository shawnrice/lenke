import type { Graph, Vertex } from '@lenke/core';

import type { hopsOf } from '../aggregate/element-group-count.js';
import { chainCsrFor } from './count-shortcut.js';

type Hops = NonNullable<ReturnType<typeof hopsOf>>;

/**
 * The walk weights over `chainCsrFor`'s flat tables — a dense array per level instead of a `Map` and a generator per
 * vertex (the order-preserving `walkWeights` measured 45 ms here). SOUND only where those tables are: `out` / `in`
 * hops (item 3083: `both` too, as the out then the in table), and one named type or no two-type edge (the tables sum per-type buckets). `undefined` otherwise.
 */
export const denseWeights = (
  graph: Graph,
  label: string | undefined,
  hops: Hops,
  // Item 3292: a vertex gate per hop, applied to the level that hop reaches (a failing vertex's weight is zeroed).
  gates?: readonly (((v: Vertex) => boolean) | undefined)[],
  // Item 3381: a test on the STARTS (start gates); a failing start carries no walks.
  startTest?: (v: Vertex) => boolean,
): { vtx: readonly Vertex[]; ways: Float64Array } | undefined => {
  if (hops.some((h) => h.labels.length !== 1 && graph.multiTypeEdgeCount !== 0)) {
    return undefined;
  }

  // Item 3083: `both` is the out table THEN the in table (a self-loop is in both, as `both()` emits it twice).
  const tables = hops.map((h) =>
    h.kind === 'both'
      ? [chainCsrFor(graph, true, h.labels), chainCsrFor(graph, false, h.labels)]
      : [chainCsrFor(graph, h.kind === 'out', h.labels)],
  );
  const [[{ vtx, slotOf }]] = tables;
  let ways = new Float64Array(vtx.length);

  for (const v of label === undefined ? vtx : (graph.verticesByLabel.get(label) ?? [])) {
    const slot = slotOf.get(v);

    if (slot !== undefined && (startTest === undefined || startTest(v))) {
      ways[slot] += 1;
    }
  }

  for (const [h, level] of tables.entries()) {
    const next = new Float64Array(vtx.length);

    for (const { memo } of level) {
      const { flat, off, len } = memo;

      for (let slot = 0; slot < vtx.length; slot += 1) {
        const m = ways[slot];

        if (m !== 0) {
          for (let i = off[slot], end = off[slot] + len[slot]; i < end; i += 1) {
            next[flat[i]] += m;
          }
        }
      }
    }

    const gate = gates?.[h];

    if (gate !== undefined) {
      for (let slot = 0; slot < vtx.length; slot += 1) {
        if (next[slot] !== 0 && !gate(vtx[slot])) {
          next[slot] = 0;
        }
      }
    }

    ways = next;
  }

  return { vtx, ways };
};
