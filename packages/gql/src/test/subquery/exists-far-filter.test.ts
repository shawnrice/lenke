import { describe, expect, test } from 'bun:test';

/**
 * Item 3337: the EXISTS / `count(DISTINCT a)` edge-exists runners take a subquery `WHERE` that reads only the FAR node,
 * each far vertex tested once through a lazy memo over the warm CSR (numeric `z.k <op> n` by `numericEdgeTest`, else
 * the compiled expression). ORACLE: the same query through `WITH a, abs(1) AS one` (the runners take one MATCH-RETURN only),
 * as a value. 30 random graphs with mixed-kind, null and missing far values, two labels, self-loops and parallel edges.
 * Each query runs TWICE: the first ask walks the edges, the second reads the CSR memo.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const randomGraph = (seed: number): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    return Math.floor(x / 65536) % n;
  };
  const VALUES: unknown[] = [1, 5, 9, null, 'a', 12, 3, 'zz'];

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = {};

    if (rnd(5) !== 0) {
      properties.n = VALUES[rnd(VALUES.length)];
    }

    g.addVertex({ id: `v${i}`, labels: rnd(3) === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let e = 0; e < 55; e += 1) {
    const from = rnd(30);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${rnd(7) === 0 ? from : rnd(30)}`)!,
      labels: [rnd(4) === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

const FILTERS = ['b.n > 4', 'b.n <= 5', 'b.n = 9', "b.n < 'b'", 'b.n IS NULL'];

const shapesFor = (f: string): [string, string][] => [
  [
    `MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE ${f} } RETURN count(*) AS c`,
    `MATCH (a:Q) WITH a, abs(1) AS one WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE ${f} } RETURN count(*) AS c`,
  ],
  [
    `MATCH (a:P) WHERE NOT EXISTS { MATCH (a)<-[:E]-(b:Q) WHERE ${f} } RETURN count(*) AS c`,
    `MATCH (a:P) WITH a, abs(1) AS one WHERE NOT EXISTS { MATCH (a)<-[:E]-(b:Q) WHERE ${f} } RETURN count(*) AS c`,
  ],
  [
    `MATCH (a:P)-[:F]->(b) WHERE ${f} RETURN count(DISTINCT a) AS c`,
    `MATCH (a:P)-[:F]->(b) WITH a, b, abs(1) AS one WHERE ${f} RETURN count(DISTINCT a) AS c`,
  ],
];

describe('EXISTS with a far-node filter tests each far vertex once (item 3337)', () => {
  const graphs = Array.from({ length: 30 }, (_, i) => randomGraph(i + 1));

  for (const f of FILTERS) {
    for (const [text, oracle] of shapesFor(f)) {
      test(text, () => {
        for (const [i, g] of graphs.entries()) {
          const want = query(g, oracle);

          expect(query(g, text), `seed ${i} first`).toEqual(want);
          expect(query(g, text), `seed ${i} warm`).toEqual(want);
        }
      });
    }
  }

  test('not vacuous: the filter changes the count, both ways', () => {
    const counts = new Set(
      graphs.map(
        (g) =>
          query(
            g,
            'MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE b.n > 4 } RETURN count(*) AS c',
          )[0].c,
      ),
    );

    expect(counts.size).toBeGreaterThan(3);
  });
});
