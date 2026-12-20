/**
 * Item 3244: COLUMN ORDER IS OBSERVABLE (memory: column-order-is-observable). Two grouped chain-count rungs wrote the
 * KEY column first whatever the projection said: `MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN count(*) AS c, a.n AS g`
 * answered rows `{g, c}`. `hop2GroupedCount` (two hops) and `chainGroupedLevels` (two and three hops) now emit the
 * projection's order. Found by re-running item 2497's refused widening, whose oracle compared two column orders.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i, k: i % 3 },
    });
  }

  for (let i = 0; i < 20; i += 1) {
    for (let j = 0; j < 2; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % 20}`)!,
        labels: ['E'],
        properties: { w: j },
      });
    }
  }

  return g;
};

const H2 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';
const H3 = 'MATCH (a:P)-[:E]->(b)-[:E]->(c)-[:E]->(z)';

const COUNT_FIRST: readonly string[] = [
  `${H2} RETURN count(*) AS c, a AS g`,
  `${H2} RETURN count(*) AS c, a.n AS g`,
  `${H2} RETURN count(*) AS c, z.n AS g`,
  `${H2} RETURN count(*) AS c, b.k AS g`,
  `${H3} RETURN count(*) AS c, z.k AS g`,
  `${H3} RETURN count(*) AS c, a.k AS g`,
  `${H3} RETURN count(*) AS c, b.k AS g`,
];

describe('a grouped chain count keeps the projection column order (item 3244)', () => {
  const g = build();

  for (const text of COUNT_FIRST) {
    test(text, () => {
      const rows = [...query(g, text)] as Record<string, unknown>[];

      expect(rows.length).toBeGreaterThan(0);

      for (const row of rows) {
        expect(Object.keys(row)).toEqual(['c', 'g']);
      }
    });
  }

  test('key-first projections keep key-first order', () => {
    const rows = [...query(g, `${H2} RETURN a.n AS g, count(*) AS c`)] as Record<string, unknown>[];

    expect(Object.keys(rows[0])).toEqual(['g', 'c']);
  });

  test('the values are the named-edge spelling’s (another route)', () => {
    const bag = (rows: readonly unknown[]): string[] =>
      rows.map((r) => JSON.stringify(r)).toSorted();
    const named = `MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P) RETURN count(*) AS c, a.n AS g`;

    expect(bag([...query(g, COUNT_FIRST[1])])).toEqual(bag([...query(g, named)]));
  });
});
