import { describe, expect, test } from 'bun:test';

/**
 * Item 3664: the general path's single-key top-k (`applyProjection`) and the rung-answered `WITH … WHERE` prefix
 * (`withPrefixBindings`) evaluate through ONE env each, its binding re-pointed per input, instead of an env literal per
 * binding. ORACLE: the same query with no LIMIT (the full sort, a different code path), sliced to the page in the test.
 * Compared POSITIONALLY, so the heap's tie order is checked too. The sort keys are chosen to make a re-pointed env
 * visible if anything kept it: two subqueries, a CASE, and a key reading two properties.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 50; i += 1) {
  const properties: Record<string, unknown> = { k: i % 4, id: i };

  if (i % 8 !== 5) {
    properties.n = (i * 13) % 17;
  }

  g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
}

for (let e = 0; e < 160; e += 1) {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e % 50}`)!,
    to: g.getVertexById(`v${(e * 7 + Math.floor(e / 50) * 11 + 3) % 50}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

const HEAD = 'MATCH (a:P) WITH a, abs(1) AS one';

const KEYS = [
  'a.n',
  'COUNT { (a)-[:E]->() }',
  'VALUE { MATCH (a)-[:E]->(z) RETURN count(z) }',
  'CASE WHEN a.k = 1 THEN a.n ELSE -a.id END',
  'a.n + a.k',
];

describe('a shared env under the general top-k and the WITH prefix (item 3664)', () => {
  for (const key of KEYS) {
    for (const dir of ['', ' DESC']) {
      test(`ORDER BY ${key}${dir} LIMIT 6`, () => {
        const ret = `RETURN a.id AS i, ${key} AS s ORDER BY ${key}${dir}, i`;
        const all = query(g, `${HEAD} ${ret}`);

        expect(query(g, `${HEAD} ${ret} LIMIT 6`)).toEqual(all.slice(0, 6));
        expect(query(g, `${HEAD} ${ret} SKIP 3 LIMIT 4`)).toEqual(all.slice(3, 7));
      });

      // ONE sort key: the single-key heap this item changed (two keys above take the generic one).
      test(`ORDER BY ${key}${dir} LIMIT 6 (single key)`, () => {
        const ret = `RETURN a.id AS i, ${key} AS s ORDER BY ${key}${dir}`;
        const all = query(g, `${HEAD} ${ret}`);

        expect(query(g, `${HEAD} ${ret} LIMIT 6`)).toEqual(all.slice(0, 6));
      });
    }
  }

  test('a single sort key with ties: the heap keeps arrival order', () => {
    const ret = 'RETURN a.id AS i ORDER BY a.k';
    const all = query(g, `${HEAD} ${ret}`);

    expect(query(g, `${HEAD} ${ret} LIMIT 7`)).toEqual(all.slice(0, 7));
  });

  test('the WITH prefix WHERE over a subquery-free and a subquery predicate', () => {
    for (const where of ['d > 1', 'd > 1 AND EXISTS { (b)-[:F]->() }']) {
      const text = `MATCH (a:Q)-[:E]->(b) WITH b, count(*) AS d WHERE ${where} RETURN b.id AS i, d ORDER BY i`;
      const oracle = `MATCH (a:Q)-[:E]->(b) WITH b, count(*) AS d, abs(1) AS one WHERE ${where} RETURN b.id AS i, d ORDER BY i`;
      const rows = query(g, text);

      expect(rows.length).toBeGreaterThan(0);
      expect(rows).toEqual(query(g, oracle));
    }
  });
});
