/**
 * Item 3184: `V()[<vertex filters>].outE(T…).has(…)….outV().dedup().count()` is
 * `V()[<vertex filters>].where(outE(T…).has(…)…).count()`, and is normalized to it (and `inE … inV` likewise).
 *
 * WHY: every edge's `outV()` (for `outE`; `inV()` for `inE`) is the vertex it was reached FROM, so the deduplicated
 * set of those vertices is exactly the starts with at least one edge passing the filters — which is what the `where`
 * counts, each start once. `outE(E).has(w, 0).outV().dedup().count()` built a traverser per edge and a dedup set
 * (324 ms at 200,000 vertices / fanout 8); the `where` takes the edge-filter existence test.
 *
 * ONLY from `V()` through VERTEX FILTERS (each start appears once and stays a vertex), only `has` filters on the
 * edges, only the matching endpoint step (`outE` → `outV`, `inE` → `inV`; a `bothE` / `otherV` pair reaches the far
 * end, a different set), a bare `dedup()` and a bare global `count()`.
 */
import type { Plan, Step } from '../ast.js';
import { withSteps } from '../ast.js';
import { planOf } from './union-count-split.js';
import { bare } from './walk-count-reduce.js';

const VERTEX_FILTERS = new Set(['hasLabel', 'has', 'hasKey', 'hasNot', 'hasId']);
const BACK: Readonly<Record<string, string>> = { outE: 'outV', inE: 'inV' };

export const normalizeEdgeSourceDedup = (plan: Plan): Plan => {
  const { steps } = plan;
  const n = steps.length;

  if (n < 5 || steps[0].kind !== 'V' || !bare(steps[0])) {
    return plan;
  }

  const hop = steps.findIndex((s, i) => i > 0 && !VERTEX_FILTERS.has(s.kind));
  const edge = steps[hop];
  const back = edge === undefined ? undefined : BACK[edge.kind];
  const [endpoint, dedup, count] = steps.slice(n - 3);

  if (
    hop < 1 ||
    back === undefined ||
    !bare(edge, ['labels']) ||
    endpoint.kind !== back ||
    !bare(endpoint) ||
    dedup.kind !== 'dedupe' ||
    !bare(dedup) ||
    count.kind !== 'count' ||
    !bare(count)
  ) {
    return plan;
  }

  const filters = steps.slice(hop + 1, n - 3);

  if (!filters.every((s) => s.kind === 'has' && bare(s, ['key', 'pred']))) {
    return plan;
  }

  const where: Step = { kind: 'where', plan: planOf([edge, ...filters]) };

  return withSteps(plan, [...steps.slice(0, hop), where, count]);
};
