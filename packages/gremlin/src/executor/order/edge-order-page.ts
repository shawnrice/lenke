/**
 * Item 3670: a capped `order().by(k)` page over a BARE `E()` source, read off the edge map.
 *
 * `E().order().by(w, desc).limit(5).inV().values(n)` (census BJ2) ran on the generic pipeline, which builds a traverser
 * for EVERY edge (1.6M objects a run over the census fixture) only to keep five. No fused projected walk takes a bare
 * `E()`, and item 3622 gave the element top-k a far-end tail only over a walk with a cursor, so nothing upstream of the
 * generic runner answered it. This is the edge twin of item 3632's `vertexOrderPage`: the edges go straight from
 * `graph.edgesById` into item 3568's element top-k (`fusableProjectedElementTopK` parses the page and its tail,
 * `elementTopKProjectedWalk` keeps the top `cap` and projects them). The map iterates in insertion order, the order the
 * generic `E()` scan visits, so ties keep the same edges in the same order.
 */
import type { Graph } from '@lenke/core';

import type { Plan } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import { elementTopKProjectedWalk, fusableProjectedElementTopK } from '../aggregation.js';
import type { RunContext } from '../runtime.js';

let edgeOrderPageRuns = 0;

export const edgeOrderPageRunsForTest = (): number => edgeOrderPageRuns;

export const edgeOrderPage = (plan: Plan, graph: Graph, ctx: RunContext): unknown[] | undefined => {
  const [source, ...rest] = plan.steps;

  if (source?.kind !== 'E' || !bare(source) || plan.readsPath) {
    return undefined;
  }

  const spec = fusableProjectedElementTopK(rest);

  if (spec === undefined) {
    return undefined;
  }

  edgeOrderPageRuns += 1;

  return elementTopKProjectedWalk(graph.edgesById.values(), spec, graph, ctx);
};
