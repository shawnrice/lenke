import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../ast.js';
import { bare, fold, headOf, type Reducer } from './walk-count-reduce.js';

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max']);

/**
 * Item 3362: `V()[.hasLabel(L)].local(out|in(T).limit(1)).values(k).<sum|mean|min|max>()` — each start's FIRST neighbour
 * along one named type, folded through `walkCountReduce`'s exact `fold`. `local` runs its body per traverser, and the
 * body's hop walks the start's typed adjacency bucket in its own iteration order, so `limit(1)` keeps that bucket's first
 * edge's far end: read here directly, one bucket access per start, where the generic path built a `local` sub-run per
 * start (57 ms against a 13 ms hand floor at 200,000 vertices / fanout 8).
 *
 * A vertex with no such edge contributes nothing, as `local` emits nothing for it. Declined:
 * - an unlabelled or multi-label hop (the first edge then depends on the order ACROSS buckets);
 * - `both` (out bucket, then in bucket with a self-loop skipped — not worth the rule);
 * - a `limit` other than 1, a local scope on the limit, hops before the `local`;
 * - anything `fold` declines (a non-safe-integer sum / mean, an object or `-0` extremum), which the generic path answers.
 */
export const localFirstReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const [local, read, reduce] = steps.slice(-3);

  if (
    head === undefined ||
    head.next !== steps.length - 3 ||
    local?.kind !== 'local' ||
    !bare(local, ['plan']) ||
    read?.kind !== 'values' ||
    read.keys.length !== 1 ||
    !bare(read, ['keys']) ||
    reduce === undefined ||
    !REDUCERS.has(reduce.kind) ||
    !bare(reduce)
  ) {
    return undefined;
  }

  const [hop, take] = local.plan.steps;

  if (
    local.plan.steps.length !== 2 ||
    (hop?.kind !== 'out' && hop?.kind !== 'in') ||
    !bare(hop, ['labels']) ||
    hop.labels.length !== 1 ||
    take?.kind !== 'take' ||
    take.n !== 1 ||
    !bare(take, ['n'])
  ) {
    return undefined;
  }

  const [type] = hop.labels;
  const forward = hop.kind === 'out';
  // Item 3674 (item 3673's finding): the id map's own iterator, not the `graph.vertices` view, whose `for…of` goes
  // through the generic protocol and, with a calling body, built an iterator result per start (~200k a run).
  const starts =
    head.label === undefined
      ? graph.verticesById.values()
      : (graph.verticesByLabel.get(head.label) ?? []);
  const firsts: Vertex[] = [];

  for (const v of starts) {
    for (const e of (forward ? v.adjFrom : v.adjTo)?.get(type) ?? []) {
      firsts.push(forward ? e.to : e.from);
      break;
    }
  }

  return fold(
    firsts,
    new Float64Array(firsts.length).fill(1),
    read.keys[0],
    reduce.kind as Reducer,
  );
};
