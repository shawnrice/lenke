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
 * Declined: a non-key or second `by` (item 3077 admits one `by(k)`), a side-effect `groupCount('x')`, edge hops, any other step.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../../ast.js';
import { allPass } from '../all-pass.js';
import { vertexGateOf } from '../branch/vertex-gate.js';
import { adjacentEdges, otherEndpoint } from '../movement.js';
import { tallyWeightedGroupCount, tallyWeightedGroupCountIndexed } from '../projection.js';
import { chainCsrFor } from '../routes/count-shortcut.js';
import { labelOf, NO_VALUE } from '../runtime.js';
import { seekWorthTaking } from '../seek/index-seed.js';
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
  // Item 3377: a test on the STARTS (start gates); a failing start carries no walks.
  startTest?: (v: Vertex) => boolean,
): Map<Vertex, number> => {
  let level = new Map<Vertex, number>();

  for (const v of label === undefined ? graph.vertices : (graph.verticesByLabel.get(label) ?? [])) {
    if (startTest === undefined || startTest(v)) {
      level.set(v, 1);
    }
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

/**
 * Item 3029: `walkWeights` over `chainCsrFor`'s flat tables — a dense array per level plus each level's FIRST-SEEN slot
 * list, instead of a `Map` and an `adjacentEdges` generator per vertex (786 ms at 200,000 vertices / fanout 8). The
 * tables replay each vertex's bucket in set order (their header's ordering argument), so expanding the previous
 * level's slots in first-seen order meets the next level in the generic first-seen order: the same induction as
 * `walkWeights`. SOUND only where those tables are — `out` / `in` hops, and one named type or no two-type edge — so
 * anything else answers `undefined` and the caller keeps `walkWeights`.
 */
type DenseWeights = {
  readonly vtx: readonly Vertex[];
  readonly seen: readonly number[];
  readonly ways: Float64Array;
};

export const denseOrderedArrays = (
  graph: Graph,
  label: string | undefined,
  hops: readonly VertexHop[],
  // Item 3377: a test on the starts, skipped in place, so the remaining starts keep their first-seen order.
  startTest?: (v: Vertex) => boolean,
): DenseWeights | undefined => {
  if (hops.some((h) => h.labels.length !== 1 && graph.multiTypeEdgeCount !== 0)) {
    return undefined;
  }

  // Item 3083: `both` is the out table THEN the in table, per vertex: `both()`'s own emission order (out bucket, then
  // in bucket; item 3075 measured the tables in the iterator's order), so first-seen order is kept.
  const tables = hops.map((h) =>
    h.kind === 'both'
      ? [chainCsrFor(graph, true, h.labels), chainCsrFor(graph, false, h.labels)]
      : [chainCsrFor(graph, h.kind === 'out', h.labels)],
  );
  const [[{ vtx, slotOf }]] = tables;
  let ways = new Float64Array(vtx.length);
  let seen: number[] = [];

  // Item 3560: an UNLABELLED start seeds from the CSR's own `vtx` by index. `vtx` is `[...verticesById.values()]` (the
  // CSR's documented order), so slot `i` IS the i-th vertex of `graph.vertices` and the seeds arrive in the same order.
  // The `for…of` over `graph.vertices` made one iterator-result object per vertex once its body called out of line
  // (item 3559's mechanism): census G3 `out().groupCount().by(k)` 200,293 objects at 200,000 vertices.
  if (label === undefined) {
    for (let slot = 0; slot < vtx.length; slot += 1) {
      if (startTest === undefined || startTest(vtx[slot])) {
        ways[slot] = 1;
        seen.push(slot);
      }
    }
  } else {
    for (const v of graph.verticesByLabel.get(label) ?? []) {
      const slot = slotOf.get(v);

      if (slot !== undefined && ways[slot] === 0 && (startTest === undefined || startTest(v))) {
        ways[slot] = 1;
        seen.push(slot);
      }
    }
  }

  for (const level of tables) {
    const memos = level.map((t) => t.memo);
    const next = new Float64Array(vtx.length);
    const nextSeen: number[] = [];

    for (const slot of seen) {
      const m = ways[slot];

      for (const { flat, off, len } of memos) {
        for (let i = off[slot], end = off[slot] + len[slot]; i < end; i += 1) {
          const to = flat[i];

          if (next[to] === 0) {
            nextSeen.push(to);
          }

          next[to] += m;
        }
      }
    }

    ways = next;
    seen = nextSeen;
  }

  return { vtx, seen, ways };
};

/** The dense weights as `[vertex, ways]` pairs in first-seen order, for the callers that fold an iterable. */
const denseOrderedWeights = (
  graph: Graph,
  label: string | undefined,
  hops: readonly VertexHop[],
  startTest?: (v: Vertex) => boolean,
): Iterable<[Vertex, number]> | undefined => {
  const dense = denseOrderedArrays(graph, label, hops, startTest);

  if (dense === undefined) {
    return undefined;
  }

  const { vtx, seen, ways } = dense;

  return (function* () {
    for (const slot of seen) {
      yield [vtx[slot], ways[slot]] as [Vertex, number];
    }
  })();
};

/** Item 3087: the reached vertices with their walk counts, in generic FIRST-SEEN order (dense where exact). */
export const orderedWalkWeights = (
  graph: Graph,
  label: string | undefined,
  hops: readonly VertexHop[],
  // Item 3387: a test on the starts (start gates), skipped in place.
  startTest?: (v: Vertex) => boolean,
): Iterable<readonly [Vertex, number]> =>
  denseOrderedWeights(graph, label, hops, startTest) ?? walkWeights(graph, label, hops, startTest);

/**
 * Item 3377: the vertex GATES on the starts (between the head and the first hop) as one test, and the index of the first
 * step after them; `undefined` when an index can seek a gate (items 3374 / 3375), so the generic path seeks it. A
 * skipped start leaves the rest in first-seen order, which a `groupCount`'s key order reads.
 * `hasLabel(Q).has(k, lt(50)).out().groupCount().by(k)` read 49 ms against the ungated 26.
 */
export const startGatesOf = (
  // Only the steps are read (item 3383: `forwardCounts` passes its step list).
  plan: Pick<Plan, 'steps'>,
  head: number,
  graph: Graph,
): { from: number; startTest: ((v: Vertex) => boolean) | undefined } | undefined => {
  const gates: ((v: Vertex) => boolean)[] = [];
  let from = head;

  for (
    let gate = vertexGateOf(plan.steps[from]);
    gate !== undefined;
    gate = vertexGateOf(plan.steps[from])
  ) {
    if (seekWorthTaking(plan.steps[from], graph.vertexPropertyIndex, graph.verticesById.size)) {
      return undefined;
    }

    gates.push(gate);
    from += 1;
  }

  return {
    from,
    startTest: gates.length === 0 ? undefined : (v: Vertex) => allPass(gates, v),
  };
};

export const elementGroupCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const head = headOf(plan.steps);
  const last = plan.steps[plan.steps.length - 1];

  const bys = last?.kind === 'groupCount' ? (last.bys ?? []) : [];
  // Item 3077: ONE property `by(k)` too. A key first appears with the first-seen VERTEX carrying it (a vertex seen
  // before carried the key before), so tallying each reached vertex's key in vertex first-seen order keeps the generic
  // key order. A missing key is `evalBy`'s NO_VALUE (`Object.hasOwn`), which the tally drops.
  const [by] = bys;
  const key = by?.kind === 'key' && bys.length === 1 ? by.key : undefined;
  // Item 3150: the reached vertex's LABEL as the key — `groupCount().by(T.label)` (item 2968 normalizes
  // `by(traversal(label()))` to this token) or a bare `label()` step right before `groupCount()`. Both answer
  // `labelOf(v) ?? null` over a vertex (`dispatch.ts`'s `case 'label'`; the token's `firstLabel` is the same label),
  // and neither is ever NO_VALUE. `out().label().groupCount()` read 561 ms at 200,000 vertices / fanout 8.
  const beforeLast = plan.steps[plan.steps.length - 2];
  const labelStep = bys.length === 0 && beforeLast?.kind === 'label' && bare(beforeLast);
  const byLabel =
    bys.length === 1 && by?.kind === 'token' && by.token === 'label' && by.direction === undefined;

  if (
    head === undefined ||
    last?.kind !== 'groupCount' ||
    !bare(last, ['bys']) ||
    (bys.length !== 0 && key === undefined && !byLabel) ||
    last.by !== undefined
  ) {
    return undefined;
  }

  const start = startGatesOf(plan, head.next, graph);

  if (start === undefined) {
    return undefined;
  }

  const { from, startTest } = start;
  const hops = hopsOf(plan, from, plan.steps.length - (labelStep ? 2 : 1));

  if (hops === undefined) {
    return undefined;
  }

  // Item 3123: the KEYED tally straight off the dense arrays: no generator and no pair array per reached vertex
  // (two nested generators were ~25 ms of `out().out().groupCount().by(k)`'s 110).
  const keyed = key !== undefined || byLabel || labelStep;
  const dense = keyed ? denseOrderedArrays(graph, head.label, hops, startTest) : undefined;

  if (dense !== undefined && keyed) {
    const { vtx, seen, ways } = dense;

    return [
      tallyWeightedGroupCountIndexed(
        seen.length,
        (i) => {
          if (key === undefined) {
            return labelOf(vtx[seen[i]]) ?? null;
          }

          const props = vtx[seen[i]].properties;

          return Object.hasOwn(props, key) ? props[key] : NO_VALUE;
        },
        (i) => ways[seen[i]],
      ),
    ];
  }

  if (key === undefined && keyed) {
    return undefined;
  }

  const weights =
    denseOrderedWeights(graph, head.label, hops, startTest) ??
    walkWeights(graph, head.label, hops, startTest);

  return [tallyWeightedGroupCount(key === undefined ? weights : keyedWeights(weights, key))];
};

const keyedWeights = function* (
  weights: Iterable<readonly [Vertex, number]>,
  key: string,
): Iterable<readonly [unknown, number]> {
  for (const [v, ways] of weights) {
    const props = v.properties;

    yield [Object.hasOwn(props, key) ? props[key] : NO_VALUE, ways];
  }
};
