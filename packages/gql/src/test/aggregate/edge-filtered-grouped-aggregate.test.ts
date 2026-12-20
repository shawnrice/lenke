import { describe, expect, test } from 'bun:test';

/**
 * Item 3286: `MATCH (a[:L])-[r:T]->(b[:M]) WHERE <reads only r> RETURN <a|b>.k, <aggregates over a or b…> [ORDER BY]`
 * as the edge-filtered walk with the engine's own accumulators. Each shape's ROUTE value and full answer must equal,
 * as a MULTISET keeping each row's column order (and POSITIONALLY under ORDER BY), the general path reached through a
 * `WITH a, b` the rung refuses. Values are integers, so a sum is exact in any order. The fixture has repeated keys, a
 * stored null and absent keys and values, edges whose weight is stored null or absent, a self-loop, parallel edges, a
 * second edge type, and starts whose every edge fails.
 */
import { Graph } from '@lenke/core';

import { detectEdgeFilteredGroupedAggregate } from '../../executor/aggregate/edge-filtered-grouped-count.js';
import { compileClause, type compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const clausesOf = (text: string): Linear['clauses'] => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return ((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear).clauses;
};

const routeOf = (text: string) => {
  const clauses = clausesOf(text);

  return detectEdgeFilteredGroupedAggregate(clauses, clauses.map(compileClause));
};

const build = (strings: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    if (i % 6 === 1) {
      properties.n = null;
    } else if (i % 7 !== 3) {
      properties.n = strings && i === 9 ? 'x' : (i * 37) % 23;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : e % 5 },
    });
  };

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);

    if (i % 2 === 0) {
      edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
    }
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('a grouped aggregate over a hop with an edge filter (item 3286)', () => {
  const g = build(false);
  const anchors = ['(a:P)', '(a:Q)', '(a)'];
  const hops = ['-[r:E]->(b)', '-[r:E]->(b:Q)', '<-[r:E]-(b)', '-[r:F]->(b)'];
  const wheres = ['r.w > 2', 'r.w IS NULL', 'r.w > 100'];
  const rets = [
    'a.k AS k, sum(b.n) AS s',
    'sum(b.n) AS s, a.k AS k, count(*) AS c',
    'a.k AS k, avg(b.n) AS m, min(b.n) AS lo, max(a.n) AS hi',
    'b.k AS k, sum(a.n) AS s, count(b.n) AS c',
  ];

  for (const anchor of anchors) {
    for (const hop of hops) {
      for (const where of wheres) {
        for (const ret of rets) {
          const head = `MATCH ${anchor}${hop} WHERE ${where}`;
          const text = `${head} RETURN ${ret}`;

          test(text, () => {
            const want = bag(query(g, `${head} WITH a, b RETURN ${ret}`));
            const route = routeOf(text);

            expect(route).not.toBeNull();
            expect(bag(route!(g, {}))).toEqual(want);
            expect(bag(query(g, text))).toEqual(want);
          });
        }
      }
    }
  }

  test('ORDER BY: positional', () => {
    const head = 'MATCH (a:P)-[r:E]->(b) WHERE r.w > 1';
    const ret = 'a.k AS k, sum(b.n) AS s ORDER BY s DESC, k';
    const want = query(g, `${head} WITH a, b RETURN ${ret}`);

    expect(routeOf(`${head} RETURN ${ret}`)!(g, {})).toEqual(want);
    expect(query(g, `${head} RETURN ${ret}`)).toEqual(want);
  });

  test('not vacuous: groups exist, and some hold a null n', () => {
    const rows = query(
      g,
      'MATCH (a:P)-[r:E]->(b) WHERE r.w > 2 RETURN a.k AS k, count(*) AS c, count(b.n) AS d',
    );

    expect(rows.length).toBeGreaterThan(1);
    expect(rows.some((r) => (r.c as number) > (r.d as number))).toBe(true);
  });

  test('a string under sum fails the same way on both paths', () => {
    const h = build(true);
    const text = 'MATCH (a:P)-[r:E]->(b) WHERE r.w >= 0 RETURN a.k AS k, sum(b.n) AS s';
    const general = (): unknown =>
      query(h, 'MATCH (a:P)-[r:E]->(b) WHERE r.w >= 0 WITH a, b RETURN a.k AS k, sum(b.n) AS s');
    let message = '';

    try {
      general();
    } catch (error) {
      ({ message } = error as Error);
    }

    expect(message).not.toBe('');
    expect(() => routeOf(text)!(h, {})).toThrow(message);
  });

  test('declines: collect, a lone key, an edge-id pin, an end-reading WHERE, undirected, a page, a two-hop pattern, a returned r', () => {
    for (const text of [
      'MATCH (a:P)-[r:E]->(b) WHERE r.w > 2 RETURN a.k AS k, collect(b.n) AS xs',
      'MATCH (a:P)-[r:E]->(b) WHERE r.w > b.n RETURN a.k AS k, sum(b.n) AS s',
      'MATCH (a:P)-[r:E]-(b) WHERE r.w > 2 RETURN a.k AS k, sum(b.n) AS s',
      'MATCH (a:P)-[r:E]->(b) WHERE r.w > 2 RETURN a.k AS k, sum(b.n) AS s LIMIT 2',
      'MATCH (a:P)-[r:E]->(b)-[:E]->(c) WHERE r.w > 2 RETURN a.k AS k, sum(b.n) AS s',
      'MATCH (a:P)-[r:E]->(b) WHERE r.w > 2 RETURN a.k AS k, sum(r.w) AS s',
      'MATCH (a:P)-[r:E]->(b) RETURN a.k AS k, sum(b.n) AS s',
      'MATCH (a:P)-[r:E]->(b) WHERE r.w > 2 RETURN a.k AS k',
      "MATCH (a:P)-[r:E]->(b) WHERE element_id(r) IN ['e2'] RETURN a.k AS k, sum(b.n) AS s",
    ]) {
      expect(routeOf(text)).toBeNull();
    }
  });
});

