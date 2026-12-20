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

import type { Plan, Step } from '../../ast.js';
import { matches, specializePredicate } from '../../predicates.js';
import { hopsOf, startGatesOf, walkWeights } from '../aggregate/element-group-count.js';
import { bare, headOf } from '../aggregate/walk-count-reduce.js';
import { allPass, hasSomeKey } from '../all-pass.js';
import { hasAnyLabel } from '../label-any.js';
import { adjacentEdges } from '../movement.js';
import { edgeFlatFor } from './edge-flat.js';
import { seenBefore } from './second-ask.js';

type DenseWeights = (
  graph: Graph,
  label: string | undefined,
  hops: NonNullable<ReturnType<typeof hopsOf>>,
  gates?: undefined,
  startTest?: (v: Vertex) => boolean,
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

    return (e) => hasSomeKey(e.properties, keys);
  }

  if (step.kind === 'hasNot' && bare(step, ['keys'])) {
    const { keys } = step;

    return (e) => !hasSomeKey(e.properties, keys);
  }

  return undefined;
};

/**
 * The steps between the edge hop and the count: `has`-style edge tests, then an optional bare move step (`inV` /
 * `outV` / `otherV`), then (item 3333) an optional bare `dedup()`, which needs the move. `undefined` for anything else.
 */
const edgeTailOf = (
  steps: readonly Step[],
): { tests: ((e: Edge) => boolean)[]; move: string | undefined; dedup: boolean } | undefined => {
  let tail = steps;
  const lastOfTail = tail.at(-1);
  const dedup = lastOfTail?.kind === 'dedupe' && bare(lastOfTail);

  if (dedup) {
    tail = tail.slice(0, -1);
  }

  const last = tail.at(-1);
  const move = last !== undefined && ENDPOINTS.has(last.kind) && bare(last) ? last.kind : undefined;

  if (move !== undefined) {
    tail = tail.slice(0, -1);
  }

  const tests = tail.map(edgeTestOf);

  if (tail.length === 0 || (dedup && move === undefined)) {
    return undefined;
  }

  return tests.every((x) => x !== undefined) ? { tests, move, dedup } : undefined;
};

let flatEdgeCounts = 0;

/** How many edge-filter counts read the flat edge array (item 3609): a test's evidence of the route. */
export const flatEdgeCountsForTest = (): number => flatEdgeCounts;

/**
 * Item 3333: `V()[.hasLabel(L)].outE|inE|bothE(T).has(…)….[inV|outV|otherV][.dedup()].count()` with NO vertex hop
 * before the edge step, over the start vertices' own adjacency (`adjacentEdges`, the edge step's iterator: an edge with
 * two named labels is one result, a `bothE` self-loop two). Without `distinctBy` it counts the passing edges; with it,
 * the DISTINCT vertices the move step reaches. `hasLabel(Q).outE(E).has(w, gt(2)).inV().dedup().count()` ran per
 * traverser: 187 ms at 200,000 vertices / fanout 8 (the plain labelled count 137, against 44 unlabelled).
 */
