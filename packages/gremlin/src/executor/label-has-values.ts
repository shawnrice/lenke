import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Predicate, Step } from '../ast.js';
import { withSteps } from '../ast.js';
import { matches, specializePredicate } from '../predicates.js';
import type { NodeValues } from './node-values.js';

/**
 * Item 3738: `V().hasLabel(L).has(k, p).values(n)` (either filter order) walks L's BUCKET with the filter and the
 * projection fused — the labelled twin of item 2059's `unindexedHasValuesShortcut`, which is a full scan and so
 * refuses a label (item 1870), and of item 3533's `labelBucketValues`, which has no filter.
 *
 * Measured at 200,000 vertices, `T` on two thirds, `k > 50` keeping ~46%, median of 15: the general pipeline (label
 * seed, then a traverser per vertex through `has` and `values`) read 9.6 ms, SLOWER than the unlabelled full-scan
 * rung's 4.5 over every vertex; a hand-written bucket loop read 2.2.
 *
 * SAME ROWS, SAME ORDER: the pipeline seeds from this same bucket (`labelSeed`), so the sequence is the bucket's
 * either way. An INDEXED `k` declines, as in item 2059: the pipeline may then seed from the property index, a
 * different candidate set and order. ONE plain label only; a vertex lacking the projected key emits no row, the
 * `values()` contract.
 *
 * Its own module and walks (`executor-edits-perturb`): the unlabelled walks in `node-values.ts` are untouched.
 */
let runs = 0;

/** How many plans this rung has claimed (a test reads it: the rung is answer-equivalent, so only a count shows `run` reaches it). */
export const labelHasValuesRunsForTest = (): number => runs;

export const labelHasValuesShortcut = (plan: Plan, graph: Graph): NodeValues | undefined => {
  const { steps } = plan;

  if (steps.length !== 4) {
    return undefined;
  }

  const [source, a, b, proj] = steps;

  if (source.kind !== 'V' || (source.ids?.length ?? 0) > 0) {
    return undefined;
  }

  // The two filters commute, so either order: one `hasLabel` with ONE label and one `has`.
  const [label, filter]: [Step, Step] = a.kind === 'hasLabel' ? [a, b] : [b, a];

  if (label.kind !== 'hasLabel' || label.labels.length !== 1 || filter.kind !== 'has') {
    return undefined;
  }

  if (proj.kind !== 'values' || proj.keys.length !== 1) {
    return undefined;
  }

  const { key, pred } = filter;

  if (graph.vertexPropertyIndex.isIndexed(key)) {
    return undefined;
  }

  runs += 1;

  const [labelName] = label.labels;
  const [projKey] = proj.keys;
  const fast = specializePredicate(pred);
  const walk = (out: unknown[]): unknown[] =>
    fast === undefined
      ? walkGeneral(graph.verticesByLabel.get(labelName), key, projKey, pred, out)
      : walkFast(graph.verticesByLabel.get(labelName), key, projKey, fast, out);

  return {
    // LAZY, as every values rung's iterator is: a caller that stops early must not pay for the whole bucket.
    [Symbol.iterator]: function* (): Generator<unknown> {
      for (const v of graph.verticesByLabel.get(labelName) ?? []) {
        const props = v.properties;

        if (
          (fast === undefined ? matches(pred, props[key]) : fast(props[key])) &&
          projKey in props
        ) {
          yield props[projKey];
        }
      }
    },
    drain: () => walk([]),
  };
};

/*
 * TWO DRAIN WALKS, NOT ONE WITH A BRANCH, for item 2059's reason (a branch in the inner loop measured 1.6x at item
 * 159). The lazy iterator above keeps the branch: it is the early-exit path, not the measured one (`toArray` drains).
 */
const walkFast = (
  bucket: ReadonlySet<Vertex> | undefined,
  key: string,
  projKey: string,
  test: (value: unknown) => boolean,
  out: unknown[],
): unknown[] => {
  if (bucket === undefined) {
    return out;
  }

  for (const v of bucket) {
    const props = v.properties;

    if (test(props[key]) && projKey in props) {
      out.push(props[projKey]);
    }
  }

  return out;
};

const walkGeneral = (
  bucket: ReadonlySet<Vertex> | undefined,
  key: string,
  projKey: string,
  pred: Predicate,
  out: unknown[],
): unknown[] => {
  if (bucket === undefined) {
    return out;
  }

  for (const v of bucket) {
    const props = v.properties;

    if (matches(pred, props[key]) && projKey in props) {
      out.push(props[projKey]);
    }
  }

  return out;
};

/**
 * Item 3739: the same walk with a trailing RESIDUAL (`…values(n).sum()`, `.dedup()`, `.order().limit(5)`, …), for
 * `scanResidualWalk` to hand to `fusedProjectedResidual`, as `scanValuesResidual` does for the unlabelled scans. The
 * prefix is exactly the four steps the rung above admits; with nothing after them, that rung owns the plan.
 */
export const labelHasValuesResidual = (
  plan: Plan,
  graph: Graph,
): { values: NodeValues; rest: readonly Step[] } | undefined => {
  const { steps } = plan;

  if (steps.length <= 4) {
    return undefined;
  }

  const values = labelHasValuesShortcut(withSteps(plan, steps.slice(0, 4)), graph);

  return values === undefined ? undefined : { values, rest: steps.slice(4) };
};
