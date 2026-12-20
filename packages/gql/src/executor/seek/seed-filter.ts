import type { Graph, Vertex } from '@lenke/core';

import { matchesLabel } from '../../graph-queries.js';
import type { CNode, Params } from '../core.js';
import { seedSource } from '../matching.js';
import { satisfies } from '../predicates.js';

/**
 * Item 3661: the seeds `matchNode` admits, through ONE reused binding. Per candidate it allocated an empty binding to
 * pass in and `withBinding`'s copy of it, both thrown away: census N1 `MATCH (a:Q WHERE a.n < 600)-[:E]->{1,3}(b) RETURN
 * count(DISTINCT b)` built 133k `Map`s whether 600 starts passed or 6. With an EMPTY incoming binding, `matchNode` is the
 * label test, a `consistent` check that always passes, and `satisfies` over a binding holding only the start variable,
 * which is what this writes into the reused map before the same `satisfies` call. Nothing retains the binding past it.
 *
 * Item 3662: moved here from reachability.ts and shared by the two other seed filters of the same `matchNode(new Map(),
 * …)` shape (`edge-exists-distinct.ts`' `startsOf`, `trail-sum.ts`' `levelSum`).
 */
export const seedsPassing = (
  graph: Graph,
  cstart: CNode,
  params: Params,
  seedGate: (v: Vertex) => boolean = () => true,
): Vertex[] => {
  const binding = new Map<string, unknown>();
  const { variable, label, pred } = cstart;
  const seeds: Vertex[] = [];

  // Item 3663: the seed COLLECTION (`seedSource`), not the `seedVertices` generator.
  for (const v of seedSource(graph, cstart, new Map(), params)) {
    if (variable !== undefined) {
      binding.set(variable, v);
    }

    if (matchesLabel(v, label) && satisfies(v, pred, binding, params, graph) && seedGate(v)) {
      seeds.push(v);
    }
  }

  return seeds;
};