const startEdgeCount = (
  graph: Graph,
  label: string | undefined,
  edge: { readonly kind: 'outE' | 'inE' | 'bothE'; readonly labels: readonly string[] },
  tests: readonly ((e: Edge) => boolean)[],
  distinctBy: string | undefined,
  startTest: ((v: Vertex) => boolean) | undefined,
): unknown[] => {
  const starts: Iterable<Vertex> =
    label === undefined ? graph.verticesById.values() : (graph.verticesByLabel.get(label) ?? []);
  const seen = distinctBy === undefined ? undefined : new Set<Vertex>();
  let total = 0;

  // ONE named label on a directed edge step reads the vertex's own typed bucket, where each edge sits once: 32 ms over the
  // Q starts' 533k edges against `adjacentEdges`' 86 (its generator alone 34). `bothE` (a self-loop is two) and several
  // or no labels (an edge with two named labels is one) keep the step's own iterator. A missing box means NO edges that
  // way (the vertex getter caches only a box that exists), so an empty bucket is the right answer.
  const only = edge.kind !== 'bothE' && edge.labels.length === 1 ? edge.labels[0] : undefined;
  const direct = only !== undefined;

  // Item 3608: the typed bucket is walked with `forEach` and ONE visitor, not `for…of`: an iterator per start vertex
  // (census BF1 `outE(E).has(w, 2).inV().dedup().count()`: 200,000 `Set Iterator`s a run).
  let from: Vertex | undefined;
  const visit = (e: Edge): void => {
    if (!allPass(tests, e)) {
      return;
    }

    if (seen === undefined || distinctBy === undefined) {
      total += 1;
    } else {
      seen.add(endpointOf(distinctBy, e, from!));
    }
  };

  // Item 3609: every vertex's OUT edges of one type, ungated, read from the type's cached FLAT edge array (item 3591's
  // read, behind item 2016's second-ask policy in the shared `'e'` namespace, so a one-shot query never builds it). A
  // count and a distinct-endpoint set are order-free, and an out-edge's start is its `from`. Not `inE`: its flat array
  // measured SLOWER than the bucket walk (item 3591).
  if (
    direct &&
    edge.kind === 'outE' &&
    label === undefined &&
    startTest === undefined &&
    seenBefore(graph, true, only, 'e')
  ) {
    const flat = edgeFlatFor(graph, true, only);

    flatEdgeCounts += 1;

    // eslint-disable-next-line prefer-for-of -- a calling body: `for…of` would materialize `{ value, done }` per edge
    for (let i = 0; i < flat.length; i += 1) {
      const e = flat[i];

      ({ from } = e);
      visit(e);
    }

    return [seen === undefined ? total : seen.size];
  }

  for (const v of starts) {
    if (startTest !== undefined && !startTest(v)) {
      continue;
    }

    const bucket =
      only === undefined ? undefined : (edge.kind === 'outE' ? v.adjFrom : v.adjTo)?.get(only);

    if (direct) {
      from = v;
      bucket?.forEach(visit);
      continue;
    }

    for (const e of adjacentEdges(edge.kind, graph, v, edge.labels)) {
      // Item 3567: a loop, not `tests.every((t) => t(e))`, which made an arrow and its scope per EDGE (BD2: 1.13M objects).
      if (!allPass(tests, e)) {
        continue;
      }

      if (seen === undefined || distinctBy === undefined) {
        total += 1;
      } else {
        seen.add(endpointOf(distinctBy, e, v));
      }
    }
  }

  return [seen === undefined ? total : seen.size];
};

/** The vertex a move step takes an edge to, from the vertex `v` it was reached from. */
const endpointOf = (move: string, e: Edge, v: Vertex): Vertex => {
  if (move === 'inV') {
    return e.to;
  }

  if (move === 'outV') {
    return e.from;
  }

  return e.from === v ? e.to : e.from;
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

  const parsed = edgeTailOf(steps.slice(at + 1, -1));

  if (parsed === undefined) {
    return undefined;
  }

  const { tests, move, dedup } = parsed;
  // Item 3381: vertex GATES on the starts (between the head and the first hop), unless an index can seek one (items
  // 3374-3377). `hasLabel(Q).has(k, lt(50)).out(E).outE(E).has(w, 3).count()` ran per traverser: 728 ms at 200,000
  // vertices / fanout 8, against the ungated 77.
  const start = startGatesOf(plan, head.next, graph);

  if (start === undefined) {
    return undefined;
  }

  const { from, startTest } = start;

  // ZERO hops: an UNLABELLED plain `V().outE().has(…).count()` keeps its own rung (47 ms), which the per-start walk
  // would pre-empt (229). Item 3333: a LABELLED start, or a `dedup()`, takes `startEdgeCount`; item 3381: start gates too.
  if (at === from) {
    return head.label === undefined && !dedup && startTest === undefined
      ? undefined
      : startEdgeCount(graph, head.label, edge, tests, dedup ? move : undefined, startTest);
  }

  const hops = hopsOf(plan, from, at);

  if (hops === undefined || hops.length === 0 || dedup) {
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

  // Item 3642: `forEach` over the id map, not `for (const e of graph.edges)`: that getter's fresh iterator, with a calling
  // body, built a `{ value, done }` per EDGE (census W16 `out().outE().has(w, gt(3)).count()`: 1.6M objects). The same
  // edges; the tally is a count, so the visit order is free.
  graph.edgesById.forEach((e) => {
    if (labels.length > 0 && !hasAnyLabel(e.labelSet, labels)) {
      return;
    }

    if (!allPass(tests as ((e: Edge) => boolean)[], e)) {
      return;
    }

    if (kind !== 'inE') {
      bump(e.from);
    }

    if (kind !== 'outE') {
      bump(e.to);
    }
  });

  const per = (v: Vertex): number => tally.get(v) ?? 0;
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
