import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { multiKeyNodeGroupRunsForTest } from '../../executor/aggregate/multi-key-node-group.js';
import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2617: `detectGroupedNodeAggregate` — joint-thinnest of the 33 detectors at ONE row of 5736
 * (item 2615's census), and it was hiding TWO wrong answers plus a second stale restriction.
 *
 * The rung answers `MATCH (n:L) RETURN n.k AS key, <aggregates…>` where the aggregates are not all
 * `count(*)`. `detectGroupedNodeCount` is only a TALLY — exactly two items, one of them `count(*)`,
 * bumping an integer — so anything else fell to a `Binding` per row. At 200,000 nodes (item 474):
 * `n.age AS k, count(*)` 2.9 ms against `n.age AS k, max(n.age)` **53.2** and
 * `n.age AS k, count(*), max(n.age)` **85.8** — 18x and 30x for the same grouping over the same
 * scan, TS-only (native answers all three in 1.0-1.4 ms).
 *
 * **THE FIRST WRONG ANSWER: A WRITTEN `GROUP BY` THAT NAMES A DIFFERENT KEY.** The rung groups by
 * the one non-aggregate item, so `sameGroupingExpr` must confirm an explicit `GROUP BY` names that
 * same expression. Without the check:
 *
 * ```text
 *   RETURN n.tag AS g, max(n.age) AS m GROUP BY n.age
 *       5 rows, grouped by age, pristine
 *       2 rows, grouped by TAG — the written GROUP BY silently ignored
 * ```
 *
 * **THE SECOND: TWO NON-AGGREGATE ITEMS.** `groupedAccs` admits exactly one key item; the second
 * one must send the shape to the general path. Without that check the output is not merely wrong
 * but malformed — the key column loses its NAME:
 *
 * ```text
 *   RETURN n.tag AS g, n.age AS a, max(n.age) AS m
 *       [{g: 'x', a: 7, m: 7}, …]        pristine, five rows
 *       [{'': 1, a: 7, m: 7}, …]         routed: `g` is gone and a column named '' holds 1
 * ```
 *
 * **THE STALE RESTRICTION (rule cxxiii, the second instance in two items).** The detector's
 * docstring said `sum`/`avg` "are NOT admitted" and that a grouped path taking `sum` only when
 * unfiltered "is a guard with no test … so it waits for a shape that can be demonstrated". Item 553
 * built exactly that guard: `groupedAccs` takes an `unfiltered` flag, and on an unfiltered scan the
 * whole `VALUES_AGGREGATES` set (`sum`, `avg`, `collect`, both stddevs, both percentiles) is
 * collected per group and finished through the general path's `aggregateOverValues`.
 * `RETURN n.tag, sum(n.age)` routes here. Corrected in place at this item.
 *
 * And the guard's own witness reproduces, which is why the fixture carries a RANGE INDEX on `age`
 * and values inserted out of order. Admitting a no-fold aggregate on a FILTERED scan gives:
 *
 * ```text
 *   WHERE n.age >= 5 RETURN n.tag, collect(n.age)    [5,7,9] / [6,8]  general path (index order)
 *                                                    [7,5,9] / [8,6]  routed  (scan order)
 * ```
 *
 * Under item 2404 a `collect` list's element order is the walk's and is NOT contracted, so that
 * difference is not itself a defect — but it is the measurable thing the flag exists to avoid, and
 * the route it changes IS asserted below.
 */
const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

const fires = (src: string): boolean => routes(src).includes('groupedNodeAggregate');

/** Two groups by `tag`, `age` inserted OUT of sorted order, and a RANGE INDEX so a seek reorders. */
const fixture = (): Graph => {
  const g = new Graph();

  for (const [id, tag, age] of [
    ['v1', 'x', 7],
    ['v2', 'y', 8],
    ['v3', 'x', 5],
    ['v4', 'y', 6],
    ['v5', 'x', 9],
  ] as [string, string, number][]) {
    g.addVertex({ id, labels: ['L'], properties: { tag, age } });
  }

  g.createIndex({ on: 'vertex', kind: 'range', keys: ['age'] });

  return g;
};

const M = 'MATCH (n:L) RETURN n.tag AS g, ';

describe('item 2617: detectGroupedNodeAggregate', () => {
  test('a grouped fold routes here, with or without a count(*) beside it', () => {
    expect(fires(`${M}max(n.age) AS m ORDER BY g`)).toBe(true);
    expect(query(fixture(), `${M}max(n.age) AS m ORDER BY g`)).toEqual([
      { g: 'x', m: 9 },
      { g: 'y', m: 8 },
    ]);

    expect(fires(`${M}count(*) AS c, max(n.age) AS m ORDER BY g`)).toBe(true);
    expect(query(fixture(), `${M}count(*) AS c, max(n.age) AS m ORDER BY g`)).toEqual([
      { g: 'x', c: 3, m: 9 },
      { g: 'y', c: 2, m: 8 },
    ]);

    // The TALLY's own shape compiles BOTH rungs; `groupCountShortcut` is consulted first.
    expect(routes(`${M}count(*) AS c ORDER BY g`)).toEqual([
      'groupCountShortcut',
      'groupedNodeAggregate',
    ]);
  });

  test('THE WRITTEN GROUP BY MUST NAME THIS KEY, or the rung must decline', () => {
    // Matching key: fires.
    expect(fires(`${M}max(n.age) AS m GROUP BY n.tag ORDER BY g`)).toBe(true);
    expect(query(fixture(), `${M}max(n.age) AS m GROUP BY n.tag ORDER BY g`)).toEqual([
      { g: 'x', m: 9 },
      { g: 'y', m: 8 },
    ]);

    // DIFFERENT key: declines, and the answer is grouped by `age` as written — five rows, not two.
    expect(fires(`${M}max(n.age) AS m GROUP BY n.age ORDER BY g`)).toBe(false);
    expect(query(fixture(), `${M}max(n.age) AS m GROUP BY n.age ORDER BY g`)).toHaveLength(5);
  });

  test('A SECOND NON-AGGREGATE ITEM: the one-key rung declines, item 3550 answers, and the key keeps its NAME', () => {
    const q = `${M}n.age AS a, max(n.age) AS m ORDER BY g`;

    // ITEM 3550 MOVED THIS PIN. It asserted the SLOT declined, because the one-key rung would mishandle a second key.
    // The slot now fires through item 3550's multi-key grouping; the one-key rung still declines, which the run
    // counter shows (the multi-key rung, not it, answered). The answer assertions below are unchanged.
    expect(fires(q)).toBe(true);

    const before = multiKeyNodeGroupRunsForTest();
    const rows = query(fixture(), q) as Record<string, unknown>[];

    expect(multiKeyNodeGroupRunsForTest()).toBe(before + 1);

    expect(rows).toHaveLength(5);
    // Routed, `g` vanishes and a column named '' appears — assert the KEY is present and named.
    expect(Object.keys(rows[0]).sort()).toEqual(['a', 'g', 'm']);
    expect(rows[0].g).toBe('x');
  });

  test('THE STALE RESTRICTION: the no-fold aggregates ARE admitted, but only UNFILTERED', () => {
    expect(fires(`${M}sum(n.age) AS s ORDER BY g`)).toBe(true);
    expect(query(fixture(), `${M}sum(n.age) AS s ORDER BY g`)).toEqual([
      { g: 'x', s: 21 },
      { g: 'y', s: 14 },
    ]);

    expect(fires(`${M}collect(n.age) AS l ORDER BY g`)).toBe(true);

    // A clause `WHERE` makes the scan filtered, so both refuse — the index could seed the scan and
    // the values would reach their groups in a different order.
    const filtered = 'MATCH (n:L) WHERE n.age >= 5 RETURN n.tag AS g, ';

    expect(fires(`${filtered}sum(n.age) AS s ORDER BY g`)).toBe(false);
    expect(fires(`${filtered}collect(n.age) AS l ORDER BY g`)).toBe(false);
    expect(query(fixture(), `${filtered}sum(n.age) AS s ORDER BY g`)).toEqual([
      { g: 'x', s: 21 },
      { g: 'y', s: 14 },
    ]);
  });

  test('a DISTINCT aggregate declines; a LIMIT is admitted (item 3540)', () => {
    // `foldFor` has had a DISTINCT arm since item 1049; `groupedAccs` refuses it anyway.
    expect(fires(`${M}count(DISTINCT n.age) AS c ORDER BY g`)).toBe(false);
    expect(query(fixture(), `${M}count(DISTINCT n.age) AS c ORDER BY g`)).toEqual([
      { g: 'x', c: 3 },
      { g: 'y', c: 2 },
    ]);

    // ITEM 3540 MOVED THIS PIN: a window is applied to the finished group rows, so a LIMIT fires.
    // It read "paging is the tally's business (items 190, 199)" and sent the page to the general
    // path at 6x. `grouped-node-aggregate-window.test.ts` checks the answers.
    expect(fires(`${M}max(n.age) AS m ORDER BY g LIMIT 1`)).toBe(true);
    expect(query(fixture(), `${M}max(n.age) AS m ORDER BY g LIMIT 1`)).toHaveLength(1);
  });
});

/*
 * ELEVEN MUTANTS ARE MASKED, and the reasons group into three kinds (rule cx):
 *
 *   ARITY, masked by a DOWNSTREAM requirement — dropping `items.length < 2` reaches `groupedAccs`,
 *   which needs a key item and an aggregate, so a one-item projection declines there instead. Rule
 *   cxxiv's "the claim needs the other arity" does not help here: BOTH one-item shapes (a lone key,
 *   a lone aggregate) are refused further down.
 *
 *   SHAPES `compileLinear` NEVER OFFERS — `proj.star` (a `RETURN *` is not an aggregating
 *   projection), `proj.distinct`, `having` (only `SELECT` sets it), `skip`, the pattern's
 *   `segments`/`pathVar` (a hop is a different detector's shape), a label EXPRESSION, `m.optional`,
 *   and `rowLocal` (a non-row-local argument is refused before this detector sees the clause).
 *
 *   REFUSED AGAIN DOWNSTREAM — `groupedAccs`' star check (`count` is the only star-taking
 *   aggregate the parser admits) and the key's `e.variable !== nodeVar` test (a property of an
 *   unbound variable does not parse into this shape at all).
 */
