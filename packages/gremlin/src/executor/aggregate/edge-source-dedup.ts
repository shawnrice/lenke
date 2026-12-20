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
import type { Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { planOf } from '../branch/union-count-split.js';
import { bare } from './walk-count-reduce.js';

const VERTEX_FILTERS = new Set(['hasLabel', 'has', 'hasKey', 'hasNot', 'hasId']);
const BACK: Readonly<Record<string, string>> = { outE: 'outV', inE: 'inV' };

export const normalizeEdgeSourceDedup = (plan: Plan): Plan => {
  const { steps } = plan;
  const n = steps.length;

  if (steps[0]?.kind === 'E') {
    return edgeStartEndpointDedup(plan);
  }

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

const FROM_ENDPOINT: Readonly<Record<string, 'outE' | 'inE' | 'bothE'>> = {
  outV: 'outE',
  inV: 'inE',
  bothV: 'bothE',
};

/**
 * Item 3380: `E()[.hasLabel(T…)][.has(…)…].outV|inV|bothV().dedup().count()` is
 * `V().where(outE|inE|bothE(T…).has(…)…).count()`, and is normalized to it.
 *
 * WHY: every edge's `outV()` is a vertex with that edge among its OUT edges (`inV()` its in edges), so the deduplicated
 * set of the passing edges' endpoints is exactly the vertices with at least one passing edge in that direction. For
 * `bothV()` it is both endpoints, so the vertices with a passing edge in EITHER direction, which is `bothE`'s
 * existence. A `hasLabel(T…)` on the edges is the edge hop's labels: an edge passes it when it carries one of them, and
 * the hop lists exactly those edges.
 *
 * Census AV5 `E().has(w, lt(2)).outV().dedup().count()` built a traverser per passing edge (640,000) and a dedup set:
 * 100 ms at 200,000 vertices / fanout 8. The `where` takes item 3184's edge-filter existence, which stops at each
 * vertex's first passing edge. ONLY a bare `E()` (no ids), at most one bare `hasLabel` (non-empty) and bare `has`
 * filters, a bare endpoint step, a bare `dedup()` and a bare global `count()`.
 */
const edgeStartEndpointDedup = (plan: Plan): Plan => {
  const { steps } = plan;
  const n = steps.length;
  const [endpoint, dedup, count] = steps.slice(n - 3);
  const hop = endpoint === undefined ? undefined : FROM_ENDPOINT[endpoint.kind];
  const filters = steps.slice(1, n - 3);
  const labelSteps = filters.filter((s) => s.kind === 'hasLabel');
  const [label] = labelSteps;

  if (
    n < 4 ||
    !bare(steps[0]) ||
    hop === undefined ||
    !bare(endpoint) ||
    dedup.kind !== 'dedupe' ||
    !bare(dedup) ||
    count.kind !== 'count' ||
    !bare(count) ||
    labelSteps.length > 1 ||
    (label?.kind === 'hasLabel' && (!bare(label, ['labels']) || label.labels.length === 0)) ||
    !filters.every((s) => s.kind === 'hasLabel' || (s.kind === 'has' && bare(s, ['key', 'pred'])))
  ) {
    return plan;
  }

  const edge: Step = { kind: hop, labels: label?.kind === 'hasLabel' ? label.labels : [] };
  const where: Step = {
    kind: 'where',
    plan: planOf([edge, ...filters.filter((s) => s.kind === 'has')]),
  };

  return withSteps(plan, [{ kind: 'V' }, where, count]);
};
