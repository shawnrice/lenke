/**
 * Item 3261: `V()[.hasLabel(L)]<vertex hops>.as(a).<hop H>.where(neq(a)).count()` as a walk-weighted count, with no
 * tag map and no traverser per walk. Item 1912 showed `as(a).H.where(neq(a))` is TAG-FREE: it keeps H's results from
 * a vertex that are not the vertex itself (H minus its self-loops). So the count is Σ over the vertices reached before
 * the tag of walks(v) · #{results of H from v that are not v}. Item 1912's rung takes only a `V()` head with no hop
 * before the tag; `out().as(a).in().where(neq(a)).count()` ran per traverser (2926 ms at 200,000 vertices / fanout 8).
 *
 * THE PER-VERTEX COUNT uses the step's own semantics: a self-loop is one `out` / `in` result and TWO `both` results,
 * each equal to `v`, so each is dropped. Over the chain CSR (one slot per vertex, the far slot per result) when the hop
 * is a single type or the graph has no multi-label edge; otherwise the hop step's own iterator and endpoint
 * (`adjacentEdges` / `otherEndpoint`), so an edge carrying two named labels is one result, as there.
 *
 * `where(neq(a))` must be the predicate-only form whose operand is the tag's own label (item 1912's `tailMode` rule),
 * the tag the only `as` in the plan, and every step bare. A count is order-free; the total is checked safe.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../ast.js';
import { chainCsrFor } from './count-shortcut.js';
import { hopsOf, walkWeights } from './element-group-count.js';
import { adjacentEdges, otherEndpoint } from './movement.js';
import { bare, headOf } from './walk-count-reduce.js';

type DenseWeights = (
  graph: Graph,
  label: string | undefined,
  hops: NonNullable<ReturnType<typeof hopsOf>>,
) => { vtx: readonly Vertex[]; ways: Float64Array } | undefined;

/** How many results of the hop from `v` are not `v` itself. */
const nonSelfCount = (
  kind: 'out' | 'in' | 'both',
  labels: readonly string[],
  graph: Graph,
): ((v: Vertex) => number) => {
  if (labels.length !== 1 && graph.multiTypeEdgeCount !== 0) {
    return (v) => {
      let c = 0;

      for (const e of adjacentEdges(kind, graph, v, labels)) {
        c += otherEndpoint(kind, e, v) === v ? 0 : 1;
      }

      return c;
    };
  }

  const tables = [kind !== 'in', kind !== 'out']
    .map((on, i) => (on ? chainCsrFor(graph, i === 0, labels) : undefined))
    .filter((t) => t !== undefined);

  return (v) => {
    let c = 0;

    for (const { slotOf, memo } of tables) {
      const slot = slotOf.get(v);

      if (slot === undefined) {
        // A vertex the tables do not know: the step's own walk.
        return [...adjacentEdges(kind, graph, v, labels)].filter(
          (e) => otherEndpoint(kind, e, v) !== v,
        ).length;
      }

      const { flat, off, len } = memo;

      for (let i = off[slot], end = off[slot] + len[slot]; i < end; i += 1) {
        c += flat[i] === slot ? 0 : 1;
      }
    }

    return c;
  };
};

export const tagNeqCount = (
  plan: Plan,
  graph: Graph,
  denseWeights: DenseWeights,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const [tag, hop, where, count] = steps.slice(-4);

  if (
    head === undefined ||
    steps.length < head.next + 4 ||
    tag?.kind !== 'as' ||
    !bare(tag, ['label']) ||
    (hop?.kind !== 'out' && hop?.kind !== 'in' && hop?.kind !== 'both') ||
    !bare(hop, ['labels']) ||
    where?.kind !== 'where' ||
    !('pred' in where) ||
    'startKey' in where ||
    !bare(where, ['pred']) ||
    where.pred.op !== 'neq' ||
    !('value' in where.pred) ||
    where.pred.value !== tag.label ||
    count?.kind !== 'count' ||
    !bare(count)
  ) {
    return undefined;
  }

  const tagAt = steps.length - 4;
  const hops = head.next === tagAt ? [] : hopsOf(plan, head.next, tagAt);

  if (hops === undefined) {
    return undefined;
  }

  const per = nonSelfCount(hop.kind, hop.labels, graph);
  let total = 0;

  if (hops.length === 0) {
    const starts =
      head.label === undefined ? graph.vertices : (graph.verticesByLabel.get(head.label) ?? []);

    for (const v of starts) {
      total += per(v);
    }
  } else {
    const dense = denseWeights(graph, head.label, hops);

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
  }

  return Number.isSafeInteger(total) ? [total] : undefined;
};
