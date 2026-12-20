/**
 * Item 3034: which GROUPS reach each far vertex, for ALL groups in one level-by-level sweep — a bitset of group
 * membership per vertex (`words` 32-bit words), OR-ed along each level's edges, each level's label applied to the
 * vertex it lands on. Item 2930's `farSetFrom` swept once PER GROUP; with 98 groups over three hops at 200,000 nodes /
 * fanout 8 that was ~470M edge visits (5.5 s). This is one sweep of `levels × E × words`.
 *
 * THE SAME REACHABILITY: a far vertex is reachable from a group's starts exactly when the group's bit reaches it here,
 * since OR-ing a bitset along an edge is the union of the per-group frontiers that edge would extend.
 */
import type { Graph } from '@lenke/core';

import { labelMask } from '../aggregate/two-hop-key-pairs.js';
import type { Level } from '../chain-shape.js';
import { csrFor } from '../csr-cache.js';

export const MAX_SWEPT_GROUPS = 256;

/** `bits[v * words + (g >>> 5)] & (1 << (g & 31))` — group `g` reaches far vertex `v`. */
export const groupReach = (
  graph: Graph,
  levels: readonly Level[],
  groupStarts: readonly (readonly number[])[],
  n: number,
): { bits: Uint32Array; words: number } => {
  const words = Math.max(1, Math.ceil(groupStarts.length / 32));
  let cur = new Uint32Array(n * words);

  for (const [g, starts] of groupStarts.entries()) {
    const word = g >>> 5;
    const bit = 1 << (g & 31);

    for (const s of starts) {
      cur[s * words + word] |= bit;
    }
  }

  for (const level of levels) {
    const { off, nbr, order } = csrFor(graph, !level.forward, [level.type]);
    const mask = labelMask(order, level.label);
    const next = new Uint32Array(n * words);

    for (let v = 0; v < n; v += 1) {
      const base = v * words;
      let any = 0;

      for (let i = 0; i < words; i += 1) {
        any |= cur[base + i];
      }

      if (any === 0) {
        continue;
      }

      for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
        const w = nbr[k];

        if (mask?.[w] !== 0) {
          const to = w * words;

          for (let i = 0; i < words; i += 1) {
            next[to + i] |= cur[base + i];
          }
        }
      }
    }

    cur = next;
  }

  return { bits: cur, words };
};
