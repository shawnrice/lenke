import { describe, expect, test } from 'bun:test';

/**
 * Item 3660: `MATCH (a[:L]) FOR x IN [<literals, parameters, or reads of a>] RETURN agg(<expr of x and a>)` folds over
 * one binding in the general path's row order (`detectForNodeAggregate`). ORACLE: the same query with `WITH a, abs(1) AS
 * one` before the FOR, four clauses the rung refuses, so the general path unwinds and aggregates. Compared with
 * `toEqual`, so a float `sum` / `avg` must match to the last bit (the order is the same, nothing re-associates) and a
 * `collect` positionally. The route is pinned on `forNodeAggregateRunsForTest`.
 */
import { Graph } from '@lenke/core';

import { forNodeAggregateRunsForTest } from '../../executor/aggregate/for-node-aggregate.js';
import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 45; i += 1) {
  const properties: Record<string, unknown> = { k: i % 4 };

  if (i % 7 !== 3) {
    // Non-integers, so a float sum's addition order would show in its last bits.
    properties.n = i * 0.1 + (i % 3) * 1e-7;
  }

  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
}

const CASES = [
  ['MATCH (a:Q)', '[1, 2]', 'sum(x * a.n)'],
  ['MATCH (a:Q)', '[0.3, -1.7, 2]', 'avg(x + a.n)'],
  ['MATCH (a:P)', '[1, null, 3]', 'count(x)'],
  ['MATCH (a:P)', '[1, null, 3]', 'sum(x * a.k)'],
  ['MATCH (a:Q)', '[a.n, a.k]', 'count(x)'],
  ['MATCH (a:Q)', '[a.n, a.k, 5]', 'max(x)'],
  ['MATCH (a:P)', '[a.k, -1]', 'min(x - a.k)'],
  ['MATCH (a:Q)', '[2, 1]', 'collect(x * a.k)'],
  ['MATCH (a)', '[$p, 1]', 'sum(x + a.k)'],
  ['MATCH (a:Missing)', '[1, 2]', 'sum(x * a.n)'],
  ['MATCH (a:Missing)', '[1, 2]', 'avg(x)'],
] as const;

describe('an aggregate over a FOR on a node scan (item 3660)', () => {
  for (const [head, list, agg] of CASES) {
    const text = `${head} FOR x IN ${list} RETURN ${agg} AS r`;

    test(text, () => {
      const params = { p: 0.25 };
      const before = forNodeAggregateRunsForTest();
      const got = query(g, text, params);

      expect(forNodeAggregateRunsForTest()).toBeGreaterThan(before);
      expect(got).toEqual(
        query(g, `${head} WITH a, abs(1) AS one FOR x IN ${list} RETURN ${agg} AS r`, params),
      );
    });
  }

  test('a raising argument raises the same way', () => {
    const outcome = (q: string): string => {
      try {
        return JSON.stringify(query(g, q));
      } catch (error) {
        return `raised: ${(error as Error).message}`;
      }
    };
    const want = outcome(
      "MATCH (a:Q) WITH a, abs(1) AS one FOR x IN [1, 'two'] RETURN sum(x * a.n) AS r",
    );

    expect(want.startsWith('raised:')).toBe(true);
    expect(outcome("MATCH (a:Q) FOR x IN [1, 'two'] RETURN sum(x * a.n) AS r")).toBe(want);
  });

  test('not vacuous: the sum is a non-integer, and nulls are dropped from the count', () => {
    const s = query(g, 'MATCH (a:Q) FOR x IN [1, 2] RETURN sum(x * a.n) AS r')[0].r as number;
    const c = query(g, 'MATCH (a:Q) FOR x IN [a.n, a.k] RETURN count(x) AS r')[0].r as number;
    const rows = query(g, 'MATCH (a:Q) RETURN count(*) AS r')[0].r as number;

    expect(Number.isInteger(s)).toBe(false);
    expect(c).toBeGreaterThan(rows);
    expect(c).toBeLessThan(2 * rows);
  });

  test('declines: ordinality, DISTINCT, count(*), a WHERE, a second item', () => {
    for (const text of [
      'MATCH (a:Q) FOR x IN [1, 2] WITH ORDINALITY i RETURN sum(x * i) AS r',
      'MATCH (a:Q) FOR x IN [1, 2] RETURN count(DISTINCT x) AS r',
      'MATCH (a:Q) FOR x IN [1, 2] RETURN count(*) AS r',
      'MATCH (a:Q) WHERE a.k = 1 FOR x IN [1, 2] RETURN sum(x) AS r',
      'MATCH (a:Q) FOR x IN [1, 2] RETURN sum(x) AS r, count(x) AS c',
    ]) {
      const before = forNodeAggregateRunsForTest();

      query(g, text);
      expect(forNodeAggregateRunsForTest()).toBe(before);
    }
  });
});
