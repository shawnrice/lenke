import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../../ast.js';
import { chainCsrFor, chainCsrWarm } from '../routes/count-shortcut.js';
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
/** Each start's FIRST neighbour over the one-label hop, in start order (a start with none contributes nothing). */
const firstNeighbours = (
  graph: Graph,
  forward: boolean,
  labels: readonly string[],
  type: string,
  label: string | undefined,
  starts: Iterable<Vertex>,
): Vertex[] => {
  const firsts: Vertex[] = [];

  // Item 3675: once item 3134's warm test admits it, a start's FIRST neighbour is the head of its run in the typed CSR,
  // an array read. The fallback breaks out of a `for…of` over the adjacency Set, which keeps a Set Iterator per start
  // (200k a run unlabelled, 67k over `hasLabel(Q)`). `appendBucket` copies each Set in its iteration order, so the run's
  // head IS the Set's first edge's far end; and slots number `verticesById` in order, so an unlabelled walk over slots
  // visits the starts in the order the id map's iterator does.
  if (chainCsrWarm(graph, forward, labels)) {
    const { slotOf, vtx, memo } = chainCsrFor(graph, forward, labels);
    const { flat, off, len } = memo;

    if (label === undefined) {
      for (let slot = 0; slot < vtx.length; slot += 1) {
        if (len[slot] > 0) {
          firsts.push(vtx[flat[off[slot]]]);
        }
      }
    } else {
      for (const v of starts) {
        const slot = slotOf.get(v);

        if (slot !== undefined && len[slot] > 0) {
          firsts.push(vtx[flat[off[slot]]]);
        }
      }
    }
  } else {
    for (const v of starts) {
      for (const e of (forward ? v.adjFrom : v.adjTo)?.get(type) ?? []) {
        firsts.push(forward ? e.to : e.from);
        break;
      }
    }
  }

  return firsts;
};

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
  const firsts = firstNeighbours(graph, forward, hop.labels, type, head.label, starts);

  return fold(
    firsts,
    new Float64Array(firsts.length).fill(1),
    read.keys[0],
    reduce.kind as Reducer,
  );
};
