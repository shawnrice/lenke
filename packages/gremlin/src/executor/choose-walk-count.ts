/**
 * Item 3082: `V()[.hasLabel(L)].<vertex hops>.choose(<has…>, <vertex hops>[, <vertex hops>]).count()` from walk counts.
 *
 * `choose(test, A, B)` sends each traverser through `A` when `test` yields anything and through `B` otherwise (an
 * ABSENT `B` passes it through unchanged, one result). A `has…` test yields the vertex or nothing, so per reached vertex
 * `v` the traverser emits `W_A(v)` or `W_B(v)` results: the walks of that branch's hops from `v` (item 3080's
 * `suffixWalkCounts`; an empty branch is 1). The prefix reaches `v` along `C(v)` walks (item 3029's dense weights,
 * else the walk map), so the count is `Σ C(v) · (test(v) ? W_A(v) : W_B(v))`, exact in integers and declined past 2^53.
 *
 * The test is applied as item 3066's `filteredCountOf` applies a `has` (`specializePredicate`, else `matches`, on the
 * vertex's value for the key, a missing key passing `undefined`), which its tests hold equal to the `has` step. Declined:
 * any other test or branch step, a graph whose branch tables decline (multi-type edges), and anything after the count.
 * `out().choose(has(k, 1), out(), in()).count()` read 3,013 ms at 200,000 vertices / fanout 8.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
import { matches, specializePredicate } from '../predicates.js';
import { denseWeights } from './degree-where-count.js';
import { walkWeights } from './element-group-count.js';
import { suffixWalkCounts, type VertexHop } from './suffix-walk-counts.js';
import { bare, headOf } from './walk-count-reduce.js';

/** The bare vertex hops of `steps` (possibly none), or `undefined` if any step is something else. */
const vertexHops = (steps: readonly Step[]): VertexHop[] | undefined => {
  const hops: VertexHop[] = [];

  for (const s of steps) {
    if ((s.kind !== 'out' && s.kind !== 'in' && s.kind !== 'both') || !bare(s, ['labels'])) {
      return undefined;
    }

    hops.push({ kind: s.kind, labels: s.labels });
  }

  return hops;
};

/** A `has(k, p)…` test as one per-vertex predicate, or `undefined` for any other test step. */
const testOf = (steps: readonly Step[]): ((v: Vertex) => boolean) | undefined => {
  if (steps.length === 0) {
    return undefined;
  }

  const checks: { key: string; test: (x: unknown) => boolean }[] = [];

  for (const s of steps) {
    if (s.kind !== 'has') {
      return undefined;
    }

    const { pred } = s;

    checks.push({ key: s.key, test: specializePredicate(pred) ?? ((x) => matches(pred, x)) });
  }

  return (v) => {
    const props = v.properties;

    return checks.every(({ key, test }) => test(props[key]));
  };
};

/** Per-vertex branch walk counts: a constant 1 for an empty branch, else the suffix counts (or `undefined`). */
const branchOf = (
  graph: Graph,
  hops: readonly VertexHop[],
): ((v: Vertex) => number | undefined) | undefined => {
  if (hops.length === 0) {
    return () => 1;
  }

  const counts = suffixWalkCounts(graph, hops);

  if (counts === undefined) {
    return undefined;
  }

  const { slotOf, walks } = counts;

  return (v) => {
    const slot = slotOf.get(v);

    return slot === undefined ? undefined : walks[slot];
  };
};

const prefixWeights = (
  graph: Graph,
  label: string | undefined,
  hops: readonly VertexHop[],
): Iterable<readonly [Vertex, number]> => {
  if (hops.length === 0) {
    return [
      ...(label === undefined ? graph.vertices : (graph.verticesByLabel.get(label) ?? [])),
    ].map((v) => [v, 1] as const);
  }

  const dense = denseWeights(graph, label, hops);

  if (dense === undefined) {
    return walkWeights(graph, label, hops);
  }

  const out: (readonly [Vertex, number])[] = [];

  for (let slot = 0; slot < dense.vtx.length; slot += 1) {
    if (dense.ways[slot] !== 0) {
      out.push([dense.vtx[slot], dense.ways[slot]]);
    }
  }

  return out;
};

export const chooseWalkCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const at = steps.findIndex((s) => s.kind === 'choose');
  const choose = steps[at];
  const last = steps.at(-1);

  if (
    head === undefined ||
    choose?.kind !== 'choose' ||
    at !== steps.length - 2 ||
    last?.kind !== 'count' ||
    !bare(last)
  ) {
    return undefined;
  }

  const prefix = vertexHops(steps.slice(head.next, at));
  const test = testOf(choose.test.steps);
  const thenHops = vertexHops(choose.thenPlan.steps);
  const elseHops = choose.elsePlan === undefined ? [] : vertexHops(choose.elsePlan.steps);

  if (
    prefix === undefined ||
    test === undefined ||
    thenHops === undefined ||
    elseHops === undefined
  ) {
    return undefined;
  }

  const yes = branchOf(graph, thenHops);
  const no = branchOf(graph, elseHops);

  if (yes === undefined || no === undefined) {
    return undefined;
  }

  let total = 0;

  for (const [v, ways] of prefixWeights(graph, head.label, prefix)) {
    const w = test(v) ? yes(v) : no(v);

    if (w === undefined) {
      return undefined;
    }

    total += ways * w;
  }

  return Number.isSafeInteger(total) ? [total] : undefined;
};
