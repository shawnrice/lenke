/**
 * Item 3627: `V()[.hasLabel(L)][<start gates>].coalesce(<one-step options>).sum|mean|min|max|groupCount()` folded over the starts
 * with no traverser. Item 3595's picked `coalesce` already chooses each traverser's value without a sub-plan (the first
 * option whose key is present, `k in props`, a stored `undefined` included; else the first constant); this applies the
 * same pick per start and steps the terminal through `stepGroupReducer`, whose rules ARE `aggregateNumber` /
 * `aggregateComparable`'s: a null is skipped, `sum` / `mean` fold with `asNumber` (a non-number RAISES at the same
 * value), `min` / `max` keep the first on a `compareTotal` tie, and no value at all answers null. Values arrive in the
 * pipeline's start order (the label index for a `hasLabel` start, item 3626), so a float `sum` is the same sum.
 * Census BFy1 `V().coalesce(values(k), constant(-1)).sum()` read ~13 ms and 720k objects (three per start).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../../ast.js';
import { startGatesOf } from '../aggregate/element-group-count.js';
import { bare, headOf } from '../aggregate/walk-count-reduce.js';
import {
  groupReducerRows,
  newGroupReducerAcc,
  stepGroupReducer,
  type GroupReducerAcc,
  type GroupReducerKind,
} from '../aggregation.js';
import { pickOptionsOf, type PickOption } from '../iteration.js';
import { groupCountTally } from '../projection.js';

let pickedCoalesceReduceRuns = 0;

/** How many plans this rung answered: a test's evidence of the route. */
export const pickedCoalesceReduceRunsForTest = (): number => pickedCoalesceReduceRuns;

/* The visitor's state, set per call and read synchronously by `forEach` (item 3615's visitor). */
let scanOptions: readonly PickOption[] = [];
let scanTest: ((v: Vertex) => boolean) | undefined;
let scanKind: GroupReducerKind = 'sum';
let scanAcc: GroupReducerAcc = newGroupReducerAcc();
// Item 3628: a bare `groupCount()` terminal tallies each picked value instead (`groupCountTally`, groupCount's own
// `groupKey` / first-seen / original-key rules; a picked null or stored `undefined` is a key, as the step counts it).
let scanTally: ReturnType<typeof groupCountTally> | undefined;

const take = (x: unknown): void => {
  if (scanTally === undefined) {
    stepGroupReducer(scanKind, scanAcc, x);
  } else {
    scanTally.add(x);
  }
};

const visitStart = (v: Vertex): void => {
  if (scanTest !== undefined && !scanTest(v)) {
    return;
  }

  const props = v.properties;

  for (const option of scanOptions) {
    if (option.key === undefined) {
      take(option.value);

      return;
    }

    if (option.key in props) {
      take(props[option.key]);

      return;
    }
  }
};

export const pickedCoalesceReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const pick = steps.at(-2);
  const last = steps.at(-1);

  if (
    head === undefined ||
    plan.readsPath ||
    pick?.kind !== 'coalesce' ||
    !bare(pick, ['plans']) ||
    (last?.kind !== 'sum' &&
      last?.kind !== 'mean' &&
      last?.kind !== 'min' &&
      last?.kind !== 'max' &&
      last?.kind !== 'groupCount') ||
    !bare(last)
  ) {
    return undefined;
  }

  const options = pickOptionsOf(pick.plans);
  const start = startGatesOf(plan, head.next, graph);

  if (options === undefined || start === undefined || start.from !== steps.length - 2) {
    return undefined;
  }

  scanOptions = options;
  scanTest = start.startTest;
  scanKind = last.kind === 'groupCount' ? 'count' : last.kind;
  scanAcc = newGroupReducerAcc();
  scanTally = last.kind === 'groupCount' ? groupCountTally() : undefined;

  try {
    if (head.label === undefined) {
      graph.verticesById.forEach(visitStart);
    } else {
      graph.verticesByLabel.get(head.label)?.forEach(visitStart);
    }
  } finally {
    scanTest = undefined;
    scanOptions = [];
  }

  pickedCoalesceReduceRuns += 1;

  const tally = scanTally;

  scanTally = undefined;

  // No value at all is NO row for a reducer (Q1, item 3727); a groupCount always answers its map.
  return tally === undefined ? groupReducerRows(scanKind, scanAcc) : [tally.result()];
};
