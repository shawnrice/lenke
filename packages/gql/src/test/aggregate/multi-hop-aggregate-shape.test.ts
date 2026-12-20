import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2616: `detectMultiHopAggregate` — the thinnest of the 33 GQL detectors, and its docstring's
 * admission claim had gone stale.
 *
 * The rung answers one hop under TWO OR MORE aggregates. `detectHopAggregate` refuses
 * `items.length !== 1`, so a pair fell to the general path, which materializes a `Binding` per
 * EDGE: at 200k nodes over 1M edges (item 472) `max(b.age)` alone is 153 ms and
 * `count(*), max(b.age)` is **668** — a 4.3x lever held by ONE row of 5736.
 *
 * **ITEM 2615's BODY-DISABLE CENSUS over all 33 detectors put it joint-last** (rows failed of 5736):
 *
 * ```text
 *   nodeProjection 47  chainProjection 42  hopProjection 38  countShortcut 31  chainFoldLevels 16
 *   reachableShortcut 16  varLengthCount 12  optionalHopProjection 11  chainFoldedAggregate 9
 *   nodeAggregate 9  optionalOrderedProjection 8  distinctCount 8  distinctProjection 7
 *   chainDistinctLevels 7  groupedHopAggregate 6  chainStarCount 5  nodeDistinctProjection 5
 *   chainGroupedLevels 4  chainOrderedProjection 4  hopAggregate 4  forCount 4  forProjection 3
 *   chainGroupedCount 3  hopDistinctProjection 3  groupedHopCount 3  groupedNodeCount 3
 *   multiNodeAggregate 3  shortestEndpointCount 3  chainPagedProjection 2  optionalHopCount 2
 *   optionalGroupedHopCount 2  groupedNodeAggregate 1  multiHopAggregate 1
 * ```
 *
 * **THE STALE CLAIM.** The docstring said the admission set "is `foldFor`'s, UNCHANGED", so that
 * `sum`/`avg` "do not [qualify] and are refused here". They are NOT refused: `hopAccFor`, extracted
 * at item 552, admits them through a SECOND path — `ORDER_SENSITIVE_AGGREGATES` plus the two
 * percentiles — and sets `orderSensitive`, which forces the start-driven walk (item 551) so the
 * order they fold in is the general path's. `sum(b.k), max(b.k)` routes here and answers 16. The
 * restriction the comment advertised was removed by the extraction and the comment was not.
 *
 * Of the thirteen mutants, SIX move the route; the rest are masked and the reasons are recorded at
 * the end of this file.
 */
const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

const fires = (src: string): boolean => routes(src).includes('multiHopAggregate');

/** Three far endpoints under one `:A`, plus a `:B` self-loop. */
const fixture = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['A'], properties: { k: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['B'], properties: { k: 5 } });
  const c = g.addVertex({ id: 'c', labels: ['B'], properties: { k: 9 } });
  const d = g.addVertex({ id: 'd', labels: ['B'], properties: { k: 2 } });

  g.addEdge({ id: 'e1', from: a, to: b, labels: ['E'], properties: {} });
  g.addEdge({ id: 'e2', from: a, to: c, labels: ['E'], properties: {} });
  g.addEdge({ id: 'e3', from: a, to: d, labels: ['E'], properties: {} });
  g.addEdge({ id: 'e4', from: d, to: d, labels: ['E'], properties: {} });

  return g;
};

const HOP = 'MATCH (a:A)-[:E]->(b:B) ';

