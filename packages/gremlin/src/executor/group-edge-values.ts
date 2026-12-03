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
 */
import type { Graph } from '@lenke/core';

import type { Plan } from '../ast.js';
import {
  finishGroupReducer,
  type GroupReducerAcc,
  type GroupReducerKind,
  newGroupReducerAcc,
  stepGroupReducer,
} from './aggregation.js';
import { adjacentEdges } from './movement.js';
import { groupKey } from './projection.js';
import { evalBy, NO_VALUE, type RunContext } from './runtime.js';
import { headOf } from './walk-count-reduce.js';

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'max', 'min', 'mean', 'count']);

export const groupEdgeValues = (
  plan: Plan,
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  const head = headOf(plan.steps);
  const last = plan.steps.at(-1);

  if (head === undefined || plan.steps.length !== head.next + 1 || last?.kind !== 'group') {
    return undefined;
  }

  const bys = last.bys ?? [];

  if (last.keyBy !== undefined || last.valueBy !== undefined || bys.length !== 2) {
    return undefined;
  }

  const [keyBy, valueBy] = bys;

  if ((keyBy.kind !== 'key' && keyBy.kind !== 'token') || valueBy.kind !== 'traversal') {
    return undefined;
  }

  const [hop, read, reduce, ...rest] = valueBy.plan.steps;

  if (
    rest.length > 0 ||
    (hop?.kind !== 'outE' && hop?.kind !== 'inE' && hop?.kind !== 'bothE') ||
    read?.kind !== 'values' ||
    read.keys.length !== 1 ||
    reduce === undefined ||
    !REDUCERS.has(reduce.kind) ||
    (reduce as { scope?: unknown }).scope !== undefined
  ) {
    return undefined;
  }

  const [valueKey] = read.keys;
  const reducer = reduce.kind as GroupReducerKind;
  const buckets = new Map<unknown, { key: unknown; acc: GroupReducerAcc }>();

  for (const v of head.label === undefined
    ? graph.vertices
    : (graph.verticesByLabel.get(head.label) ?? [])) {
    const k = evalBy(keyBy, v, graph, ctx);

    if (k === NO_VALUE) {
      continue;
    }

    const gk = groupKey(k);
    let bucket = buckets.get(gk);

    if (bucket === undefined) {
      bucket = { key: k, acc: newGroupReducerAcc() };
      buckets.set(gk, bucket);
    }

    for (const edge of adjacentEdges(hop.kind, graph, v, hop.labels)) {
      const x = edge.properties[valueKey];

      if (x !== undefined) {
        stepGroupReducer(reducer, bucket.acc, x);
      }
    }
  }

  const result = new Map<unknown, unknown>();

  for (const { key, acc } of buckets.values()) {
    result.set(key, finishGroupReducer(reducer, acc));
  }

  return [result];
};
