/**
 * Item 3015: `V()[.hasLabel(L)].group().by(<key>).by(outE|inE|bothE(T…).values(<w>).<reducer>())` — an edge-property
 * reduction per group of START vertices — without a sub-pipeline per group.
 *
 * TinkerPop applies a traversal value-by to each group's MEMBERS as one stream: the group's value is the reducer over
 * every member's edges' `w`, in member order and then each member's edge order. This walks the starts in candidate
 * order, keys each one exactly as `groupStep` does (`evalBy`, `groupKey` equality, an absent key drops the member, a
 * stored null is a bucket, first-seen bucket order), then folds each edge `adjacentEdges` yields for it — the iterator
 * the edge step itself walks — through `stepGroupReducer`, skipping an ABSENT property (what `values(w)` emits). So
 * the values reach the reducer in the generic order: a float `sum` is bit-identical, and an empty bucket, a string's
 * raise and the result type are the generic finisher's (item 2940's `groupOverWalk` is the far-element twin).
 *
 * Admitted: a property-key or token key-by (no traversal key, which could read a path), the edge step with any labels,
 * ONE `values` key, a `GROUP_REDUCERS` reducer with no scope. Declined: the legacy `keyBy` / `valueBy` spelling, and
 * every other step.
 *
 * Item 3062: VERTEX hops (`out` / `in` / `both`) too, reading the NEIGHBOUR's property through `otherEndpoint` exactly
 * as `traverseToVertex` reaches it (item 3061's argument: same edges, same order, so a float `sum` keeps its bits), and
 * a bare `<hop>.count()`, which counts one per adjacent edge with no property read and no neighbour lookup.
 * `group().by(k).by(out().count())` read 292 ms and `.by(out().values(n).max())` 566 at 200,000 vertices / fanout 8.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { By, Plan } from '../ast.js';
import {
  finishGroupReducer,
  type GroupReducerAcc,
  type GroupReducerKind,
  newGroupReducerAcc,
  stepGroupReducer,
} from './aggregation.js';
import { denseNeighbourExtremum, type NeighbourExtremum } from './dense-neighbour-extremum.js';
import { adjacentEdges, otherEndpoint } from './movement.js';
import { groupKey } from './projection.js';
import { evalBy, NO_VALUE, type RunContext } from './runtime.js';
import { suffixWalkCounts, type VertexHop } from './suffix-walk-counts.js';
import { bare, headOf } from './walk-count-reduce.js';

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'max', 'min', 'mean', 'count']);

type HopKind = 'outE' | 'inE' | 'bothE' | 'out' | 'in' | 'both';

const HOPS: ReadonlySet<string> = new Set(['outE', 'inE', 'bothE', 'out', 'in', 'both']);

/** The value-by's hop, the property it reads (`undefined` for a bare count), and its reducer; or `undefined`. */
const valueFoldOf = (
  steps: Plan['steps'],
):
  | {
      hop: { kind: HopKind; labels: readonly string[] };
      valueKey: string | undefined;
      reducer: GroupReducerKind;
    }
  | undefined => {
  const [hop, ...tail] = steps;

  if (hop === undefined || !HOPS.has(hop.kind) || !('labels' in hop)) {
    return undefined;
  }

  const read = tail.length === 2 ? tail[0] : undefined;
  const reduce = tail.at(-1);

  if (
    (tail.length !== 1 && tail.length !== 2) ||
    (read !== undefined && (read.kind !== 'values' || read.keys.length !== 1)) ||
    reduce === undefined ||
    !REDUCERS.has(reduce.kind) ||
    (reduce as { scope?: unknown }).scope !== undefined ||
    // Without a `values` read only a COUNT is meaningful here: `out().sum()` sums vertices (it raises), not values.
    (read === undefined && reduce.kind !== 'count')
  ) {
    return undefined;
  }

  return {
    hop: { kind: hop.kind as HopKind, labels: hop.labels as readonly string[] },
    valueKey: read?.kind === 'values' ? read.keys[0] : undefined,
    reducer: reduce.kind as GroupReducerKind,
  };
};

