import { describe, expect, test } from 'bun:test';

/**
 * Item 3653: a single-aggregate one-hop query whose argument reads the EDGE (`sum(CASE WHEN e.w > 2 THEN b.n ELSE 0
 * END)`) rides `relBoundHopWalk`'s values-only loop (`relBoundHopValues`): the walk returns the bare values, marked in
 * `rawValueRows`, instead of a row and an env per edge. ORACLE: `WITH a, e, b, abs(1) AS one`, which the hop rungs
 * refuse, so the general path evaluates the same argument per binding. The route is pinned by a spy on
 * `rawValueRows.add`.
 */
import { Graph } from '@lenke/core';

import { rawValueRows } from '../../executor/aggregate/rel-bound-values.js';
import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 40; i += 1) {
  const properties: Record<string, unknown> = { k: i % 3 };

  if (i % 6 !== 4) {
    properties.n = (i * 13) % 29;
  }

  g.addVertex({ id: `v${i}`, labels: i % 4 === 0 ? ['P', 'Q'] : ['P'], properties });
}

// Sources spread over every vertex and targets split on the repeat index (the functional-fixture trap).
for (let e = 0; e < 140; e += 1) {
  const from = e % 40;
  const to = e % 19 === 0 ? from : (e * 11 + Math.floor(e / 40) * 7 + 3) % 40;
  const properties: Record<string, unknown> = {};

  if (e % 9 !== 5) {
    properties.w = e % 6;
  }

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${to}`)!,
    labels: [e % 5 === 0 ? 'F' : 'E'],
    properties,
  });
}

let marked = 0;
const add = rawValueRows.add.bind(rawValueRows);

rawValueRows.add = (value) => {
  marked += 1;

  return add(value);
};

const ARGS = [
  'CASE WHEN e.w > 2 THEN b.n ELSE 0 END',
  'e.w + b.n',
  'e.w * 2',
  'coalesce(e.w, -1)',
  'CASE WHEN e.w IS NULL THEN null ELSE b.k END',
];
const AGGS = ['sum', 'max', 'min', 'avg', 'count'];
const HEADS = ['MATCH (a:Q)-[e:E]->(b)', 'MATCH (a:P)<-[e:F]-(b)', 'MATCH (a)-[e:E]->(b:Q)'];

describe('a one-hop aggregate over an edge-reading argument (item 3653)', () => {
  for (const head of HEADS) {
    for (const arg of ARGS) {
      for (const agg of AGGS) {
        const ret = `RETURN ${agg}(${arg}) AS x`;

        test(`${head} ${ret}`, () => {
          const before = marked;
          const got = query(g, `${head} ${ret}`);

          expect(marked).toBeGreaterThan(before);
          expect(got).toEqual(query(g, `${head} WITH a, e, b, abs(1) AS one ${ret}`));
        });
      }
    }
  }

  test('not vacuous: the CASE keeps some edges and zeroes others', () => {
    const all = query(g, 'MATCH (a:Q)-[e:E]->(b) RETURN sum(b.n) AS x')[0].x as number;
    const kept = query(
      g,
      'MATCH (a:Q)-[e:E]->(b) RETURN sum(CASE WHEN e.w > 2 THEN b.n ELSE 0 END) AS x',
    )[0].x as number;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(all);
  });

  test('a raising argument raises the same way', () => {
    const outcome = (q: string): string => {
      try {
        return JSON.stringify(query(g, q));
      } catch (error) {
        return `raised: ${(error as Error).message}`;
      }
    };
    const ret = "RETURN sum(e.w + 'x') AS x";
    const want = outcome(`MATCH (a:Q)-[e:E]->(b) WITH a, e, b, abs(1) AS one ${ret}`);

    expect(outcome(`MATCH (a:Q)-[e:E]->(b) ${ret}`)).toBe(want);
  });

  test('a projection (not an aggregate) still gets rows, not bare values', () => {
    const rows = query(g, 'MATCH (a:Q)-[e:E]->(b) RETURN e.w + 1 AS x');

    expect(rows.length).toBeGreaterThan(0);
    expect(typeof rows[0]).toBe('object');
    expect(Object.keys(rows[0])).toEqual(['x']);
  });
});
