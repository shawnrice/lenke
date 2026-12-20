/**
 * Item 3186: `V()[.hasLabel(L)].choose(<per-vertex test>, constant(a), constant(b)).sum()` — a sum of `a` for each
 * start passing the test and `b` for each start failing it — is `a·P + b·(N − P)` over the N starts, P of them passing.
 * `choose` takes its `then` branch exactly when the test sub-traversal yields, which is what `where(<test>)` keeps, so
 * the test is the same per-vertex closure item 3028 hands `where` (`vertexTestOf`).
 *
 * EXACT: only safe-integer constants and not `-0`, and only a safe-integer total, so the product form equals the
 * left fold bit for bit. An EMPTY start set sums to NO ROW (owner ruling Q1, item 3727; `[null]` before it), as here. A missing `else` (the
 * traverser passes through) declines. `choose(out().count().is(gt(5)), constant(1), constant(0)).sum()` built a
 * degree-count pipeline per start (229 ms at 200,000 vertices / fanout 8).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { bare, headOf } from '../aggregate/walk-count-reduce.js';

type TestOf = (plan: Plan, graph: Graph) => ((v: Vertex) => boolean | undefined) | undefined;

const constantOf = (plan: Plan | undefined): number | undefined => {
  const [only] = plan?.steps ?? [];

  if (plan?.steps.length !== 1 || only.kind !== 'constant') {
    return undefined;
  }

  const { value } = only;

  return Number.isSafeInteger(value) && !Object.is(value, -0) ? (value as number) : undefined;
};

export const chooseConstantSum = (
  plan: Plan,
  graph: Graph,
  testOf: TestOf,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined || steps.length !== head.next + 2) {
    return undefined;
  }

  const choose: Step = steps[head.next];
  const sum = steps[head.next + 1];

  if (choose.kind !== 'choose' || sum.kind !== 'sum' || !bare(sum)) {
    return undefined;
  }

  const a = constantOf(choose.thenPlan);
  const b = constantOf(choose.elsePlan);
  const test = a === undefined || b === undefined ? undefined : testOf(choose.test, graph);

  if (a === undefined || b === undefined || test === undefined) {
    return undefined;
  }

  let n = 0;
  let passing = 0;
  // Item 3614: `forEach` with one visitor. `for (const v of graph.vertices)` with a CALLING body materialized an
  // iterator result per vertex (census BI9 `choose(out().has(k, 1), constant(1), constant(0)).sum()`: 200,000 objects a
  // run, even isolated). Located by elimination: `vertexPasses` alone allocates nothing over the same 200,000 vertices,
  // and ablating the call removed the allocation by removing the CALL from the loop body.
  const visit = (v: Vertex): void => {
    n += 1;

    if (test(v) === true) {
      passing += 1;
    }
  };

  if (head.label === undefined) {
    graph.verticesById.forEach(visit);
  } else {
    graph.verticesByLabel.get(head.label)?.forEach(visit);
  }

  // No start: the sum of nothing is no row (owner ruling Q1, item 3727).
  if (n === 0) {
    return [];
  }

  const total = a * passing + b * (n - passing);

  return Number.isSafeInteger(a * passing) &&
    Number.isSafeInteger(b * (n - passing)) &&
    Number.isSafeInteger(total)
    ? [total]
    : undefined;
};