/**
 * Fold one member's adjacent values into its bucket. ONE LOOP PER MODE, chosen once per member: a per-edge branch or
 * helper call in item 3015's edge-property loop measured that row 210 -> 326 ms, so the edge mode keeps its loop as
 * it was.
 */
const foldAdjacent = (
  // `dense` (item 3075): a vertex-hop min / max read from the slot tables; `false` hands the vertex to the iterator.
  fold: NonNullable<ReturnType<typeof valueFoldOf>> & { readonly dense?: NeighbourExtremum },
  graph: Graph,
  v: Vertex,
  acc: GroupReducerAcc,
): void => {
  const { hop, valueKey, reducer } = fold;
  const { kind, labels } = hop;

  if (valueKey === undefined) {
    for (const _edge of adjacentEdges(kind, graph, v, labels)) {
      stepGroupReducer(reducer, acc, true);
    }

    return;
  }

  if (kind === 'outE' || kind === 'inE' || kind === 'bothE') {
    for (const edge of adjacentEdges(kind, graph, v, labels)) {
      const x = edge.properties[valueKey];

      if (x !== undefined) {
        stepGroupReducer(reducer, acc, x);
      }
    }

    return;
  }

  if (fold.dense?.(v, (x) => stepGroupReducer(reducer, acc, x)) === true) {
    return;
  }

  for (const edge of adjacentEdges(kind, graph, v, labels)) {
    const x = otherEndpoint(kind, edge, v).properties[valueKey];

    if (x !== undefined) {
      stepGroupReducer(reducer, acc, x);
    }
  }
};

/**
 * Item 3477: the group's MEMBERS — every start (`V()[.hasLabel(L)]`), or, after a prefix of VERTEX hops
 * (`out().group()…`), each vertex the hops reach, with multiplicity, in the order the generic pipeline emits them: per
 * start, then per hop `adjacentEdges` / `otherEndpoint` (the iterator `traverseToVertex` walks, item 3061's argument).
 * So bucket first-seen order and a float `sum`'s bits stay the generic ones. `visit` returning `false` stops the walk.
 * Census AW4 `hasLabel(Q).out().group().by(k).by(out().values(n).mean())` read 1,010 ms against the start-sourced
 * form's 105.
 */
const eachMember = (
  graph: Graph,
  label: string | undefined,
  prefix: readonly VertexHop[],
  visit: (v: Vertex) => boolean,
): boolean => {
  const walk = (v: Vertex, i: number): boolean => {
    if (i === prefix.length) {
      return visit(v);
    }

    const { kind, labels } = prefix[i];

    for (const edge of adjacentEdges(kind, graph, v, labels)) {
      if (!walk(otherEndpoint(kind, edge, v), i + 1)) {
        return false;
      }
    }

    return true;
  };

  for (const v of label === undefined ? graph.vertices : (graph.verticesByLabel.get(label) ?? [])) {
    if (!walk(v, 0)) {
      return false;
    }
  }

  return true;
};

/** Item 3477: the steps between the head and the `group`, when every one is a bare vertex hop (else `undefined`). */
const memberHops = (steps: Plan['steps']): readonly VertexHop[] | undefined =>
  steps.every(
    (h) => (h.kind === 'out' || h.kind === 'in' || h.kind === 'both') && bare(h, ['labels']),
  )
    ? (steps as readonly VertexHop[])
    : undefined;

/**
 * Item 3080: `group().by(<key>).by(<vertex hops>.count())` (two or more; item 3081: one too) — each member's count is its suffix walk count
 * (`suffixWalkCounts`), summed per bucket. Keys, buckets and their order are `groupEdgeValues`' own; a member with no
 * slot, or a graph the counts decline, falls back to the generic pipeline (`undefined`). Exact integers, so the sum is
 * the generic count.
 */