describe('item 2616: detectMultiHopAggregate', () => {
  test('two foldable aggregates route here, and a count(*) rides along as a ROW COUNTER', () => {
    expect(fires(`${HOP}RETURN max(b.k) AS a, min(b.k) AS b`)).toBe(true);
    expect(query(fixture(), `${HOP}RETURN max(b.k) AS a, min(b.k) AS b`)).toEqual([{ a: 9, b: 2 }]);

    // `count(*)` needs no projected column — `foldFor` refuses a star, so it becomes a `rows` acc.
    expect(fires(`${HOP}RETURN count(*) AS c, max(b.k) AS m`)).toBe(true);
    expect(query(fixture(), `${HOP}RETURN count(*) AS c, max(b.k) AS m`)).toEqual([{ c: 3, m: 9 }]);

    // `count(x)` is the argument-taking twin and folds normally.
    expect(fires(`${HOP}RETURN max(b.k) AS m, count(b.k) AS n`)).toBe(true);
    expect(query(fixture(), `${HOP}RETURN max(b.k) AS m, count(b.k) AS n`)).toEqual([
      { m: 9, n: 3 },
    ]);
  });

  test('THE STALE CLAIM: sum and collect are ADMITTED, through hopAccFor second path', () => {
    // The docstring said these were refused. They are admitted and forced onto the start-driven
    // walk instead, which is what keeps the fold order the general path's.
    expect(fires(`${HOP}RETURN sum(b.k) AS s, max(b.k) AS m`)).toBe(true);
    expect(query(fixture(), `${HOP}RETURN sum(b.k) AS s, max(b.k) AS m`)).toEqual([
      { s: 16, m: 9 },
    ]);

    expect(fires(`${HOP}RETURN collect(b.k) AS l, max(b.k) AS m`)).toBe(true);
    // `collect`'s element order is the walk's and is NOT contracted (item 2404) — only its
    // membership is asserted here.
    const [row] = query(fixture(), `${HOP}RETURN collect(b.k) AS l, max(b.k) AS m`) as {
      l: number[];
      m: number;
    }[];

    expect([...row.l].sort((x, y) => x - y)).toEqual([2, 5, 9]);
    expect(row.m).toBe(9);
  });

  test('THE ARITY FLOOR: a ONE-item shape is left to its own rung', () => {
    // "The two rungs are disjoint by ARITY, so this cannot regress the shape that one claims."
    // Dropping the floor to `< 1` makes this rung willing on a one-item hop aggregate as well.
    expect(fires(`${HOP}RETURN max(b.k) AS m`)).toBe(false);
    expect(query(fixture(), `${HOP}RETURN max(b.k) AS m`)).toEqual([{ m: 9 }]);
  });

  test('a DISTINCT aggregate refuses', () => {
    // `hopAccFor` refuses `e.distinct` outright, even though `foldFor` has had a DISTINCT arm
    // since item 1049.
    expect(fires(`${HOP}RETURN count(DISTINCT b.k) AS c, max(b.k) AS m`)).toBe(false);
    expect(query(fixture(), `${HOP}RETURN count(DISTINCT b.k) AS c, max(b.k) AS m`)).toEqual([
      { c: 3, m: 9 },
    ]);
  });

  test('PAGING and a sort on an INPUT expression each refuse', () => {
    // Item 3242 drops OFFSET 0 / LIMIT 1 on a one-row aggregate first, so these pages are ones it keeps.
    expect(fires(`${HOP}RETURN max(b.k) AS m, min(b.k) AS n OFFSET 1`)).toBe(false);
    expect(fires(`${HOP}RETURN max(b.k) AS m, min(b.k) AS n ORDER BY m LIMIT 0`)).toBe(false);

    // `sortsOnOutputOnly`: an `ORDER BY` naming the aggregate EXPRESSION rather than its output
    // alias refuses, because the synthesised return drops the sort.
    expect(fires(`${HOP}RETURN max(b.k) AS m, min(b.k) AS n ORDER BY max(b.k)`)).toBe(false);
    expect(query(fixture(), `${HOP}RETURN max(b.k) AS m, min(b.k) AS n ORDER BY max(b.k)`)).toEqual(
      [{ m: 9, n: 2 }],
    );
  });
});

/*
 * SEVEN MUTANTS ARE MASKED, and the reason differs per gate (rule cx):
 *
 *   `proj.star`                     — a `RETURN *` is not an aggregating projection, so
 *                                     `compileLinear` never offers this shape to this detector.
 *   `proj.groupKeys.length !== 0`   — a grouped shape routes to `groupedHopAggregate`; with EITHER
 *   `e.kind !== 'func'`               this gate or the non-func gate dropped it still does not
 *                                     reach here, so NEITHER can be isolated by a route. Two
 *                                     DIFFERENT gates in front of one shape — rule cxviii's
 *                                     pattern with distinct gates rather than a duplicated one.
 *   `synthItems.length === 0`       — an all-`count(*)` pair declines somewhere downstream too, so
 *                                     opening this gate changes no route.
 *   `allExtrema`                    — the self-loop decline it re-arms lives in the WALK, not here;
 *                                     a two-loop `:B` fixture would be needed and a route cannot
 *                                     see it.
 *   `orderSensitive`                — selects WHICH walk, not WHETHER to route, and both walks
 *                                     answer the same on any fixture tried.
 *   `hopAccFor`'s star check        — `count` is the only star-taking aggregate the parser admits
 *                                     here, so widening it reaches nothing.
 */
