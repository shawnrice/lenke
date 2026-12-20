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

import type { Plan } from '../../ast.js';
import { hasAnyLabel } from '../label-any.js';
import { edgeTestOf } from '../traverse/edge-filter-walk-count.js';
import type { Reducer } from './walk-count-reduce.js';
import { bare, fold, folder, headOf } from './walk-count-reduce.js';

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

/**
 * Item 3511: `E()[.hasLabel(L)].values(k).<sum|mean|min|max>()` as one fold over the edges (the label's bucket, or
 * every edge), each at weight 1, through `folder`: the same rules and the same edge order as the generic walk, which
 * built a traverser per edge. `V().inE(E).values(w).sum()` is normalized to `E().hasLabel(E)…` before routing, so it
 * landed here too (census AZ13: 60 ms and 1.6M objects at 1.6M edges).
 */
export const edgeSourceReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const [source, maybeLabel] = steps;
  const labelled = maybeLabel?.kind === 'hasLabel';
  const [read, last] = steps.slice(labelled ? 2 : 1);

  if (
    source?.kind !== 'E' ||
    !bare(source) ||
    (labelled && (maybeLabel.labels.length !== 1 || !bare(maybeLabel, ['labels']))) ||
    steps.length !== (labelled ? 4 : 3) ||
    read?.kind !== 'values' ||
    read.keys.length !== 1 ||
    !bare(read, ['keys']) ||
    last === undefined ||
    !REDUCERS.has(last.kind) ||
    !bare(last)
  ) {
    return undefined;
  }

  const f = folder(read.keys[0], last.kind as Reducer);

  // TWO monomorphic loops, not one over `Set | Iterable`: a `for…of` over a variable holding either iterator lost JSC's
  // fast path and allocated an iterator result per edge (1.6M objects for an unlabelled `mean`, measured).
  if (labelled) {
    for (const e of graph.edgesByLabel.get(maybeLabel.labels[0]) ?? []) {
      if (!f.add(e.properties, 1)) {
        return undefined;
      }
    }
  } else {
    for (const e of graph.edgesById.values()) {
      if (!f.add(e.properties, 1)) {
        return undefined;
      }
    }
  }

  return f.result();
};

/**
 * Item 3516: `E()[.hasLabel(L…)].<edge tests>+.count()` as one pass over `edgesById`: each edge whose labels meet the
 * `hasLabel` (any of them, as the step) and which passes every test (`edgeTestOf`, item 3265's rules) counts once, as
 * the source lists it once. Item 3515 sends a ONE-label spelling to `V().outE(L)`'s rung, so this takes the unlabelled
 * and several-label ones. `E().has(w, eq(0)).count()` read 65 ms and 1.92M objects (a traverser per edge) at 1.6M
 * edges.
 */
export const edgeSourceTestCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const [source, maybeLabel] = steps;
  const last = steps.at(-1);

  if (source?.kind !== 'E' || !bare(source) || last?.kind !== 'count' || !bare(last)) {
    return undefined;
  }

  const labelled = maybeLabel?.kind === 'hasLabel' && bare(maybeLabel, ['labels']);
  const labels = labelled ? maybeLabel.labels : undefined;
  const tests: ((e: Edge) => boolean)[] = [];

  for (const step of steps.slice(labelled ? 2 : 1, -1)) {
    const test = edgeTestOf(step);

    if (test === undefined) {
      return undefined;
    }

    tests.push(test);
  }

  if (tests.length === 0) {
    return undefined;
  }

  let total = 0;

  for (const e of graph.edgesById.values()) {
    if (labels !== undefined && !hasAnyLabel(e.labelSet, labels)) {
      continue;
    }

    let passes = true;

    for (const test of tests) {
      if (!test(e)) {
        passes = false;
        break;
      }
    }

    if (passes) {
      total += 1;
    }
  }

  return [total];
};
