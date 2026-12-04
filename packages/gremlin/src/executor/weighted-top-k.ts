/**
 * Item 3065: `V()[.hasLabel(L)].<vertex hops>.values(k).order()[.by(desc)].limit(n) | range(a, b)` — the top values over
 * the far end of a hop chain, from WALK WEIGHTS instead of the walks. Item 2902's projected top-K streams every walk
 * through its heap: 12.8M at two hops (162 ms at 200,000 vertices / fanout 8) and ~100M at three (1226 ms). Each far
 * vertex's value appears exactly `ways(v)` times in that stream, so sorting the DISTINCT reached vertices by value and
 * emitting each value up to its multiplicity gives the same page in O(V + E · hops).
 *
 * THE OUTPUT IS VALUES, so ties cannot show WHICH vertex supplied an equal value: equal values under `compareTotal`
 * are the same value — except `0` against `-0`, which compare equal and print the same but are not `Object.is`, so a
 * `-0` declines. The comparator is the generic order's `compareTotal`, so mixed types sort as the generic sort does.
 * A missing key emits nothing (as `values(k)` does); a stored null is a value.
 *
 * Declined: a path-reading plan (the caller's guard), a keyed or local order, an order with no cap, `bothE`-style or
 * edge hops (`hopsOf` admits vertex hops only), and anything after the page.
 */
import type { Graph } from '@lenke/core';

import type { Plan } from '../ast.js';
import { compareTotal } from '../predicates.js';
import { fusableProjectedTopK } from './aggregation.js';
import { denseWeights } from './degree-where-count.js';
import { hopsOf, walkWeights } from './element-group-count.js';
import { headOf } from './walk-count-reduce.js';

export const weightedProjectedTopK = (
  plan: Plan,
  graph: Graph,
  tracksPath: boolean,
): unknown[] | undefined => {
  if (tracksPath) {
    return undefined;
  }

  const { steps } = plan;
  const head = headOf(steps);
  const at = steps.findIndex((s) => s.kind === 'values');

  if (head === undefined || at <= head.next) {
    return undefined;
  }

  const read = steps[at];
  const page = fusableProjectedTopK(steps.slice(at + 1), read);
  const hops = hopsOf(plan, head.next, at);

  if (page === undefined || hops === undefined || read.kind !== 'values') {
    return undefined;
  }

  const [key] = read.keys;
  const sign = page.desc ? -1 : 1;
  const { cap } = page;
  // A BOUNDED heap of the `cap` best DISTINCT entries (worst at the root): every entry carries at least one walk, so
  // the page's values lie among them. A full sort of every reached vertex measured slower than the walk cursor.
  const heap: { value: unknown; ways: number }[] = [];
  const worse = (a: unknown, b: unknown): boolean => compareTotal(a, b) * sign > 0;
  const siftDown = (): void => {
    let i = 0;

    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let top = i;

      if (l < heap.length && worse(heap[l].value, heap[top].value)) {
        top = l;
      }

      if (r < heap.length && worse(heap[r].value, heap[top].value)) {
        top = r;
      }

      if (top === i) {
        return;
      }

      [heap[i], heap[top]] = [heap[top], heap[i]];
      i = top;
    }
  };
  let declined = false;
  const offer = (value: unknown, ways: number): void => {
    if (value === undefined || ways === 0) {
      return;
    }

    if (Object.is(value, -0)) {
      declined = true;

      return;
    }

    if (heap.length < cap) {
      heap.push({ value, ways });

      for (let i = heap.length - 1; i > 0;) {
        const parent = (i - 1) >> 1;

        if (!worse(heap[i].value, heap[parent].value)) {
          break;
        }

        [heap[i], heap[parent]] = [heap[parent], heap[i]];
        i = parent;
      }
    } else if (cap > 0 && worse(heap[0].value, value)) {
      heap[0] = { value, ways };
      siftDown();
    }
  };
  // Item 3029's dense CSR weights where they are exact (`denseWeights` declines otherwise), else the walk map.
  const dense = denseWeights(graph, head.label, hops);

  if (dense === undefined) {
    for (const [v, ways] of walkWeights(graph, head.label, hops)) {
      offer(v.properties[key], ways);
    }
  } else {
    for (let slot = 0; slot < dense.vtx.length; slot += 1) {
      if (dense.ways[slot] !== 0) {
        offer(dense.vtx[slot].properties[key], dense.ways[slot]);
      }
    }
  }

  if (declined) {
    return undefined;
  }

  heap.sort((a, b) => compareTotal(a.value, b.value) * sign);

  const out: unknown[] = [];

  for (const { value, ways } of heap) {
    for (let i = 0; i < ways && out.length < cap; i += 1) {
      out.push(value);
    }
  }

  return page.skip === undefined ? out : out.slice(page.skip);
};
