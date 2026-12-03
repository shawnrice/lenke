/**
 * Item 3011: `V()[.hasLabel(L)].<vertex hop>…<vertex hop>.groupCount()` — a histogram keyed by the REACHED VERTEX
 * itself (no `by`) — from per-level walk weights, without a traverser per walk.
 *
 * THE WEIGHT. Level `i + 1` maps each vertex to the number of walks reaching it: for each `(u, w)` at level `i`, every
 * edge the hop step itself would take from `u` (`adjacentEdges`, the same iterator `traverseToVertex` walks, so a
 * self-loop under `both` or a multi-type edge counts exactly as it does there) adds `w` at its other endpoint.
 *
 * THE ORDER, which is part of the answer: a groupCount Map iterates in FIRST-SEEN order. The generic pipeline is
 * depth-first, so the first time a level-`i + 1` vertex appears is inside the first expansion that reaches it. A
 * level-`i` vertex reached AGAIN expands to the identical sequence, so it can introduce nothing new; expanding each
 * DISTINCT level-`i` vertex once, in ITS first-seen order, therefore meets the level-`i + 1` vertices in the generic
 * order. By induction from the starts (scanned in candidate order, each once), each level `Map`'s insertion order is
 * the generic first-seen order, and the tally (`tallyWeightedGroupCount`, groupCount's own rules) keeps it.
 *
 * Declined: a `by`, a side-effect `groupCount('x')`, edge hops, any other step.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../ast.js';
import { adjacentEdges, otherEndpoint } from './movement.js';
import { tallyWeightedGroupCount } from './projection.js';
import { bare, headOf } from './walk-count-reduce.js';

type VertexHop = { readonly kind: 'out' | 'in' | 'both'; readonly labels: readonly string[] };

/** The bare vertex hops at `steps[from, to)`, or `undefined` if any step there is something else. */
export const hopsOf = (
  plan: Plan,
  from: number,
  to = plan.steps.length - 1,
): readonly VertexHop[] | undefined => {
  const { steps } = plan;
  const hops: VertexHop[] = [];

  for (let i = from; i < to; i += 1) {
    const step = steps[i];

    if (
      (step.kind !== 'out' && step.kind !== 'in' && step.kind !== 'both') ||
      !bare(step, ['labels'])
    ) {
      return undefined;
    }

    hops.push({ kind: step.kind, labels: step.labels });
  }

  return hops.length === 0 ? undefined : hops;
};

/**
 * Per reached vertex, the number of walks of `hops` from the candidate starts reaching it, in the generic first-seen
 * order (the header's induction). Shared with item 3016's degree-filtered count.
 */
export const walkWeights = (
  graph: Graph,
  label: string | undefined,
  hops: readonly VertexHop[],
): Map<Vertex, number> => {
  let level = new Map<Vertex, number>();

  for (const v of label === undefined ? graph.vertices : (graph.verticesByLabel.get(label) ?? [])) {
    level.set(v, 1);
  }

  for (const { kind, labels } of hops) {
    const next = new Map<Vertex, number>();

    for (const [u, w] of level) {
      for (const e of adjacentEdges(kind, graph, u, labels)) {
        const z = otherEndpoint(kind, e, u);

        next.set(z, (next.get(z) ?? 0) + w);
      }
    }

    level = next;
  }

  return level;
};

export const elementGroupCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const head = headOf(plan.steps);
  const last = plan.steps[plan.steps.length - 1];

  if (
    head === undefined ||
    last?.kind !== 'groupCount' ||
    !bare(last) ||
    (last.bys?.length ?? 0) !== 0 ||
    last.by !== undefined
  ) {
    return undefined;
  }

  const hops = hopsOf(plan, head.next);

  if (hops === undefined) {
    return undefined;
  }

  return [tallyWeightedGroupCount(walkWeights(graph, head.label, hops))];
};
