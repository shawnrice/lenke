/**
 * Item 3625: `V()[.hasLabel(L)][<start gates>]<vertex hops>.local(<one vertex hop>.count()).max|min()` from the
 * reached vertices' DEGREES, with no traverser per vertex. `local(<hop>.count())` over a vertex is its degree (item
 * 2989's `vertexDegreeOf`, with item 2987's multi-type guard), and `count()` always emits, so every reached traverser
 * contributes exactly one integer. `max` / `min` over integers need only WHICH vertices are reached (a degree is never
 * `-0`, so the first-seen tie-break is unobservable). `sum` is not taken here: an earlier rung already answers it.
 * Census M3 `V().local(out(E).count()).max()` read 26-29 ms and 600-900k objects running `localStep`'s traverser per
 * vertex.
 *
 * Nothing reached declines (the pipeline answers an empty reduction its own way).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../../ast.js';
import { localLimitCountWalk } from '../order/local-limit-count-walk.js';
import { vertexDegreeOf } from '../runtime.js';
import { hopsOf, startGatesOf, walkWeights } from './element-group-count.js';
import { bare, headOf } from './walk-count-reduce.js';

type DenseWeights = (
  graph: Graph,
  label: string | undefined,
  hops: NonNullable<ReturnType<typeof hopsOf>>,
  gates?: undefined,
  startTest?: (v: Vertex) => boolean,
) => { vtx: readonly Vertex[]; ways: Float64Array } | undefined;

let localDegreeRuns = 0;

/** How many plans this rung answered: a test's evidence of the route. */
export const localDegreeRunsForTest = (): number => localDegreeRuns;

/*
 * The zero-hop visitor's state, set per call and read synchronously by `forEach` (a calling `for…of` over the vertex
 * views materializes a `{ value, done }` per vertex, item 3615).
 */
let scanDegree: (v: unknown) => number | undefined = () => undefined;
let scanTest: ((v: Vertex) => boolean) | undefined;
let scanReached = 0;
let scanMax = Number.NEGATIVE_INFINITY;
let scanMin = Number.POSITIVE_INFINITY;

const fold = (d: number): void => {
  scanReached += 1;

  if (d > scanMax) {
    scanMax = d;
  }

  if (d < scanMin) {
    scanMin = d;
  }
};

const visitStart = (v: Vertex): void => {
  if (scanTest === undefined || scanTest(v)) {
    fold(scanDegree(v) ?? Number.NaN);
  }
};

export const localDegreeReduce = (
  plan: Plan,
  graph: Graph,
  denseWeights: DenseWeights,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const local = steps.at(-2);
  const last = steps.at(-1);

  if (
    head === undefined ||
    plan.readsPath ||
    local?.kind !== 'local' ||
    !bare(local, ['plan', 'memo']) ||
    (last?.kind !== 'max' && last?.kind !== 'min') ||
    !bare(last)
  ) {
    return undefined;
  }

  const degree = vertexDegreeOf(local.plan, graph);
  const at = steps.length - 2;
  // Vertex GATES on the starts (item 3377's `startGatesOf`, declining an index-seekable one).
  const start = startGatesOf(plan, head.next, graph);

  if (degree === undefined || start === undefined) {
    return undefined;
  }

  const hops = at === start.from ? [] : hopsOf(plan, start.from, at);

  if (hops === undefined) {
    return undefined;
  }

  scanDegree = degree;
  scanTest = start.startTest;
  scanReached = 0;
  scanMax = Number.NEGATIVE_INFINITY;
  scanMin = Number.POSITIVE_INFINITY;

  if (hops.length === 0) {
    if (head.label === undefined) {
      graph.verticesById.forEach(visitStart);
    } else {
      graph.verticesByLabel.get(head.label)?.forEach(visitStart);
    }
  } else {
    const dense = denseWeights(graph, head.label, hops, undefined, start.startTest);

    if (dense === undefined) {
      for (const v of walkWeights(graph, head.label, hops, start.startTest).keys()) {
        fold(degree(v) ?? Number.NaN);
      }
    } else {
      const { vtx, ways } = dense;

      for (let slot = 0; slot < vtx.length; slot += 1) {
        if (ways[slot] !== 0) {
          fold(degree(vtx[slot]) ?? Number.NaN);
        }
      }
    }
  }

  scanTest = undefined;

  if (scanReached === 0) {
    return undefined;
  }

  const answer = last.kind === 'max' ? scanMax : scanMin;

  if (!Number.isSafeInteger(answer)) {
    return undefined;
  }

  localDegreeRuns += 1;

  return [answer];
};

/**
 * The two `local(<hop>…)` walk rungs as one entry, for `degreeWhereCount`'s complexity gate: item 3290's
 * `local(<hop>.limit(n)).count()`, then this item's degree reduce.
 */
export const localDegreeRungs = (
  plan: Plan,
  graph: Graph,
  denseWeights: DenseWeights,
): unknown[] | undefined =>
  localLimitCountWalk(plan, graph, denseWeights) ?? localDegreeReduce(plan, graph, denseWeights);
