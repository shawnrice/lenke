/**
 * Item 3485: `V()[.hasLabel(L)].<outE|inE|bothE>([labels]).groupCount().by(T.label)` — the start set's adjacent edges
 * counted per edge label — from bucket SIZES. Census AX10 `hasLabel(Q).bothE(E).groupCount().by(T.label)` read 361 ms
 * (one generic traverser per edge, ~1.07M) against 29 for the vertex-label twin `out().groupCount().by(T.label)`.
 *
 * WHY THE SIZES ARE THE ANSWER: with no multi-label edge in the graph (`multiTypeEdgeCount === 0`), every edge sits in
 * exactly ONE bucket, named by its one label, which is what `T.label` reads (`labelOf`). So a start contributes
 * `bucket.size` to that label for every bucket the edge step walks: `outE` the out map, `inE` the in map, `bothE` out
 * THEN in (`iterBoth`), so a self-loop counts twice, as `bothE()` emits it. Named labels walk those buckets in argument
 * order, and no labels walks every bucket in map order. A multi-label edge would be deduped by the step and keyed by its
 * FIRST label, so the graph declines.
 *
 * KEY ORDER IS FIRST-SEEN, as the generic `groupCount` builds its Map: the starts in candidate order, then per start
 * the out side then the in side, each bucket in the step's own order, and only a non-empty bucket emits an edge.
 */
import type { Edge, Graph } from '@lenke/core';

import type { Plan } from '../../ast.js';
import { bare, headOf } from './walk-count-reduce.js';

const EDGE_STEPS: ReadonlySet<string> = new Set(['outE', 'inE', 'bothE']);

export const edgeLabelGroupCount = (plan: Plan, graph: Graph): Map<string, number> | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const [hop, gc] = head === undefined ? [] : steps.slice(head.next);

  if (
    head === undefined ||
    steps.length !== head.next + 2 ||
    hop === undefined ||
    !EDGE_STEPS.has(hop.kind) ||
    !bare(hop, ['labels']) ||
    gc?.kind !== 'groupCount' ||
    gc.by !== undefined ||
    gc.bys?.length !== 1 ||
    gc.bys[0].kind !== 'token' ||
    gc.bys[0].token !== 'label' ||
    graph.multiTypeEdgeCount !== 0
  ) {
    return undefined;
  }

  const { labels } = hop as { kind: 'outE' | 'inE' | 'bothE'; labels: readonly string[] };
  const out = hop.kind !== 'inE';
  const inn = hop.kind !== 'outE';
  const counts = new Map<string, number>();
  // No `size > 0` test: the store DELETES a label bucket when it empties (item 492's note on `deIndexEdgeLabel`), so a
  // present bucket emits at least one edge; the test survived its mutant (item 1016).
  // Item 3491: ONE closure per query, in `Map.forEach`'s `(value, key)` order. A closure made per start was 133k
  // `Function`s a query, and `for (const [label, bucket] of byLabel)` an entry array per bucket.
  const addBucket = (bucket: Set<Edge> | undefined, label: string): void => {
    if (bucket !== undefined) {
      counts.set(label, (counts.get(label) ?? 0) + bucket.size);
    }
  };
  const add = (byLabel: Map<string, Set<Edge>> | undefined): void => {
    if (byLabel === undefined) {
      return;
    }

    if (labels.length === 0) {
      byLabel.forEach(addBucket);
    } else {
      for (const label of labels) {
        addBucket(byLabel.get(label), label);
      }
    }
  };
  const starts =
    head.label === undefined ? graph.vertices : (graph.verticesByLabel.get(head.label) ?? []);

  for (const v of starts) {
    if (out) {
      add(graph.edgesFromByLabel.get(v.id));
    }

    if (inn) {
      add(graph.edgesToByLabel.get(v.id));
    }
  }

  return counts;
};
