import { describe, expect, test } from 'bun:test';

/**
 * Item 3546: a one-hop start-keyed `collect` of the far end (`detectStartKeyedCollect`). ORACLE: the same query
 * through a `WITH a, b, abs(1) AS one` (the general path). Rows compare as a multiset, but each LIST compares
 * POSITIONALLY: the rung claims the general path's own element order, which the cross-engine fuzzers rely on. The
 * fixture has self-loops, parallel edges, a multi-label edge, null and missing values, and groups merging several
 * starts (so the concatenation order across starts is checked).
 */
import { Graph } from '@lenke/core';

import { startKeyedCollectRunsForTest } from '../../executor/aggregate/start-keyed-collect.js';
import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    const props: Record<string, unknown> = { k: i % 4 };

    if (i % 7 !== 3) {
      props.n = i === 11 ? null : (i * 5) % 17;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  for (let e = 0; e < 90; e += 1) {
    const i = (e * 7) % 24;
    let to = (i * 5 + 1 + Math.floor(e / 24)) % 24;

    if (e % 9 === 0) {
      to = i;
    }

    if (e % 13 === 5) {
      to = (i + 1) % 24;
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: e === 17 ? ['E', 'F'] : [e % 4 === 0 ? 'F' : 'E'],
      properties: { w: e % 5 },
    });
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH a, b, abs(1) AS one RETURN ');
const bag = (text: string): string[] => [...query(g, text)].map((r) => JSON.stringify(r)).sort();
const runs = (text: string): number => {
  const before = startKeyedCollectRunsForTest();

  expect([...query(g, text)].length).toBeGreaterThan(0);

  return startKeyedCollectRunsForTest() - before;
};

const CASES = [
  'MATCH (a:Q)-[:E]->(b) RETURN a.n AS n, collect(b.n) AS f',
  'MATCH (a)-[:E]->(b) RETURN a.k AS k, collect(b.n) AS f',
  'MATCH (a:Q)<-[:E]-(b) RETURN a.k AS k, collect(b.n) AS f',
  'MATCH (a)-[r:F]->(b) RETURN collect(b.k) AS ks, a.k % 2 AS k, collect(b.n + 1) AS ns',
  'MATCH (a:P)-[:E]->(b) RETURN a AS a, collect(b) AS bs',
  'MATCH WALK (a)-[:E]->(b) RETURN a.k AS k, collect(b.n) AS f',
  // Item 3552: the percentiles, finished by the general path's own `aggregateOverValues`.
  'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, percentile_cont(b.n, 0.5) AS p',
  'MATCH (a)-[:E]->(b) RETURN a.k AS k, percentile_disc(b.n, 0.9) AS p, collect(b.k) AS ks',
  'MATCH (a)<-[:E]-(b) RETURN percentile_cont(b.n, 0.25) AS lo, a.n AS n, percentile_cont(b.n, 1) AS hi',
];

describe('a one-hop start-keyed collect (item 3546)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(bag(text)).toStrictEqual(bag(oracleOf(text)));
      expect(runs(text)).toBe(1);
    });
  }

  test('sorted and paged spellings ride the same rung (groupedSortedOrPaged)', () => {
    const text = 'MATCH (a)-[:E]->(b) RETURN a.k AS k, collect(b.n) AS f ORDER BY k DESC LIMIT 2';

    expect([...query(g, text)]).toStrictEqual([...query(g, oracleOf(text))]);
    expect(runs(text)).toBe(1);
  });

  test('declines: a far label, a WHERE, ACYCLIC, DISTINCT, a start-reading argument, a mixed aggregate', () => {
    for (const text of [
      'MATCH (a)-[:E]->(b:Q) RETURN a.k AS k, collect(b.n) AS f',
      'MATCH (a)-[:E]->(b) WHERE b.n > 2 RETURN a.k AS k, collect(b.n) AS f',
      'MATCH ACYCLIC (a)-[:E]->(b) RETURN a.k AS k, collect(b.n) AS f',
      'MATCH (a)-[:E]->(b) RETURN a.k AS k, collect(DISTINCT b.n) AS f',
      'MATCH (a)-[:E]->(b) RETURN a.k AS k, collect(a.n) AS f',
      'MATCH (a)-[:E]->(b) RETURN a.k AS k, collect(b.n) AS f, count(*) AS c',
      // Item 3552: a percentile of the START end stays the general path's.
      'MATCH (a)-[:E]->(b) RETURN a.k AS k, percentile_cont(a.n, 0.5) AS p',
    ]) {
      expect(runs(text)).toBe(0);
      expect(bag(text)).toStrictEqual(bag(oracleOf(text)));
    }
  });

  test('an argument that RAISES raises alike', () => {
    const run = (text: string): string => {
      try {
        return JSON.stringify(bag(text));
      } catch (error) {
        return `raised ${(error as Error).message}`;
      }
    };
    const text = 'MATCH (a)-[:E]->(b) RETURN a.k AS k, collect(10 / b.k) AS f';

    expect(run(text)).toStartWith('raised');
    expect(run(text)).toBe(run(oracleOf(text)));
  });
});