export const groupChainCount = (
  steps: Plan['steps'],
  keyBy: By,
  members: { readonly label: string | undefined; readonly prefix: readonly VertexHop[] },
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  const last = steps.at(-1);
  const hops = steps.slice(0, -1);

  if (
    hops.length < 1 ||
    last?.kind !== 'count' ||
    !bare(last) ||
    !hops.every(
      (h) => (h.kind === 'out' || h.kind === 'in' || h.kind === 'both') && bare(h, ['labels']),
    )
  ) {
    return undefined;
  }

  const counts = suffixWalkCounts(graph, hops as readonly VertexHop[]);

  if (counts === undefined) {
    return undefined;
  }

  const { slotOf, walks } = counts;
  const buckets = new Map<unknown, { key: unknown; n: number }>();

  const complete = eachMember(graph, members.label, members.prefix, (v) => {
    const k = evalBy(keyBy, v, graph, ctx);

    if (k === NO_VALUE) {
      return true;
    }

    const slot = slotOf.get(v);

    if (slot === undefined) {
      return false;
    }

    const gk = groupKey(k);
    const bucket = buckets.get(gk);

    if (bucket === undefined) {
      buckets.set(gk, { key: k, n: walks[slot] });
    } else {
      bucket.n += walks[slot];
    }

    return true;
  });

  if (!complete) {
    return undefined;
  }

  const result = new Map<unknown, unknown>();

  for (const { key, n } of buckets.values()) {
    result.set(key, n);
  }

  return [result];
};

export const groupEdgeValues = (
  plan: Plan,
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  const head = headOf(plan.steps);
  const last = plan.steps.at(-1);

  const prefix = head === undefined ? undefined : memberHops(plan.steps.slice(head.next, -1));

  if (head === undefined || prefix === undefined || last?.kind !== 'group') {
    return undefined;
  }

  const members = { label: head.label, prefix };

  const bys = last.bys ?? [];

  if (last.keyBy !== undefined || last.valueBy !== undefined || bys.length !== 2) {
    return undefined;
  }

  const [keyBy, valueBy] = bys;

  if ((keyBy.kind !== 'key' && keyBy.kind !== 'token') || valueBy.kind !== 'traversal') {
    return undefined;
  }

  // Item 3081: the suffix walk count FIRST, for one hop too: it measured 21 ms where item 3062's per-member fold read
  // ~93 for `out().count()`. Where it declines (a multi-type graph, a member without a slot), the fold answers.
  const chained = groupChainCount(valueBy.plan.steps, keyBy, members, graph, ctx);

  if (chained !== undefined) {
    return chained;
  }

  const fold = valueFoldOf(valueBy.plan.steps);

  if (fold === undefined) {
    return undefined;
  }

  const { reducer } = fold;
  const buckets = new Map<unknown, { key: unknown; acc: GroupReducerAcc }>();
  const { kind, labels } = fold.hop;
  const dense: NeighbourExtremum | undefined =
    (reducer === 'min' || reducer === 'max') &&
    fold.valueKey !== undefined &&
    (kind === 'out' || kind === 'in' || kind === 'both')
      ? denseNeighbourExtremum(graph, kind, labels, fold.valueKey)
      : undefined;
  // Item 3075: carried on the fold, and tested once per member inside the vertex-hop branch. Testing it in this loop
  // instead cost the `sum` row (which never takes it) 329 -> 375 ms, measured.
  const folded = dense === undefined ? fold : { ...fold, dense };

  eachMember(graph, members.label, members.prefix, (v) => {
    const k = evalBy(keyBy, v, graph, ctx);

    if (k === NO_VALUE) {
      return true;
    }

    const gk = groupKey(k);
    let bucket = buckets.get(gk);

    if (bucket === undefined) {
      bucket = { key: k, acc: newGroupReducerAcc() };
      buckets.set(gk, bucket);
    }

    foldAdjacent(folded, graph, v, bucket.acc);

    return true;
  });

  const result = new Map<unknown, unknown>();

  for (const { key, acc } of buckets.values()) {
    result.set(key, finishGroupReducer(reducer, acc));
  }

  return [result];
};
