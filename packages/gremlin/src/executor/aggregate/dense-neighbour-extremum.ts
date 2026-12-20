/**
 * Item 3075: one vertex's neighbour `min` / `max` of a key, read from the CSR slot tables (`chainCsrFor`) with each
 * neighbour's value read ONCE per query into a dense cache, instead of an `adjacentEdges` generator, an `otherEndpoint`
 * and a `properties` getter per edge (item 3032 priced that read as the whole cost of the per-vertex reductions).
 *
 * WHY THE ORDER IS FREE HERE, AND WHEN IT IS NOT. The tables list a vertex's neighbours in bucket order, and list an
 * edge carrying two named labels twice. `stepGroupReducer`'s `min` / `max` never raise (`compareTotal` is total) and keep
 * the FIRST of two values that compare equal. A duplicate is the same value, so it cannot change the answer. A reorder
 * can, but only between DISTINCT values that compare equal, and among numbers the only such pair is `0` / `-0`. So the
 * dense read answers a vertex only when every neighbour value it reaches is a number other than `-0` (or absent), and
 * returns `false` otherwise, leaving that vertex to the caller's exact iterator. Vertices fold in the caller's order
 * either way.
 */
import type { Graph, Vertex } from '@lenke/core';

import { chainCsrFor } from '../routes/count-shortcut.js';

const UNKNOWN = 0;
const NUMBER = 1;
const ABSENT = 2;
const OTHER = 3;

export type NeighbourExtremum = (v: Vertex, take: (x: number) => void) => boolean;

export const denseNeighbourExtremum = (
  graph: Graph,
  kind: 'out' | 'in' | 'both',
  labels: readonly string[],
  key: string,
): NeighbourExtremum => {
  const tables =
    kind === 'both'
      ? [chainCsrFor(graph, true, labels), chainCsrFor(graph, false, labels)]
      : [chainCsrFor(graph, kind === 'out', labels)];
  const [{ vtx, slotOf }] = tables;
  const memos = tables.map((t) => t.memo);
  const state = new Uint8Array(vtx.length);
  const value = new Float64Array(vtx.length);
  const classify = (s: number): number => {
    let c = state[s];

    if (c === UNKNOWN) {
      const x = vtx[s].properties[key];

      if (x === undefined || x === null) {
        c = ABSENT;
      } else if (typeof x === 'number' && !Object.is(x, -0)) {
        c = NUMBER;
        value[s] = x;
      } else {
        c = OTHER;
      }

      state[s] = c;
    }

    return c;
  };

  return (v, take) => {
    const slot = slotOf.get(v);

    if (slot === undefined) {
      return false;
    }

    for (const { flat, off, len } of memos) {
      for (let i = off[slot], end = off[slot] + len[slot]; i < end; i += 1) {
        if (classify(flat[i]) === OTHER) {
          return false;
        }
      }
    }

    for (const { flat, off, len } of memos) {
      for (let i = off[slot], end = off[slot] + len[slot]; i < end; i += 1) {
        const s = flat[i];

        if (state[s] === NUMBER) {
          take(value[s]);
        }
      }
    }

    return true;
  };
};
