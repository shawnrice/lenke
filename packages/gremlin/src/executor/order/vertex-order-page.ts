/**
 * Item 3632: `V()[.hasLabel(L)].order().by(k1)…by(km){cap}[.limit(n)].values(j)` — a capped multi-key page over the
 * vertex SOURCE — fed to `orderStep`'s own capped heap (`topByBysCollector`, item 3632's split of `streamTopByBys`)
 * with `forEach`, not a traverser per vertex. Every `by` is a plain key (`evalBy` reads it, so a missing key drops the
 * vertex and an element-valued key raises exactly as the step does); arrival order is the pipeline's start order (the
 * LABEL INDEX for a `hasLabel` start, item 3626), so the arrival tie-break is the same. The kept vertices' `j` values
 * follow, `j in props` as `values` reads it. A single unkeyed-direction `by` never reaches here: item 3172's
 * normalization turns `order().by(n).limit(k).values(n)` into a values page first.
 *
 * Census BA8 `V().order().by(k).by(n, desc).limit(5).values(n)` read ~12 ms and 368k objects (a traverser and an
 * iterator result per vertex) where the one-key page reads 8 ms and ~600.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { By, Plan, Step } from '../../ast.js';
import { bare, headOf } from '../aggregate/walk-count-reduce.js';
import { topByBysCollector } from '../aggregation.js';
import { adjacentEdges, otherEndpoint } from '../movement.js';
import { type RunContext, vertexDegreeOf } from '../runtime.js';

let vertexOrderPageRuns = 0;

/*
 * Item 3680: a `by` the collector reads WITHOUT a sub-pipeline. A property key (item 3632), or a degree traversal
 * `out|in|both(labels).count()` that item 2988 answers from the adjacency buckets inside `evalBy` (the same `evalBy`
 * the generic `order` calls). `vertexDegreeOf` is item 2987's soundness gate: one named type, or no edge carrying two.
 * Census BI4 / BC16 `hasLabel(Q).order().by(out().count(), desc).limit(k).values(n)` ran the generic `order` at ~2
 * objects per start (134k a run).
 */
/** A bare `out|in|both([labels])` step, or `undefined`. */
const pageHopOf = (
  step: Step | undefined,
): { readonly kind: 'out' | 'in' | 'both'; readonly labels: readonly string[] } | undefined =>
  (step?.kind === 'out' || step?.kind === 'in' || step?.kind === 'both') && bare(step, ['labels'])
    ? { kind: step.kind, labels: step.labels }
    : undefined;

const orderableBy = (by: By, graph: Graph): boolean =>
  by.kind === 'key' || (by.kind === 'traversal' && vertexDegreeOf(by.plan, graph) !== undefined);

/** How many plans this rung answered: a test's evidence of the route. */
export const vertexOrderPageRunsForTest = (): number => vertexOrderPageRuns;

type Collector = ReturnType<typeof topByBysCollector<Vertex>>;

/* The visitor's collector, set per call and read synchronously by `forEach`. */
let scanCollector: Collector | undefined;

const visit = (v: Vertex): void => {
  scanCollector?.offer(v, v);
};

export const vertexOrderPage = (
  plan: Plan,
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined || plan.readsPath) {
    return undefined;
  }

  const [order, ...rest] = steps.slice(head.next);
  const take = rest[0]?.kind === 'take' ? rest[0] : undefined;
  const afterTake = take === undefined ? rest : rest.slice(1);
  // Item 3681: an optional bare vertex hop between the page and the read (census AN13 `….limit(5).out().values(n)`).
  const hop = pageHopOf(afterTake[0]);
  const [read, ...extra] = hop === undefined ? afterTake : afterTake.slice(1);

  if (
    order?.kind !== 'order' ||
    order.scope === 'local' ||
    order.key !== undefined ||
    order.cap === undefined ||
    order.tailCap !== undefined ||
    order.bys === undefined ||
    order.bys.length === 0 ||
    !order.bys.every((by: By) => orderableBy(by, graph)) ||
    (take !== undefined && (take.scope === 'local' || !bare(take, ['n', 'scope']))) ||
    read?.kind !== 'values' ||
    read.keys.length !== 1 ||
    !bare(read, ['keys']) ||
    extra.length > 0
  ) {
    return undefined;
  }

  const cap = take === undefined ? order.cap : Math.min(order.cap, take.n);
  const collector = topByBysCollector<Vertex>(
    order.bys,
    { desc: order.desc === true, cap },
    graph,
    ctx,
  );

  scanCollector = collector;

  try {
    if (head.label === undefined) {
      graph.verticesById.forEach(visit);
    } else {
      graph.verticesByLabel.get(head.label)?.forEach(visit);
    }
  } finally {
    scanCollector = undefined;
  }

  const kept = collector.finish();
  const [key] = read.keys;
  const out: unknown[] = [];

  for (const v of kept) {
    if (hop === undefined) {
      if (key in v.properties) {
        out.push(v.properties[key]);
      }

      continue;
    }

    // The generic hop's own edges, in its order, and its far end (`traverseToVertex` reads both the same way).
    for (const edge of adjacentEdges(hop.kind, graph, v, hop.labels)) {
      const far = otherEndpoint(hop.kind, edge, v);

      if (key in far.properties) {
        out.push(far.properties[key]);
      }
    }
  }

  vertexOrderPageRuns += 1;

  return out;
};
