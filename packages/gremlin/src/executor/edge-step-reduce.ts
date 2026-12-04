/**
 * Item 3130: `V()[.hasLabel(L)].<outE|inE|bothE>(T).values(k).<sum|mean|min|max>()`, an edge reduction with NO vertex hop
 * (item 2951's `walkCountReduce` refuses `hops.length === 0`), from ONE pass over the type's edge bucket. From the
 * start set, `outE` reaches an edge once when its source passes the label, `inE` once when its target does, and `bothE`
 * both ways: a self-loop twice, as `bothE()` emits it twice (once from the out bucket, once from the in bucket). The
 * weighted values go through `walkCountReduce`'s exact `fold` (safe integers with `Σ|x|·C ≤ 2^53` for sum / mean,
 * primitives without `-0` for min / max), which declines what it cannot answer exactly. `V().bothE(E).values(w).mean()`
 * read 816 ms at 200,000 vertices / 1.6M edges.
 *
 * One edge type only: a multi-label edge then sits in the bucket once.
 */
import type { Edge, Graph } from '@lenke/core';

import type { Plan } from '../ast.js';
import type { Reducer } from './walk-count-reduce.js';
import { bare, fold, headOf } from './walk-count-reduce.js';

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max']);

export const edgeStepReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const [edgeStep, read, last] = head === undefined ? [] : steps.slice(head.next);

  if (
    head === undefined ||
    steps.length !== head.next + 3 ||
    (edgeStep?.kind !== 'outE' && edgeStep?.kind !== 'inE' && edgeStep?.kind !== 'bothE') ||
    edgeStep.labels.length !== 1 ||
    read?.kind !== 'values' ||
    read.keys.length !== 1 ||
    last === undefined ||
    !REDUCERS.has(last.kind) ||
    !bare(last)
  ) {
    return undefined;
  }

  const { label } = head;
  const passes = (e: Edge, fromSide: boolean): number =>
    label === undefined || (fromSide ? e.from : e.to).labelSet.has(label) ? 1 : 0;
  const edges: Edge[] = [];
  const weights: number[] = [];

  for (const e of graph.edgesByLabel.get(edgeStep.labels[0]) ?? []) {
    let w = 0;

    if (edgeStep.kind !== 'inE') {
      w += passes(e, true);
    }

    if (edgeStep.kind !== 'outE') {
      w += passes(e, false);
    }

    if (w > 0) {
      edges.push(e);
      weights.push(w);
    }
  }

  return fold(edges, Float64Array.from(weights), read.keys[0], last.kind as Reducer);
};
