import { describe, expect, test } from 'bun:test';

/**
 * Item 3285: `MATCH (a[:L])-[r:T]->(b[:M]) WHERE <reads only r> RETURN <a|b>.k, count(*)` — the REQUIRED twin of item
 * 2993's edge-filtered grouped hop count. Each shape's ROUTE value and full answer must equal, as a MULTISET, the
 * general path reached through a `WITH a, b` that the rung refuses (three clauses). The fixture has repeated keys, a
 * stored null and absent keys, edges whose weight is stored null or absent, a self-loop, parallel edges, a second edge
 * type, and starts whose every edge fails the filter (they must open NO group).
 */
import { Graph } from '@lenke/core';

import { detectEdgeFilteredGroupedCount } from '../../executor/aggregate/edge-filtered-grouped-count.js';
import type { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const clausesOf = (text: string): Linear => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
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

describe('a required grouped hop count with an edge filter (item 3285)', () => {
  const g = build();
  const anchors = ['(a:P)', '(a:Q)', '(a)'];
  const hops = ['-[r:E]->(b)', '-[r:E]->(b:Q)', '<-[r:E]-(b)', '-[r:F]->(b)'];
  const wheres = ['r.w > 2', 'r.w IS NULL', 'r.w = 1 OR r.w = 3', 'r.w > 100'];
  const rets = ['a.k AS k, count(*) AS c', 'count(b) AS c, a.k AS k', 'b.k AS k, count(*) AS c'];

  for (const anchor of anchors) {
    for (const hop of hops) {
      for (const where of wheres) {
        for (const ret of rets) {
          const head = `MATCH ${anchor}${hop} WHERE ${where}`;
          const text = `${head} RETURN ${ret}`;

          test(text, () => {
            const want = bag(query(g, `${head} WITH a, b RETURN ${ret}`));
            const route = detectEdgeFilteredGroupedCount(clausesOf(text).clauses);

            expect(route).not.toBeNull();
            expect(bag(route!(g, {}))).toEqual(want);
            expect(bag(query(g, text))).toEqual(want);
          });
        }
      }
    }
  }

  // The sibling defect this item found: the OPTIONAL rungs emitted the key first whatever the projection said. `bag`
  // keeps each row's key order, so a swapped column fails. Each query runs twice, so the far-keyed CSR arm (warm
  // second ask) is reached too. The oracle's `WITH a, b WHERE true` declines every rung.
  for (const [head, ret] of [
    ['MATCH (a:P) OPTIONAL MATCH (a)-[r:E]->(b) WHERE r.w > 2', 'count(*) AS c, a.k AS k'],
    ['MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b)', 'count(b) AS c, a.k AS k'],
    ['MATCH (a) OPTIONAL MATCH (a)-[:E]->(b)', 'count(b) AS c, b.k AS k'],
    ['MATCH (a) OPTIONAL MATCH (a)-[:E]->(b)', 'b.k AS k, count(*) AS c'],
  ]) {
    test(`column order: ${head} RETURN ${ret}`, () => {
      const want = query(g, `${head} WITH a, b WHERE true RETURN ${ret}`).map((r) =>
        JSON.stringify(r),
      );

      expect(Object.keys(JSON.parse(want[0]) as object)[0]).toBe(
        ret.startsWith('count') ? 'c' : 'k',
      );

      for (let i = 0; i < 2; i += 1) {
        expect(bag(query(g, `${head} RETURN ${ret}`))).toEqual(want.toSorted());
      }
    });
  }

  test('not vacuous: some start has edges that ALL fail, and the filter keeps some', () => {
    const all = query(g, 'MATCH (a)-[r:E]->(b) RETURN count(DISTINCT a) AS c')[0].c as number;
    const kept = query(g, 'MATCH (a)-[r:E]->(b) WHERE r.w > 2 RETURN count(DISTINCT a) AS c')[0]
      .c as number;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(all);
  });

  test('declines: no WHERE, a WHERE reading an end, undirected, a page, a sort, OPTIONAL, a returned r', () => {
    for (const text of [
      'MATCH (a:P)-[r:E]->(b) RETURN a.k AS k, count(*) AS c',
      "MATCH (a:P)-[r:E]->(b) WHERE element_id(r) IN ['e2'] RETURN a.k AS k, count(*) AS c",
      'MATCH (a:P)-[r:E]->(b) WHERE r.w > b.n RETURN a.k AS k, count(*) AS c',
      'MATCH (a:P)-[r:E]-(b) WHERE r.w > 2 RETURN a.k AS k, count(*) AS c',
      'MATCH (a:P)-[r:E]->(b) WHERE r.w > 2 RETURN a.k AS k, count(*) AS c LIMIT 2',
      'MATCH (a:P)-[r:E]->(b) WHERE r.w > 2 RETURN a.k AS k, count(*) AS c ORDER BY c',
      'MATCH (a:P)-[r:E]->(b) WHERE r.w > 2 RETURN r.w AS k, count(*) AS c',
      'MATCH (a:P)-[r:E]->(b)-[:E]->(c) WHERE r.w > 2 RETURN a.k AS k, count(*) AS c',
    ]) {
      expect(detectEdgeFilteredGroupedCount(clausesOf(text).clauses)).toBeNull();
    }
  });
});