// Item 3644: a `WHERE` that is ONE cross-end comparison (`a.n < b.n`, either side order) through the same walk. ORACLE:
// `WITH a, b, abs(1) AS one`, which no rewrite folds away (item 3604 found a bare `WITH` can be).
describe('a grouped aggregate over a hop with a cross-end comparison (item 3644)', () => {
  const g = build(false);
  const anchors = ['(a:P)', '(a:Q)', '(a)'];
  const hops = ['-[:E]->(b)', '-[r:E]->(b)', '<-[:E]-(b)', '-[:F]->(b)'];
  const wheres = ['a.n < b.n', 'b.n >= a.n', 'a.k = b.k', 'a.n <> b.k'];
  const rets = [
    'a.k AS k, sum(b.n) AS s',
    'a.k AS k, avg(b.n) AS m, min(b.n) AS lo, max(a.n) AS hi, count(*) AS c',
    'b.k AS k, sum(a.n) AS s, count(b.n) AS c',
  ];

  for (const anchor of anchors) {
    for (const hop of hops) {
      for (const where of wheres) {
        for (const ret of rets) {
          const head = `MATCH ${anchor}${hop} WHERE ${where}`;
          const text = `${head} RETURN ${ret}`;

          test(text, () => {
            const want = bag(query(g, `${head} WITH a, b, abs(1) AS one RETURN ${ret}`));
            const route = routeOf(text);

            expect(route).not.toBeNull();
            expect(bag(route!(g, {}))).toEqual(want);
            expect(bag(query(g, text))).toEqual(want);
          });
        }
      }
    }
  }

  test('not vacuous: the comparison drops some edges and keeps others', () => {
    const all = query(g, 'MATCH (a:P)-[:E]->(b) RETURN count(*) AS c')[0].c as number;
    const kept = query(g, 'MATCH (a:P)-[:E]->(b) WHERE a.n < b.n RETURN count(*) AS c')[0]
      .c as number;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(all);
  });

  test('a string compared and summed fails the same way on both paths', () => {
    const h = build(true);
    const text = 'MATCH (a:P)-[:E]->(b) WHERE a.k <= b.k RETURN a.k AS k, sum(b.n) AS s';
    let message = '';

    try {
      query(
        h,
        'MATCH (a:P)-[:E]->(b) WHERE a.k <= b.k WITH a, b, abs(1) AS one RETURN a.k AS k, sum(b.n) AS s',
      );
    } catch (error) {
      ({ message } = error as Error);
    }

    expect(message).not.toBe('');
    expect(() => routeOf(text)!(h, {})).toThrow(message);
  });

  test('declines: a conjunction, a single-end comparison, a literal comparison, a labelled far end', () => {
    for (const text of [
      // A labelled far end: the general path orients from it, so its row order is far-driven.
      'MATCH (a:P)-[:E]->(b:Q) WHERE a.n < b.n RETURN a.k AS k, sum(b.n) AS s',
      'MATCH (a:P)-[:E]->(b) WHERE a.n < b.n AND a.k = 1 RETURN a.k AS k, sum(b.n) AS s',
      'MATCH (a:P)-[:E]->(b) WHERE a.n < a.k RETURN a.k AS k, sum(b.n) AS s',
      'MATCH (a:P)-[:E]->(b) WHERE b.n > 3 RETURN a.k AS k, sum(b.n) AS s',
    ]) {
      expect(routeOf(text)).toBeNull();
    }
  });
});
