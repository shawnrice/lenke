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
 * Item 3263: and `order().tail(n)`, as the flipped page reversed.
 *
 * Declined: a path-reading plan (the caller's guard), a keyed or local order, an order with no cap, `bothE`-style or
 * edge hops (`hopsOf` admits vertex hops only), and anything after the page.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../../ast.js';
import type { Step } from '../../ast.js';
import { compareTotal } from '../../predicates.js';
import { walkWeights } from '../aggregate/element-group-count.js';
import { bare, headOf, vertexGateOf } from '../aggregate/walk-count-reduce.js';
import { fusableProjectedOrderTail, fusableProjectedTopK } from '../aggregation.js';
import { allPass } from '../all-pass.js';
import { denseWeights } from '../branch/degree-where-count.js';
import { applyStep } from '../dispatch.js';
import { startTraverser } from '../runtime.js';

type Gate = (v: Vertex) => boolean;
type VertexHop = { readonly kind: 'out' | 'in' | 'both'; readonly labels: readonly string[] };

/**
 * Item 3312: the bare vertex hops at `steps[from, to)` with item 3225's vertex GATES allowed after any hop (they ride
 * `denseWeights`' per-hop gates, item 3292); `undefined` for any other step or a gate before the first hop.
 */
const gatedHopsOf = (
  steps: readonly Step[],
  from: number,
  to: number,
): { hops: VertexHop[]; gates: (Gate | undefined)[] } | undefined => {
  const hops: VertexHop[] = [];
  const groups: Gate[][] = [];

  for (let i = from; i < to; i += 1) {
    const step = steps[i];

    if (step.kind === 'out' || step.kind === 'in' || step.kind === 'both') {
      if (!bare(step, ['labels'])) {
        return undefined;
      }

      hops.push({ kind: step.kind, labels: step.labels });
      groups.push([]);
      continue;
    }

    const gate = vertexGateOf(step);

    if (gate === undefined || hops.length === 0) {
      return undefined;
    }

    groups[groups.length - 1].push(gate);
  }

  if (hops.length === 0) {
    return undefined;
  }

  return {
    hops,
    gates: groups.map((g) => {
      if (g.length === 0) {
        return undefined;
      }

      return g.length === 1 ? g[0] : (v: Vertex) => allPass(g, v);
    }),
  };
};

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
  const rest = steps.slice(at + 1);
  /*
   * Item 3263: `order().tail(n)` too, as `fusableProjectedOrderTail` reads it (item 2914): the n GREATEST under the
   * order, which is the flipped direction's top n, reversed into the generic sort's ascending tail. Item 2914 kept
   * LATER arrivals among equal keys; the output here is VALUES, and equal values under `compareTotal` are the same value
   * (a `-0` declines, as above), so which walk supplied one cannot show. `out().values(n).order().tail(3)` streamed every
   * walk through item 2914's heap (126 ms at 200,000 vertices / fanout 8) against the `limit` spelling's 11 here.
   */
  const tail = fusableProjectedOrderTail(rest, read);
  // Item 3686: a page with ONE trailing reducer (item 3682's `tail`) is paged as before and then reduced by the GENERIC
  // step over the page's values (`reducePage`), as `topKPage` does for the plain projected page. Item 3682 had this rung
  // DECLINE such a page, because it emitted the page and dropped the reducer.
  const topK = fusableProjectedTopK(rest, read);
  const page = topK ?? tail;
  const chain = gatedHopsOf(steps, head.next, at);

  if (page === undefined || chain === undefined || read.kind !== 'values') {
    return undefined;
  }

  const { hops, gates } = chain;
  const gated = gates.some((g) => g !== undefined);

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

      // Item 3557: a swap through a temporary. The destructuring swap built an array per swap, and a DESC page over
      // ascending values swaps on nearly every element (census BC3: 350,255 arrays, against ~900 for the ASC page).
      const t = heap[i];

      heap[i] = heap[top];
      heap[top] = t;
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

        const t = heap[i];

        heap[i] = heap[parent];
        heap[parent] = t;
        i = parent;
      }
    } else if (cap > 0 && worse(heap[0].value, value)) {
      // Item 3534: the root overwritten in place.
      heap[0].value = value;
      heap[0].ways = ways;
      siftDown();
    }
  };
  // Item 3029's dense CSR weights where they are exact (`denseWeights` declines otherwise), else the walk map.
  const dense = denseWeights(graph, head.label, hops, gated ? gates : undefined);

  // Item 3312: gates ride only the dense weights; the per-vertex walk has no gate, so a gated chain declines there.
  if (dense === undefined && gated) {
    return undefined;
  }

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

  // The tail page (the flipped direction) reads back ascending.
  if (topK === undefined) {
    return out.toReversed();
  }

  const pageRows = topK.skip === undefined ? out : out.slice(topK.skip);

  return topK.tail === undefined ? pageRows : reducePage(topK.tail, pageRows, graph);
};

/**
 * Item 3686: the reducer over a page, as the GENERIC step over the page's traversers (so an empty page, a
 * non-number's raise and the result type are the generic fold's). The five admitted reducers read no side-effect bag,
 * so the default context serves.
 */
const reducePage = (step: Step, page: readonly unknown[], graph: Graph): unknown[] => {
  const reduced: unknown[] = [];

  for (const t of applyStep(
    step,
    page.map((v) => startTraverser(v, false)),
    graph,
  )) {
    reduced.push(t.value);
  }

  return reduced;
};
