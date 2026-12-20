/**
 * Item 3671: a capped `project(keys…).by(…).order().by(<key>).limit(n)` page over the vertex source, keyed before any
 * row is built.
 *
 * Census BC5 `V().hasLabel(Q).project(n, d).by(n).by(out().count()).order().by(select(d), desc).limit(5)` built a row
 * object and a traverser for EVERY start (267k objects over 66,667 starts, warm and in isolation) to keep five. The
 * page needs only each start's SORT key, the value `projectStep` would write under `<key>`. So this offers each start
 * to item 3632's top-k collector under that value, and runs the real `projectStep` over the kept starts alone. The
 * rows are therefore built by the code that built them before, in the same order, and the sort key read is the same.
 *
 * WHY THE OTHER `by`s MUST BE INFALLIBLE: they are now evaluated for the KEPT starts only. A `by` that can raise (a
 * traversal, a `math`) raised for some cut start on the generic path, and would no longer. So every `by` other than
 * the sort key's is a property key, identity or a token, which never raises. The sort key's own `by` is evaluated for
 * every start, as before, and may be anything.
 *
 * A row WITHOUT the sort key (its `by` yields nothing, so `projectStep` omits the key) is skipped by the generic
 * keyed `order`, and the collector skips a `NO_VALUE` key the same way. A sort key that is an element raises in both.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { By, Plan } from '../../ast.js';
import { bare, headOf } from '../aggregate/walk-count-reduce.js';
import { topByBysCollector } from '../aggregation.js';
import { localEdgeReduceOf, NO_ROW } from '../iteration.js';
import { projectStep } from '../projection.js';
import { evalBy, type RunContext, startTraverser } from '../runtime.js';

let projectOrderPageRuns = 0;

export const projectOrderPageRunsForTest = (): number => projectOrderPageRuns;

const infallible = (by: By | undefined): boolean =>
  by === undefined || by.kind === 'key' || by.kind === 'identity' || by.kind === 'token';

export const projectOrderPage = (
  plan: Plan,
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined || plan.readsPath) {
    return undefined;
  }

  const [project, order, ...rest] = steps.slice(head.next);
  const take = rest[0]?.kind === 'take' ? rest[0] : undefined;
  const extra = take === undefined ? rest : rest.slice(1);

  if (
    project?.kind !== 'project' ||
    !bare(project, ['keys', 'bys']) ||
    new Set(project.keys).size !== project.keys.length ||
    order?.kind !== 'order' ||
    order.scope === 'local' ||
    order.key !== undefined ||
    order.cap === undefined ||
    order.tailCap !== undefined ||
    order.bys?.length !== 1 ||
    order.bys[0].kind !== 'key' ||
    (take !== undefined && (take.scope === 'local' || !bare(take, ['n', 'scope']))) ||
    extra.length > 0
  ) {
    return undefined;
  }

  const [orderBy] = order.bys;
  const at = project.keys.indexOf(orderBy.key);

  if (at < 0 || !project.keys.every((_, i) => i === at || infallible(project.bys?.[i]))) {
    return undefined;
  }

  // The sort key's value exactly as `projectStep` computes it: item 3072's adjacency reduction first, then `evalBy`.
  const keyBy: By = project.bys?.[at] ?? { kind: 'identity' };
  const reduced =
    keyBy.kind === 'traversal' ? localEdgeReduceOf(keyBy.plan, graph, ctx) : undefined;
  const cap = take === undefined ? order.cap : Math.min(order.cap, take.n);
  const collector = topByBysCollector<Vertex>(
    [{ kind: 'identity', direction: orderBy.direction }],
    { desc: order.desc === true, cap },
    graph,
    ctx,
  );
  const offer = (v: Vertex): void => {
    const r = reduced?.(v);

    // No row from the reduction (Q1, item 3727) is the generic `by`'s business, as a decline is.
    collector.offer(v, r === undefined || r === NO_ROW ? evalBy(keyBy, v, graph, ctx) : r.value);
  };

  if (head.label === undefined) {
    graph.verticesById.forEach(offer);
  } else {
    graph.verticesByLabel.get(head.label)?.forEach(offer);
  }

  const kept = collector.finish().map((v) => startTraverser(v, false));
  const out: unknown[] = [];

  for (const t of projectStep(kept, project.keys, project.bys, graph, ctx)) {
    out.push(t.value);
  }

  projectOrderPageRuns += 1;

  return out;
};
