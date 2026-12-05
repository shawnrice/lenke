/**
 * Item 3265: `V()[.hasLabel(L)]<vertex hops>.outE|inE|bothE(T).has(k, p)….[inV|outV|otherV].count()` as a walk-weighted
 * count: Σ over the vertices reached by the hops of walks(v) · #{v's adjacent edges passing every `has`}. The trailing
 * edge-to-vertex step, when present, maps each edge to exactly one vertex, so it changes no count.
 * `out().outE().has(w, gt(3)).count()` ran per traverser (4656 ms at 200,000 vertices / fanout 8).
 *
 * THE EDGES are tallied in one scan with the step's iterator's rules (see the scan below): an edge carrying two named
 * labels is one result, and a self-loop under `bothE` is two. THE TESTS are each `has` step's own predicate (`specializePredicate`
 * or `matches`) on the edge's property, as `hasStep` applies them. A count is order-free; the total is checked safe.
 * Each reached vertex is visited once, however many walks reach it.
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
import { matches, specializePredicate } from '../predicates.js';
import { hopsOf, walkWeights } from './element-group-count.js';
import { bare, headOf } from './walk-count-reduce.js';

type DenseWeights = (
  graph: Graph,
  label: string | undefined,
  hops: NonNullable<ReturnType<typeof hopsOf>>,
) => { vtx: readonly Vertex[]; ways: Float64Array } | undefined;

const EDGE_HOPS = new Set(['outE', 'inE', 'bothE']);

const ENDPOINTS = new Set(['inV', 'outV', 'otherV']);

/**
 * An edge-filter step as a test on the edge, with the vertex gates' own rules (item 3155's `vertexGateOf`): `has(k, p)`
 * tests `props[k]` with the step's predicate, `has(k)` / `hasKey` tests `k in props`, `hasNot` its absence.
 */
export const edgeTestOf = (step: Step): ((e: Edge) => boolean) | undefined => {
  if (step.kind === 'has' && bare(step, ['key', 'pred'])) {
    const { key, pred } = step;
    const test = specializePredicate(pred) ?? ((x: unknown): boolean => matches(pred, x));

    return (e) => test(e.properties[key]);
  }

  if (step.kind === 'hasKey' && bare(step, ['keys'])) {
    const { keys } = step;

    return (e) => keys.some((k) => k in e.properties);
  }

  if (step.kind === 'hasNot' && bare(step, ['keys'])) {
    const { keys } = step;

    return (e) => keys.every((k) => !(k in e.properties));
  }

  return undefined;
};

export const edgeFilterWalkCount = (
  plan: Plan,
  graph: Graph,
  denseWeights: DenseWeights,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const count = steps.at(-1);

  if (head === undefined || count?.kind !== 'count' || !bare(count)) {
    return undefined;
  }

  const at = steps.findIndex((s, i) => i >= head.next && EDGE_HOPS.has(s.kind));
  const edge = steps[at];

  if (
    at < 0 ||
    (edge.kind !== 'outE' && edge.kind !== 'inE' && edge.kind !== 'bothE') ||
    !bare(edge, ['labels'])
  ) {
    return undefined;
  }

  let tail = steps.slice(at + 1, -1);
  const last = tail.at(-1);

  if (last !== undefined && ENDPOINTS.has(last.kind) && bare(last)) {
    tail = tail.slice(0, -1);
  }

  const tests = tail.map(edgeTestOf);

  if (tail.length === 0 || !tests.every((x) => x !== undefined)) {
    return undefined;
  }

  // ZERO hops declines: `V().outE().has(…).count()` has its own rung (47 ms), which this one would pre-empt (229).
  const hops = at === head.next ? undefined : hopsOf(plan, head.next, at);

  if (hops === undefined || hops.length === 0) {
    return undefined;
  }

  const { kind, labels } = edge;
  /*
   * ONE SCAN OF THE EDGES, tallying each passing edge at the end(s) its step reads from: `outE` at `from`, `inE` at `to`,
   * `bothE` at both (so a self-loop counts twice, as `bothE`'s out-then-in iterator yields it twice). An edge passes the
   * label filter when it carries ANY named label, once however many it carries (the iterator's dedupe). The per-vertex
   * `adjacentEdges` generator read 241 ms; `E().has(w, gt(3)).count()` over every edge reads ~64.
   */
  const tally = new Map<Vertex, number>();
  const bump = (v: Vertex): void => {
    tally.set(v, (tally.get(v) ?? 0) + 1);
  };

  for (const e of graph.edges) {
    if (labels.length > 0 && !labels.some((l) => e.labelSet.has(l))) {
      continue;
    }

    if (!(tests as ((e: Edge) => boolean)[]).every((t) => t(e))) {
      continue;
    }

    if (kind !== 'inE') {
      bump(e.from);
    }

    if (kind !== 'outE') {
      bump(e.to);
    }
  }

  const per = (v: Vertex): number => tally.get(v) ?? 0;
  const dense = denseWeights(graph, head.label, hops);
  let total = 0;

  if (dense === undefined) {
    for (const [v, w] of walkWeights(graph, head.label, hops)) {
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
