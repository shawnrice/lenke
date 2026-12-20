/**
 * Item 3105: a ONE-hop ordered page off the level walk — `MATCH (a)-[:E]->(z) RETURN z ORDER BY z.n LIMIT 10` and its
 * output-column twins (`RETURN z.n ORDER BY z.n LIMIT 10`).
 *
 * Items 2920 / 2922 / 3094 answer these pages for three hops and up and for two hops: every path ending at one far
 * vertex yields the same far-only row, so the page is the far vertices' rows in sort order, each repeated up to its
 * walk multiplicity. Item 3094 left one hop "to the one-hop rungs", and `hopProjection` there builds a row per EDGE
 * and sorts them: 1,377 ms for a ten-row page at 200,000 nodes / fanout 8 on a mixed schema. This is the same page at
 * one segment, the same two branches as `detectHop2OrderedProjection` (a hidden element-property key through
 * `hiddenKeyPage`, an output-column key through `orderedLevelRows`), placed AHEAD of `detectHopProjection` in its slot.
 * A decline at detection or at run time falls through to that rung.
 */
import type { Clause } from '../../ast.js';
import { orderedLevelRows } from '../aggregate/chain-fold-levels.js';
import type { CClause } from '../core.js';
import { csrAskedBefore, csrIsBuilt } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import { EDGE_DRIVEN_MIN_COVERAGE, labelCoverage } from '../labels.js';
import type { RowsFn } from '../match/hop-projection.js';
import { outputColumnSorts, sortableColumn, sortedRows } from '../ordered-rows.js';
import { hiddenKeyPage } from './hidden-key-page.js';

const ONE_HOP: readonly [number, number] = [1, 1];

/**
 * A START that the old rung reaches more cheaply than a whole-graph walk: a gate on it (inline properties, a node
 * `WHERE`, a clause `WHERE` reading it). Measured: `(a:P {n: 5})` 18.6 ms cold / 5.8 warm on the edge-row rung, 225 /
 * 14 here, because the level walk is O(|V| + |E|) whatever the start admits.
 */
const gatedStart = (m: Clause): boolean => {
  if (m.kind !== 'match' || m.patterns.length !== 1) {
    return true;
  }

  const [{ start }] = m.patterns;

  return (
    (start.properties?.length ?? 0) > 0 ||
    start.where !== undefined ||
    (start.variable !== undefined &&
      m.where !== undefined &&
      freePredicateVars(m.where).has(start.variable))
  );
};

const detectPage = (clauses: readonly Clause[], compiled: readonly CClause[]): RowsFn | null => {
  const [m, ret] = clauses;

  if (
    clauses.length !== 2 ||
    ret.kind !== 'return' ||
    (ret.projection.orderBy?.length ?? 0) === 0 ||
    gatedStart(m)
  ) {
    return null;
  }

  const cols = ret.projection.items.map(sortableColumn);
  const plan = outputColumnSorts(ret, cols);

  if (plan === null) {
    return hiddenKeyPage(clauses, compiled, ret, cols, ONE_HOP);
  }

  if (plan?.limit === undefined || plan.page !== undefined) {
    return null;
  }

  return sortedRows(
    orderedLevelRows(clauses, compiled, plan, plan.skip + plan.limit, ONE_HOP),
    plan,
  );
};

/**
 * Item 3157: this rung's OWN crossover, measured by a sweep (`packages/native/probes/gql-hop1-page-coverage-3157.ts`, 200,000
 * vertices / fanout 8). The bucket route costs ~8 µs per start and this page a flat ~12 ms, so they cross near 1,500
 * starts, 0.75%:
 *
 *     start coverage   0     0.1%   1%     5%     10%    33%    50%
 *     bucket route     0.0   1.7    16.2   56.7   120.9  350.6  (41.6: already the page)
 *     this page        8.6   12.0   11.9   23.1   25.8   33.9   39.3
 *
 * It borrowed `EDGE_DRIVEN_MIN_COVERAGE` (0.4), the edge-driven walk's and the CSR far label's crossover, priced
 * against an EMPTY bucket only, so every label between 0.75% and 40% took the slower route, up to 10x slower at a third.
 */
const HOP1_PAGE_MIN_COVERAGE = 0.0075;

/**
 * The page, behind a RUN-TIME breadth test on the start label: under `HOP1_PAGE_MIN_COVERAGE` the old rung, which
 * walks only the label's bucket, wins (an empty `(a:X)` bucket read 0.0 ms warm there and 8.6 here). `null` falls
 * through to it.
 */
export const detectHop1LevelPage = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const page = detectPage(clauses, compiled);
  const [m] = clauses;
  const startLabel = m?.kind === 'match' ? m.patterns[0]?.start.label : undefined;

  if (page === null) {
    return null;
  }

  const seg = m?.kind === 'match' ? m.patterns[0]?.segments[0] : undefined;
  const type = seg?.rel.label?.kind === 'label' ? seg.rel.label.name : undefined;
  const forward = seg?.rel.direction !== 'in';
  const askKey = `hop1page:${startLabel?.kind === 'label' ? startLabel.name : '*'}:${type ?? '*'}:${forward ? '>' : '<'}`;

  return (graph, params) => {
    const coverage = startLabel === undefined ? 1 : labelCoverage(graph, startLabel);

    if (coverage === undefined || coverage < HOP1_PAGE_MIN_COVERAGE) {
      return null;
    }

    // Item 3157: in the band this item ADMITTED (0.75% up to the old 0.4), the bucket route's FIRST run can be cheap
    // (`RETURN z.n … LIMIT` read 123 ms cold there against this page's ~256, which builds the CSR), so a first ask in a
    // topology generation keeps it, unless the level walk's table is already built (item 3127's second-ask policy).
    // At and above 0.4 the rung behaves exactly as before.
    if (
      coverage < EDGE_DRIVEN_MIN_COVERAGE &&
      !(type !== undefined && csrIsBuilt(graph, forward, [type])) &&
      !csrAskedBefore(graph, askKey)
    ) {
      return null;
    }

    return page(graph, params);
  };
};
