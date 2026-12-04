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
import type { Clause } from '../ast.js';
import { orderedLevelRows } from './chain-fold-levels.js';
import type { CClause } from './core.js';
import { freePredicateVars } from './expr-analysis.js';
import { hiddenKeyPage } from './hidden-key-page.js';
import type { RowsFn } from './hop-projection.js';
import { EDGE_DRIVEN_MIN_COVERAGE, labelCoverage } from './labels.js';
import { outputColumnSorts, sortableColumn, sortedRows } from './ordered-rows.js';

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
 * The page, behind a RUN-TIME breadth test on the start label: under `EDGE_DRIVEN_MIN_COVERAGE` (item 1941's
 * constant) the old rung, which walks only the label's bucket, wins (an empty `(a:X)` bucket read 0.0 ms warm there
 * and 8.8 here). `null` falls through to it.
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

  return (graph, params) => {
    const coverage = startLabel === undefined ? 1 : labelCoverage(graph, startLabel);

    return coverage === undefined || coverage < EDGE_DRIVEN_MIN_COVERAGE
      ? null
      : page(graph, params);
  };
};
