/**
 * Item 3626: `V()[.hasLabel(L)][<start gates>].local(<hop>.values(k).<reducer>()).max|min()` with no traverser per
 * start. `localStep` already reduces each start's neighbourhood off its adjacency (item 3021's `localEdgeReduceOf`,
 * item 3075's dense extremum), then wraps the result in a traverser for the outer `aggregateComparable`. Here each
 * start's reduction is folded into the outer `min` / `max` directly, through `stepGroupReducer`, whose `min` / `max`
 * rules ARE `aggregateComparable`'s: a null is skipped (an empty neighbourhood reduces to null), the first value is kept
 * on a `compareTotal` tie, and an all-null stream answers null. Census M2 `V().local(out(E).values(n).max()).max()`
 * read 63-65 ms and 1.01M objects, ~5 per vertex.
 *
 * Item 3629: an outer `sum` / `mean` too (census AO6 `hasLabel(Q).local(out(E).values(n).max()).sum()`, 343k objects).
 * `stepGroupReducer`'s `sum` / `mean` are `aggregateNumber`'s rules: a null skipped, `asNumber` (a non-number RAISES at
 * the same value), a left fold in arrival order (so a float sum keeps its bits), and no value answers null.
 *
 * Item 3630: an outer `count()` too (census M1 `V().local(out(E).values(n).sum()).count()`, ~1M objects). The inner
 * reduction emits exactly ONE value per start (null for an empty neighbourhood), so the count is the starts', and
 * `stepGroupReducer('count')` counts every emitted value, a null included. Each start's reduction still RUNS, because an
 * inner `sum` / `mean` raises on a non-number, and the pipeline would too.
 *
 * ZERO HOPS ONLY, and the starts in the pipeline's order: the first-seen tie is observable (`-0` against `0`), and a
 * walk's arrival order is not a slot order. A `hasLabel(L)` start is seeded from the LABEL INDEX, as the pipeline seeds
 * it (this item's tie test failed on `verticesById` order when a vertex joined `L` after creation); gates are tested
 * per vertex.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../../ast.js';
import {
  groupReducerRows,
  newGroupReducerAcc,
  stepGroupReducer,
  type GroupReducerAcc,
} from '../aggregation.js';
import { localEdgeReduceOf, NO_ROW } from '../iteration.js';
import type { RunContext } from '../runtime.js';
import { startGatesOf } from './element-group-count.js';
import { bare, headOf } from './walk-count-reduce.js';

let localValueExtremumRuns = 0;

/** How many plans this rung answered: a test's evidence of the route. */
export const localValueExtremumRunsForTest = (): number => localValueExtremumRuns;

/* The visitor's state, set per call and read synchronously by `forEach` (item 3615's visitor). */
let scanReduce: (value: unknown) => { value: unknown } | undefined = () => undefined;
let scanTest: ((v: Vertex) => boolean) | undefined;
let scanKind: 'min' | 'max' | 'sum' | 'mean' | 'count' = 'max';
let scanAcc: GroupReducerAcc = newGroupReducerAcc();

const visitStart = (v: Vertex): void => {
  if (scanTest === undefined || scanTest(v)) {
    // A vertex never declines (`localEdgeReduceOf` declines only a non-vertex). One whose neighbourhood held no
    // value emits NO row (Q1, item 3727), so it reaches the outer reducer not at all — not even as a counted null.
    const r = scanReduce(v);

    if (r !== NO_ROW) {
      stepGroupReducer(scanKind, scanAcc, r?.value);
    }
  }
};

export const localValueExtremum = (
  plan: Plan,
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const local = steps.at(-2);
  const last = steps.at(-1);

  if (
    head === undefined ||
    plan.readsPath ||
    local?.kind !== 'local' ||
    !bare(local, ['plan', 'memo']) ||
    (last?.kind !== 'max' &&
      last?.kind !== 'min' &&
      last?.kind !== 'sum' &&
      last?.kind !== 'mean' &&
      last?.kind !== 'count') ||
    !bare(last)
  ) {
    return undefined;
  }

  const start = startGatesOf(plan, head.next, graph);

  if (start === undefined || start.from !== steps.length - 2) {
    return undefined;
  }

  // Item 3672: `visitStart` reads `.value` at once, so the reducer may hand back one rewritten box.
  const reduce = localEdgeReduceOf(local.plan, graph, ctx, true);

  if (reduce === undefined) {
    return undefined;
  }

  scanReduce = reduce;
  scanTest = start.startTest;
  scanKind = last.kind;
  scanAcc = newGroupReducerAcc();

  if (head.label === undefined) {
    graph.verticesById.forEach(visitStart);
  } else {
    graph.verticesByLabel.get(head.label)?.forEach(visitStart);
  }

  scanTest = undefined;
  localValueExtremumRuns += 1;

  return groupReducerRows(scanKind, scanAcc);
};
