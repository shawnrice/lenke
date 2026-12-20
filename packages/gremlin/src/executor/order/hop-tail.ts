/**
 * Item 3188: `V()[.hasLabel(L…)].out|in|both(T…).tail(n)…` — the LAST n traversers of a one-hop walk, read
 * BACKWARDS. The generic walk visits `graph.vertices` in order and, per start, `adjacentEdges` in order, so its last n
 * traversers are the last n of the last starts' edge lists. Walking the starts from the end and each one's edge list
 * from the end reaches them after n edges (plus the starts with no edge), then the rest of the plan runs on those n
 * traversers in walk order through `applyPlanToStream`. `V().out(E).tail(5).values(n)` built all 1.6M traversers only
 * to keep five (157 ms at 200,000 vertices / fanout 8).
 *
 * The SAME traversers, in the same order: built by `startTraverser` + `extend` exactly as `applySource` and
 * `traverseToVertex` build them, and only when the run does NOT track paths (the path would still be right, but a
 * path-reading plan is not this rung's question). A vertex step yields nothing for a non-vertex, and every start here
 * is a vertex.
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import { applyPlanToStream } from '../dispatch.js';
import { hasAnyLabel } from '../label-any.js';
import { adjacentEdges, otherEndpoint } from '../movement.js';
import type { RunContext, Traverser } from '../runtime.js';
import { extend, startTraverser, unwrap } from '../runtime.js';

type VertexHop = Extract<Step, { kind: 'out' | 'in' | 'both' }>;

const HOP_KINDS: ReadonlySet<string> = new Set(['out', 'in', 'both']);

export const hopTail = (
  plan: Plan,
  graph: Graph,
  contextFor: (plan: Plan) => RunContext,
): Iterable<unknown> | undefined => {
  const { steps } = plan;
  const [source] = steps;
  const labelled = steps[1]?.kind === 'hasLabel';
  const filter = labelled ? (steps[1] as Extract<Step, { kind: 'hasLabel' }>) : undefined;
  const first = labelled ? 2 : 1;
  // Item 3496: one hop or a CHAIN of them (`out().out().tail(5)`), each bare.
  let end = first;

  while (end < steps.length && HOP_KINDS.has(steps[end].kind) && bare(steps[end], ['labels'])) {
    end += 1;
  }

  const hops = steps.slice(first, end) as readonly VertexHop[];
  const tail = steps[end];

  if (
    source?.kind !== 'V' ||
    !bare(source) ||
    (filter !== undefined && (!bare(filter, ['labels']) || filter.labels.length === 0)) ||
    hops.length === 0 ||
    tail?.kind !== 'tail' ||
    tail.scope === 'local' ||
    !bare(tail, ['n', 'scope']) ||
    !Number.isSafeInteger(tail.n) ||
    tail.n < 0 ||
    tail.n > 1024
  ) {
    return undefined;
  }

  // The run's own context (the same `newContext` arguments `run` passes), built only once the shape matched.
  const ctx = contextFor(plan);

  if (ctx.tracksPath) {
    return undefined;
  }

  const starts: Vertex[] = [...graph.vertices];
  // Collected from the end: `picked[0]` is the walk's LAST traverser, as its start and end vertices.
  const picked: [Vertex, Vertex][] = [];
  // Item 3496: depth-first from the END. The generic walk emits a chain's traversers in lexicographic order (start,
  // then each hop's edges in `adjacentEdges` order), so reversing every level reaches its last n first. Only the start
  // and the end are kept: with no path tracked (`NO_PATH`), `extend` keeps the value alone, so a middle vertex is
  // unobservable (a kept middle survived its mutant, item 1016).
  const back = (start: Vertex, v: Vertex, h: number): void => {
    if (h === hops.length) {
      picked.push([start, v]);

      return;
    }

    const { kind, labels } = hops[h];
    const edges: Edge[] = [...adjacentEdges(kind, graph, v, labels)];

    for (let j = edges.length - 1; j >= 0 && picked.length < tail.n; j -= 1) {
      back(start, otherEndpoint(kind, edges[j], v), h + 1);
    }
  };

  for (let i = starts.length - 1; i >= 0 && picked.length < tail.n; i -= 1) {
    const v = starts[i];

    if (filter === undefined || hasAnyLabel(v.labelSet, filter.labels)) {
      back(v, v, 0);
    }
  }

  const seed: Traverser<unknown>[] = [];

  for (let i = picked.length - 1; i >= 0; i -= 1) {
    const [from, to] = picked[i];

    seed.push(extend(startTraverser(from, false), to));
  }

  return unwrap(applyPlanToStream(withSteps(plan, steps.slice(end + 1)), seed, graph, ctx));
};
