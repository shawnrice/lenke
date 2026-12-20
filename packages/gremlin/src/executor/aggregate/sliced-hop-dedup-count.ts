/**
 * Item 3638: `V()[.hasLabel(L)][<start gates>].<one-label vertex hop>.range(a, b)|limit(n).dedup().count()` — how many
 * DISTINCT far vertices the walks numbered `[a, b)` reach, in the pipeline's own walk order: the starts in its start
 * order (the label index for a `hasLabel` start, item 3626), each start's walks in its one-label bucket's order (out
 * then in for `both`), which is the order `adjacentEdges` yields for one label (item 3265). An edge's far end is
 * `to` / `from` as `otherEndpoint` reads it, so a self-loop meets its own vertex. Nothing past `b` is read. Census AT14
 * `hasLabel(Q).out().range(0, 50000).dedup().count()` ran the traverser pipeline (163k objects).
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Plan } from '../../ast.js';
import { startGatesOf } from './element-group-count.js';
import { bare, headOf } from './walk-count-reduce.js';

let slicedHopDedupRuns = 0;

/** How many plans this rung answered: a test's evidence of the route. */
export const slicedHopDedupRunsForTest = (): number => slicedHopDedupRuns;

/* The visitors' state, set per call and read synchronously by `forEach`. */
let at = 0;
let lo = 0;
let hi = 0;
let label = '';
let kind: 'out' | 'in' | 'both' = 'out';
let test: ((v: Vertex) => boolean) | undefined;
let seen = new Set<Vertex>();

const visitOut = (e: Edge): void => {
  if (at >= lo && at < hi) {
    seen.add(e.to);
  }

  at += 1;
};

const visitIn = (e: Edge): void => {
  if (at >= lo && at < hi) {
    seen.add(e.from);
  }

  at += 1;
};

const visitStart = (v: Vertex): void => {
  if (at >= hi || (test !== undefined && !test(v))) {
    return;
  }

  if (kind !== 'in') {
    v.adjFrom?.get(label)?.forEach(visitOut);
  }

  if (kind !== 'out') {
    v.adjTo?.get(label)?.forEach(visitIn);
  }
};

export const slicedHopDedupCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined || plan.readsPath) {
    return undefined;
  }

  const start = startGatesOf(plan, head.next, graph);

  if (start === undefined || start.from !== steps.length - 4) {
    return undefined;
  }

  const [hop, slice, dedupe, count] = steps.slice(start.from);

  if (
    (hop?.kind !== 'out' && hop?.kind !== 'in' && hop?.kind !== 'both') ||
    !bare(hop, ['labels']) ||
    hop.labels.length !== 1 ||
    dedupe?.kind !== 'dedupe' ||
    !bare(dedupe) ||
    count?.kind !== 'count' ||
    !bare(count)
  ) {
    return undefined;
  }

  let from = 0;
  let to = 0;

  if (
    slice?.kind === 'range' &&
    slice.scope !== 'local' &&
    bare(slice, ['start', 'end', 'scope'])
  ) {
    if (slice.start < 0 || slice.end < slice.start) {
      return undefined;
    }

    from = slice.start;
    to = slice.end;
  } else if (slice?.kind === 'take' && slice.scope !== 'local' && bare(slice, ['n', 'scope'])) {
    if (slice.n < 0) {
      return undefined;
    }

    to = slice.n;
  } else {
    return undefined;
  }

  at = 0;
  lo = from;
  hi = to;
  [label] = hop.labels;
  ({ kind } = hop);
  test = start.startTest;
  seen = new Set();

  try {
    if (head.label === undefined) {
      graph.verticesById.forEach(visitStart);
    } else {
      graph.verticesByLabel.get(head.label)?.forEach(visitStart);
    }
  } finally {
    test = undefined;
  }

  const distinct = seen.size;

  seen = new Set();
  slicedHopDedupRuns += 1;

  return [distinct];
};
