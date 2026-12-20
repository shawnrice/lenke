/**
 * Item 3637: `V()[.hasLabel(L)][<start gates>].values(k).math(expr).sum|mean|min|max()` with no traverser per value.
 * Each start that OWNS `k` (`k in props`, as `values` reads it) gives one value `x`; `evalMath(expr, resolve)` runs on
 * it with `mathStep`'s own resolver for that traverser — `_` is `x`, which must be a number (`mathNumber`), and a NAMED variable reads `x`'s entry
 * when `x` is a Map or a plain object (no tag can bind one: a plan with an `as` step declines), else is unbound (the
 * parser's constant fallback or fault). Every `by` is the identity (a `math` with `by` modulators declines), so
 * `evalBy` is the value itself. Each result steps the terminal through `stepGroupReducer`, `aggregateNumber` /
 * `aggregateComparable`'s rules, in the pipeline's start order (the label index for a `hasLabel` start, item 3626): the
 * same sum bits, the same first raise. Census AT5 `hasLabel(Q).values(n).math(_ * 2).sum()` built ~4 objects per value
 * (267k).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../../ast.js';
import {
  groupReducerRows,
  newGroupReducerAcc,
  stepGroupReducer,
  type GroupReducerAcc,
  type GroupReducerKind,
} from '../aggregation.js';
import { evalMath, mathNumber } from '../misc.js';
import { isEdge, isVertex } from '../runtime.js';
import { startGatesOf } from './element-group-count.js';
import { bare, headOf } from './walk-count-reduce.js';

let mathValuesReduceRuns = 0;

/** How many plans this rung answered: a test's evidence of the route. */
export const mathValuesReduceRunsForTest = (): number => mathValuesReduceRuns;

/* The visitor's state, set per call and read synchronously by `forEach` and `evalMath`. */
let scanKey = '';
let scanExpr = '';
let scanTest: ((v: Vertex) => boolean) | undefined;
let scanKind: GroupReducerKind = 'sum';
let scanAcc: GroupReducerAcc = newGroupReducerAcc();
let current: unknown;

/** `mathStep`'s `resolve` for a traverser whose value is `current` and which carries no tags. */
const resolve = (name: string): number | undefined => {
  let base: unknown;

  if (name === '_') {
    base = current;
  } else if (current instanceof Map && current.has(name)) {
    base = current.get(name);
  } else if (
    current !== null &&
    typeof current === 'object' &&
    !Array.isArray(current) &&
    !isVertex(current) &&
    !isEdge(current) &&
    Object.hasOwn(current, name)
  ) {
    base = (current as Record<string, unknown>)[name];
  } else {
    return undefined;
  }

  return mathNumber(name, base);
};

const visitStart = (v: Vertex): void => {
  if (scanTest !== undefined && !scanTest(v)) {
    return;
  }

  const props = v.properties;

  if (!(scanKey in props)) {
    return;
  }

  current = props[scanKey];
  stepGroupReducer(scanKind, scanAcc, evalMath(scanExpr, resolve));
};

export const mathValuesReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined || plan.readsPath || steps.some((s) => s.kind === 'as')) {
    return undefined;
  }

  const start = startGatesOf(plan, head.next, graph);

  if (start === undefined || start.from !== steps.length - 3) {
    return undefined;
  }

  const [read, math, last] = steps.slice(start.from);

  if (
    read?.kind !== 'values' ||
    read.keys.length !== 1 ||
    !bare(read, ['keys']) ||
    math?.kind !== 'math' ||
    (math.bys !== undefined && math.bys.length > 0) ||
    !bare(math, ['expr', 'bys']) ||
    (last?.kind !== 'sum' &&
      last?.kind !== 'mean' &&
      last?.kind !== 'min' &&
      last?.kind !== 'max') ||
    !bare(last)
  ) {
    return undefined;
  }

  [scanKey] = read.keys;
  scanExpr = math.expr;
  scanTest = start.startTest;
  scanKind = last.kind;
  scanAcc = newGroupReducerAcc();

  try {
    if (head.label === undefined) {
      graph.verticesById.forEach(visitStart);
    } else {
      graph.verticesByLabel.get(head.label)?.forEach(visitStart);
    }
  } finally {
    scanTest = undefined;
    current = undefined;
  }

  mathValuesReduceRuns += 1;

  // No value at all is NO row (Q1, item 3727), as the generic reducer answers.
  return groupReducerRows(scanKind, scanAcc);
};
