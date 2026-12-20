/**
 * Item 3290: `V()[.hasLabel(L)]<vertex hops>.local(<one vertex hop>.limit(n)).count()` as Σ over the reached vertices
 * of walks(v) · min(n, degree(v)). `local` runs its body per traverser, and `limit(n)` keeps the first `n` of that
 * traverser's hop results, so each traverser contributes `min(n, degree)` — parallel edges count, as they yield. The
 * degree is item 2989's `vertexDegreeOf` (with item 2987's multi-type guard). `n = 1` is item 3259's `where` rewrite,
 * which runs first; this takes any `n >= 0`. `out().local(out().limit(2)).count()` read 2333 ms (200,000 vertices /
 * fanout 8), running the body per traverser.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { hopsOf, startGatesOf, walkWeights } from '../aggregate/element-group-count.js';
import { bare, headOf } from '../aggregate/walk-count-reduce.js';
import { vertexDegreeOf } from '../runtime.js';

type DenseWeights = (
  graph: Graph,
  label: string | undefined,
  hops: NonNullable<ReturnType<typeof hopsOf>>,
  gates?: undefined,
  startTest?: (v: Vertex) => boolean,
) => { vtx: readonly Vertex[]; ways: Float64Array } | undefined;

const COUNT: Step = { kind: 'count' };

export const localLimitCountWalk = (
  plan: Plan,
  graph: Graph,
  denseWeights: DenseWeights,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const local = steps.at(-2);
  const count = steps.at(-1);

  if (
    head === undefined ||
    plan.readsPath ||
    local?.kind !== 'local' ||
    !bare(local, ['plan', 'memo']) ||
    count?.kind !== 'count' ||
    !bare(count)
  ) {
    return undefined;
  }

  const [hop, take, ...extra] = local.plan.steps;

  if (
    take?.kind !== 'take' ||
    !bare(take, ['n']) ||
    extra.length !== 0 ||
    !Number.isSafeInteger(take.n) ||
    take.n < 0
  ) {
    return undefined;
  }

  const degree = vertexDegreeOf({ ...local.plan, steps: [hop, COUNT] }, graph);
  const at = steps.length - 2;
  // Item 3386: vertex GATES on the starts (item 3377's `startGatesOf`, declining an index-seekable one).
  const start = startGatesOf(plan, head.next, graph);
  const hops = start === undefined || at === start.from ? undefined : hopsOf(plan, start.from, at);
  const startTest = start?.startTest;

  if (degree === undefined || hops === undefined || hops.length === 0) {
    return undefined;
  }

  const cap = take.n;
  const per = (v: Vertex): number => Math.min(cap, degree(v) ?? Number.NaN);
  const dense = denseWeights(graph, head.label, hops, undefined, startTest);
  let total = 0;

  if (dense === undefined) {
    for (const [v, w] of walkWeights(graph, head.label, hops, startTest)) {
      total += w * per(v);
    }
  } else {
    const { vtx, ways } = dense;

    for (let slot = 0; slot < vtx.length; slot += 1) {
      if (ways[slot] !== 0) {
        total += ways[slot] * per(vtx[slot]);
      }
    }
  }

  return Number.isSafeInteger(total) ? [total] : undefined;
};
