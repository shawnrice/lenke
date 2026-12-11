/**
 * Item 3702 (owner ruling 2026-12-09, reopening item 1466 NARROWLY): a TWO-hop `simplePath()` / `cyclicPath()` under a
 * bare `count()`, counted in closed form instead of materializing a path per traverser.
 *
 * `V()[.hasLabel(L)].<h1>.<h2>.simplePath().count()`, each hop a directed `out` / `in` with at most one edge type. A
 * two-hop walk `a -> b -> c` is simple exactly when `a`, `b` and `c` are pairwise distinct, so per first-hop edge
 * `a -> b` with `b != a` the simple continuations are b's second-hop edges minus those landing back on `a` and minus
 * b's second-hop self-loops (the two exclusions are disjoint because `a != b`). `cyclicPath()` is the complement: every
 * two-hop walk minus the simple ones. Parallel edges count once each, as the walk counts them.
 *
 * Census AP7 `hasLabel(Q).out().out().simplePath().count()` read 1,430 ms and 23.7M objects. Item 1466 had declined
 * a fused path-predicate WALK because edits to the hop-walk files perturb unrelated rows; this rung lives in its own
 * file, answers the whole plan from `wholePlanShortcut`, and touches no walk. An untyped hop over a graph with a
 * MULTI-typed edge declines: such an edge sits in two buckets, and the unlabelled walk counts it once (item 2987).
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
import { bare } from './vertex-gate.js';

type Hop = { out: boolean; label: string | undefined };

const hopOf = (step: Step | undefined): Hop | undefined => {
  if (
    (step?.kind !== 'out' && step?.kind !== 'in') ||
    !bare(step, ['labels']) ||
    step.labels.length > 1
  ) {
    return undefined;
  }

  return { out: step.kind === 'out', label: step.labels[0] };
};

/** The edges a hop leaves `v` by (`adjFrom` for `out`, `adjTo` for `in`), one bucket or all of them. */
const edgesOf = function* (v: Vertex, hop: Hop): Iterable<Edge> {
  const buckets = hop.out ? v.adjFrom : v.adjTo;

  if (buckets === undefined) {
    return;
  }

  if (hop.label !== undefined) {
    yield* buckets.get(hop.label) ?? [];

    return;
  }

  for (const bucket of buckets.values()) {
    yield* bucket;
  }
};

const degreeOf = (v: Vertex, hop: Hop): number => {
  const buckets = hop.out ? v.adjFrom : v.adjTo;

  if (buckets === undefined) {
    return 0;
  }

  if (hop.label !== undefined) {
    return buckets.get(hop.label)?.size ?? 0;
  }

  let n = 0;

  for (const bucket of buckets.values()) {
    n += bucket.size;
  }

  return n;
};

/** The far end of `e` taken from `v` by `hop`. */
const farOf = (e: Edge, hop: Hop): Vertex => (hop.out ? e.to : e.from);

export const twoHopPathCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const [source, head] = steps;
  const labelled = head?.kind === 'hasLabel';
  const at = labelled ? 2 : 1;

  if (
    steps.length !== at + 4 ||
    source.kind !== 'V' ||
    !bare(source) ||
    (labelled && (head.kind !== 'hasLabel' || !bare(head, ['labels']) || head.labels.length !== 1))
  ) {
    return undefined;
  }

  const h1 = hopOf(steps[at]);
  const h2 = hopOf(steps[at + 1]);
  const test = steps[at + 2];
  const last = steps[at + 3];

  if (
    h1 === undefined ||
    h2 === undefined ||
    (test.kind !== 'simplePath' && test.kind !== 'cyclicPath') ||
    !bare(test) ||
    last.kind !== 'count' ||
    !bare(last)
  ) {
    return undefined;
  }

  if ((h1.label === undefined || h2.label === undefined) && graph.multiTypeEdgeCount !== 0) {
    return undefined;
  }

  const starts: Iterable<Vertex> = labelled
    ? (graph.verticesByLabel.get((head as { labels: readonly string[] }).labels[0]) ?? [])
    : graph.verticesById.values();
  // b's second-hop self-loops, memoized per vertex: a vertex is reached as a middle many times.
  const loops = new Map<Vertex, number>();
  const loopsOf = (b: Vertex): number => {
    let n = loops.get(b);

    if (n === undefined) {
      n = 0;

      for (const e of edgesOf(b, h2)) {
        if (e.from === e.to) {
          n += 1;
        }
      }

      loops.set(b, n);
    }

    return n;
  };
  // Per start `a`: how many second-hop edges from each middle `b` land back on `a`. Those are the edges leaving `a`
  // AGAINST the second hop's direction, whose far end is `b`. One map, cleared per start.
  const back = new Map<Vertex, number>();
  const reverse: Hop = { out: !h2.out, label: h2.label };
  let total = 0;
  let simple = 0;

  for (const a of starts) {
    back.clear();

    for (const e of edgesOf(a, reverse)) {
      const b = farOf(e, reverse);

      back.set(b, (back.get(b) ?? 0) + 1);
    }

    for (const e of edgesOf(a, h1)) {
      const b = farOf(e, h1);
      const d = degreeOf(b, h2);

      total += d;

      if (b !== a) {
        simple += d - (back.get(b) ?? 0) - loopsOf(b);
      }
    }
  }

  return [test.kind === 'simplePath' ? simple : total - simple];
};
