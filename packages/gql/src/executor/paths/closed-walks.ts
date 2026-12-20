/**
 * Item 3033: per start `s`, the number of CLOSED walks of a chain (`s -> … -> s`) — item 2972's `a <> z` / `a = z`
 * adjustment — counted by MEETING THE LAST HOP FROM THE OTHER SIDE. `s`'s predecessors along the last level are marked
 * with their edge multiplicity; the first `L - 1` levels are then enumerated forward from `s`, and each endpoint adds
 * its mark. That is `deg^(L-1) + indeg` visits per start where the full enumeration made `deg^L`: at three hops and
 * fanout 8, 72 against 512, and the label tests read per-vertex masks (item 3023) instead of a `Set.has` per step.
 * `WHERE a <> z` over three hops at 200,000 nodes took 10 s.
 *
 * THE SAME WALKS: position `i` (1-based) carries `levels[i - 1].label`; a closed walk's FAR position is `s` itself, so
 * `s` must pass the far label too (else it has no closed walk), and its start label is the caller's test.
 */
import type { Graph, Vertex } from '@lenke/core';

import { labelMask } from '../aggregate/two-hop-key-pairs.js';
import type { Level } from '../chain-shape.js';
import { csrFor } from '../csr-cache.js';

type Table = ReturnType<typeof csrFor>;

/** Σ over walks of `levels[h..]` from `v` (positions h+1…) of `mark[end]`, under the per-position masks. */
const forwardMarked = (
  tables: readonly Table[],
  masks: readonly (Uint8Array | undefined)[],
  v: number,
  h: number,
  mark: Float64Array,
): number => {
  if (h === tables.length) {
    return mark[v];
  }

  const { off, nbr } = tables[h];
  const mask = masks[h];
  let total = 0;

  for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
    const w = nbr[k];

    if (mask?.[w] !== 0) {
      total += forwardMarked(tables, masks, w, h + 1, mark);
    }
  }

  return total;
};

/** Item 3456: a level's label mask with a middle keep applied (`undefined` when neither constrains). */
const keptMask = (
  order: readonly Vertex[],
  mask: Uint8Array | undefined,
  keep: ((v: Vertex) => boolean) | undefined,
): Uint8Array | undefined => {
  if (keep === undefined) {
    return mask;
  }

  const out = new Uint8Array(order.length);

  for (let v = 0; v < order.length; v += 1) {
    out[v] = mask?.[v] !== 0 && keep(order[v]) ? 1 : 0;
  }

  return out;
};

/**
 * `closed[s]` for every start `s` passing `startLabel` (0 elsewhere). `levels` is the whole chain; its last level is
 * met backward, the rest walked forward.
 */
export const closedWalkCounts = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  // Item 3456: per-level keeps on the MIDDLE vertices (index i gates the vertex level i lands on), folded into the masks.
  keeps?: readonly (((v: Vertex) => boolean) | undefined)[],
): Float64Array => {
  const forward = levels.slice(0, -1).map((level) => csrFor(graph, !level.forward, [level.type]));
  const last = levels[levels.length - 1];
  const back = csrFor(graph, last.forward, [last.type]);
  const { order } = back;
  const n = order.length;
  const masks = levels
    .slice(0, -1)
    .map((level, i) => keptMask(order, labelMask(order, level.label), keeps?.[i]));
  const sMask = labelMask(order, startLabel);
  const farMask = labelMask(order, last.label);
  const mark = new Float64Array(n);
  const closed = new Float64Array(n);

  for (let s = 0; s < n; s += 1) {
    if (sMask?.[s] === 0 || farMask?.[s] === 0) {
      continue;
    }

    const { off, nbr } = back;

    for (let k = off[s], end = off[s + 1]; k < end; k += 1) {
      mark[nbr[k]] += 1;
    }

    closed[s] = forwardMarked(forward, masks, s, 0, mark);

    for (let k = off[s], end = off[s + 1]; k < end; k += 1) {
      mark[nbr[k]] = 0;
    }
  }

  return closed;
};
