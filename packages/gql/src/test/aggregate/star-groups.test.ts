/**
 * Item 3195: the far-grouped fold's `count(*)`-only arm (`starGroups`). ORACLE: `count(z)` in place of `count(*)`,
 * which is not `PRESENT`, so the general arm folds it (and `z` is never null, so the counts are the same). Compared as
 * MULTISETS of rows (group order is walk order, unspecified). Covers one and two hops, a far-node gate, null / absent /
 * `-0` / `0` keys, two count columns, the key in a later column, and a `count(*)` beside a `sum` (which must stay on
 * the general arm).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const KEYS: readonly unknown[] = [0, -0, 1, 'a', 2, null, 3, 1];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 48; i += 1) {
    const properties: Record<string, unknown> = { n: i % 7 };

    if (i % 9 !== 4) {
      properties.k = KEYS[i % KEYS.length];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 48; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 11 === 0 ? `v${i}` : `v${(i * 7 + j * 13 + 5) % 48}`)!,
        labels: [j === 2 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

const sorted = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();

const SHAPES: readonly string[] = [
  'MATCH (a:P)-[:E]->(z) RETURN z.k AS k, count(*) AS c',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(z) RETURN z.k AS k, count(*) AS c',
  'MATCH (a)-[:E]->(z) WHERE z.n > 2 RETURN z.k AS k, count(*) AS c',
  'MATCH (a:P)-[:F]->(z) RETURN count(*) AS c, z.n AS n, count(*) AS d',
  'MATCH (a:P)-[:E]->(b)-[:F]->(z) RETURN z.n + 1 AS m, count(*) AS c',
];

describe('the far-grouped count(*)-only arm (item 3195)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      const oracle = text.replaceAll('count(*)', 'count(z)');

      expect(oracle).not.toBe(text);
      expect(sorted([...query(g, text)])).toEqual(sorted([...query(g, oracle)]));
    });
  }

  test('a count(*) beside a sum keeps the general arm, and agrees', () => {
    const text = 'MATCH (a:P)-[:E]->(z) RETURN z.k AS k, count(*) AS c, sum(z.n) AS s';

    expect(sorted([...query(g, text)])).toEqual(
      sorted([...query(g, text.replace('count(*)', 'count(z)'))]),
    );
  });
});
