/**
 * Item 2996: `V()[.hasLabel(L)].outE(T)|inE(T).groupCount().by('<k>')` — an EDGE-property histogram — tallied straight
 * off each start's adjacency bucket for the ONE type, in the generic walk's own order (starts in candidate order, each
 * start's bucket in insertion order), so first-seen key order is the generic pipeline's. Each edge is one `[key, 1]`
 * pair for `groupCountTally`, which applies the general rules (an absent key drops, `groupKey` equality, the
 * original key in the output). The generic pipeline built a traverser per edge (34 ms for 200,000 edges).
 *
 * Item 3132: the OTHER spelling of the same histogram, `outE(T)|inE(T).values(k).groupCount()` (one key, a bare
 * `groupCount`), is admitted too: `values(k)` drops an absent key exactly as the `by` does. It read 342 ms at 1.6M edges.
 *
 * ONE named type only: a per-type bucket holds each of that type's edges once, a two-type edge included. Declined: a
 * `bothE` (an edge meets each fitting end), a side-effect `groupCount('x')`, a non-key `by`, and any step after.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { groupCountTally } from '../projection.js';
import { NO_VALUE } from '../runtime.js';
import { edgeFlatFor } from '../traverse/edge-flat.js';
import { seenBefore } from '../traverse/second-ask.js';
import { bare, headOf } from './walk-count-reduce.js';

/** The tallied key of `groupCount().by(k)` or `values(k).groupCount()` as the plan's whole tail, else `undefined`. */
const histogramKey = (tail: readonly Step[]): string | undefined => {
  const [first, second] = tail;

  if (tail.length === 2) {
    return first.kind === 'values' &&
      bare(first, ['keys']) &&
      first.keys.length === 1 &&
      second.kind === 'groupCount' &&
      bare(second)
      ? first.keys[0]
      : undefined;
  }

  const [by] = first?.kind === 'groupCount' ? (first.bys ?? []) : [];

  return tail.length === 1 &&
    first.kind === 'groupCount' &&
    bare(first, ['bys']) &&
    first.bys?.length === 1 &&
    by?.kind === 'key' &&
    by.direction === undefined
    ? by.key
    : undefined;
};

let flatHistograms = 0;

/** How many histograms read the flat edge array (item 3591): a test's evidence of the route, which moves no answer. */
export const flatHistogramsForTest = (): number => flatHistograms;

export const edgeKeyGroupCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined) {
    return undefined;
  }

  const hop = steps[head.next];
  const key = histogramKey(steps.slice(head.next + 1));

  if (
    hop === undefined ||
    (hop.kind !== 'outE' && hop.kind !== 'inE') ||
    !bare(hop, ['labels']) ||
    hop.labels.length !== 1 ||
    key === undefined
  ) {
    return undefined;
  }

  const [type] = hop.labels;
  const out = hop.kind === 'outE';

  // Item 3517: straight into the tally, in the same walk order; a generator yielding a `[key, 1]` pair per edge
  // allocated 1.6M arrays at 1.6M edges.
  const tally = groupCountTally();
  const visit = (v: Vertex): void => {
    const bucket = (out ? v.adjFrom : v.adjTo)?.get(type);

    if (bucket !== undefined) {
      for (const edge of bucket) {
        const bag = edge.properties;

        tally.add(Object.hasOwn(bag, key) ? bag[key] : NO_VALUE);
      }
    }
  };

  // TWO monomorphic start loops (item 3511: a `for…of` over a variable holding either a label's `Set` or
  // `graph.vertices` allocated per start: 134k objects for a `hasLabel(Q)` start, measured).
  // Item 3591: an unlabelled OUT-edge histogram reads the type's cached flat edge array (`edge-flat.ts`, built in this
  // walk's exact order), behind item 2016's second-ask policy in the shared `'e'` namespace, so a one-shot query never
  // pays the build. Census BEz3 `V().outE(E).values(w).groupCount()` 118-124 ms -> 59-61. NOT `inE`: its flat array
  // measured SLOWER than the bucket walk (232-240 -> 268-271 ms), so the in direction keeps the walk.
  if (head.label === undefined && out && seenBefore(graph, true, type, 'e')) {
    const flat = edgeFlatFor(graph, true, type);

    flatHistograms += 1;

    // eslint-disable-next-line prefer-for-of -- a calling body: `for…of` would materialize `{ value, done }` per edge
    for (let i = 0; i < flat.length; i += 1) {
      const bag = flat[i].properties;

      tally.add(Object.hasOwn(bag, key) ? bag[key] : NO_VALUE);
    }
  } else if (head.label === undefined) {
    for (const v of graph.verticesById.values()) {
      visit(v);
    }
  } else {
    for (const v of graph.verticesByLabel.get(head.label) ?? []) {
      visit(v);
    }
  }

  return [tally.result()];
};
