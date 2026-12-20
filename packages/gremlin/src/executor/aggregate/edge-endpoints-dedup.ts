/**
 * Item 3282: `<pure vertex prefix>.outE|inE|bothE(T).<edge filters>.bothV().dedup().count()` as the size of a SET of
 * endpoints, from one scan of the graph's edges instead of a traverser per endpoint.
 *
 * WHY IT IS THE SAME COUNT: the edge frontier is every qualifying edge adjacent (on the step's side) to a vertex the
 * prefix reaches, once per walk; `bothV` emits both endpoints of each; `dedup` keeps distinct vertices. Walk
 * multiplicity cannot change a SET, so only WHICH vertices the prefix reaches matters (`R`), and the answer is the
 * number of distinct endpoints of qualifying edges whose `from` (`outE`), `to` (`inE`) or either end (`bothE`) is in
 * `R`. An edge passes the label filter on ANY named label, and the filters are each step's own (item 3265's
 * `edgeTestOf`). `R` is the prefix run through `run` with a `dedup()` (its rungs answer it), or every vertex for a bare
 * `V()`. A raise declines, so the generic path raises its own error.
 *
 * `V().outE(E).bothV().dedup().count()` read 405-455 ms, and the `union(where(outE), out).dedup().count()` spelling 402
 * (200,000 vertices / fanout 8).
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { allPass } from '../all-pass.js';
import { planOf, pure } from '../branch/union-count-split.js';
import { hasAnyLabel } from '../label-any.js';
import { chainCsrFor } from '../routes/count-shortcut.js';
import { edgeTestOf } from '../traverse/edge-filter-walk-count.js';
import { bare } from './walk-count-reduce.js';

const EDGE_HOPS = new Set(['outE', 'inE', 'bothE']);

const DEDUPE: Step = { kind: 'dedupe' };

/** The vertices with at least one `labels` edge on either side: an O(V) count over the chain CSR's per-slot lengths. */
const allEndpointsCount = (graph: Graph, labels: readonly string[]): number => {
  const out = chainCsrFor(graph, true, labels);
  const into = chainCsrFor(graph, false, labels);
  let n = 0;

  for (let slot = 0; slot < out.vtx.length; slot += 1) {
    if (out.memo.len[slot] > 0 || into.memo.len[slot] > 0) {
      n += 1;
    }
  }

  return n;
};

/** The endpoints of every qualifying edge whose step-side end is reached, from one scan of the edges. */
const scanEndpoints = (
  graph: Graph,
  s: {
    readonly kind: 'outE' | 'inE' | 'bothE';
    readonly labels: readonly string[];
    readonly passes: readonly ((e: Edge) => boolean)[];
    readonly reached: Set<Vertex> | undefined;
  },
): Set<Vertex> => {
  const { kind, labels, passes, reached } = s;
  const inR = (v: Vertex): boolean => reached === undefined || reached.has(v);
  const ends = new Set<Vertex>();

  for (const e of graph.edges) {
    if (labels.length > 0 && !hasAnyLabel(e.labelSet, labels)) {
      continue;
    }

    const fromSide = kind !== 'inE' && inR(e.from);
    const toSide = kind !== 'outE' && inR(e.to);

    if ((fromSide || toSide) && allPass(passes, e)) {
      ends.add(e.from);
      ends.add(e.to);
    }
  }

  return ends;
};

export const edgeEndpointsDedupCount = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const [bothV, dedup, count] = steps.slice(-3);

  if (
    plan.readsPath ||
    bothV?.kind !== 'bothV' ||
    !bare(bothV) ||
    dedup?.kind !== 'dedupe' ||
    !bare(dedup) ||
    count?.kind !== 'count' ||
    !bare(count)
  ) {
    return undefined;
  }

  const at = steps.findIndex((s) => EDGE_HOPS.has(s.kind));
  const edge = steps[at];

  if (
    at < 1 ||
    (edge.kind !== 'outE' && edge.kind !== 'inE' && edge.kind !== 'bothE') ||
    !bare(edge, ['labels'])
  ) {
    return undefined;
  }

  const prefix = steps.slice(0, at);
  const tests = steps.slice(at + 1, -3).map(edgeTestOf);

  if (!pure(prefix) || !tests.every((x) => x !== undefined)) {
    return undefined;
  }

  const passes = tests.filter((x) => x !== undefined);
  const { kind, labels } = edge;
  let reached: Set<Vertex> | undefined;

  if (!(prefix.length === 1 && prefix[0].kind === 'V' && bare(prefix[0]))) {
    try {
      reached = new Set(
        [...run(planOf([...prefix, DEDUPE]), graph)].filter(
          (x): x is Vertex => x !== null && typeof x === 'object' && 'adjFrom' in x,
        ),
      );
    } catch {
      return undefined;
    }
  }

  // EVERY vertex reached and NO edge filter: every qualifying edge is in the frontier whatever its direction, so the
  // endpoints are exactly the vertices with at least one such edge on EITHER side (`allEndpointsCount`).
  if (
    reached === undefined &&
    passes.length === 0 &&
    (labels.length === 1 || graph.multiTypeEdgeCount === 0)
  ) {
    return [allEndpointsCount(graph, labels)];
  }

  return [scanEndpoints(graph, { kind, labels, passes, reached }).size];
};
