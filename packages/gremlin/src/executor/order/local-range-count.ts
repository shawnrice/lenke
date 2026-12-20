/**
 * Item 2995: `V()[.hasLabel(L)].local(<one hop>.range(a, b)).count()` — `limit(n)` is `range(0, n)` — per start, the
 * local slice keeps `clamp(degree − a, 0, b − a)` of its neighbours (open-ended `b < 0`: `max(degree − a, 0)`), so the
 * count is that sum over the starts, each degree read from the adjacency buckets (item 2989's `vertexDegreeOf`, with
 * its multi-type guard). `local(out('E').limit(2)).count()` over 50,000 vertices was 29 ms, one sub-traversal per
 * vertex. Declined: a local (`Scope.local`) range, a non-bare hop, and anything after the `count()`.
 */
import type { Graph } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { bare, headOf } from '../aggregate/walk-count-reduce.js';
import { vertexDegreeOf } from '../runtime.js';

/** A GLOBAL `take(n)` / `range(a, b)` as `{start, end}` (`end < 0` is open), or `undefined`. */
const sliceBounds = (slice: Step): { start: number; end: number } | undefined => {
  if (slice.kind === 'take' && slice.scope !== 'local' && slice.n >= 0) {
    return { start: 0, end: slice.n };
  }

  if (
    slice.kind !== 'range' ||
    slice.scope === 'local' ||
    slice.start < 0 ||
    (slice.end >= 0 && slice.end < slice.start)
  ) {
    return undefined;
  }

  return { start: slice.start, end: slice.end };
};

/** `local(<hop>.range(a, b))`'s hop and slice, or `undefined`. */
const localSliceOf = (step: Step): { hop: Plan; start: number; end: number } | undefined => {
  if (step.kind !== 'local' || step.plan.steps.length !== 2) {
    return undefined;
  }

  const [hop, slice] = step.plan.steps;

  if ((hop.kind !== 'out' && hop.kind !== 'in' && hop.kind !== 'both') || !bare(hop, ['labels'])) {
    return undefined;
  }

  // `limit(n)` arrives as `take` (the plan builder's own step), `range(a, b)` as `range`.
  const bounds = sliceBounds(slice);

  return bounds === undefined
    ? undefined
    : { hop: { ...step.plan, steps: [hop, { kind: 'count' }] }, ...bounds };
};

export const localRangeCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined || steps.length !== head.next + 2) {
    return undefined;
  }

  const slice = localSliceOf(steps[head.next]);
  const tail = steps[head.next + 1];

  if (slice === undefined || tail.kind !== 'count' || tail.scope === 'local') {
    return undefined;
  }

  const degree = vertexDegreeOf(slice.hop, graph);

  if (degree === undefined) {
    return undefined;
  }

  const { start, end } = slice;
  const width = end < 0 ? Infinity : end - start;
  let total = 0;

  // Item 3674 (item 3673's finding): the id map's own iterator, not the `graph.vertices` view, whose `for…of` goes
  // through the generic protocol and, with a calling body, built an iterator result per start (~200k a run).
  for (const v of head.label === undefined
    ? graph.verticesById.values()
    : (graph.verticesByLabel.get(head.label) ?? [])) {
    total += Math.min(Math.max(degree(v)! - start, 0), width);
  }

  return [total];
};
