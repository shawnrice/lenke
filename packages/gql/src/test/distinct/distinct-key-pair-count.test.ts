import { describe, expect, test } from 'bun:test';

/**
 * Item 3003: `MATCH <chain> WITH DISTINCT <start expr>, <far expr> RETURN count(*)` — distinct (start key, far key)
 * value pairs, keys interned by `valueKey`. ORACLE: a vacuous `WHERE` on a MIDDLE node (true under nulls), which the
 * rung refuses (it admits no `WHERE`).
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { k: i % 4 };

    // `n`: integers with repeats, a stored null, some absent, and a STRING (so `1` and '1' are different keys).
    if (i % 11 !== 4) {
      properties.n = i % 9 === 2 ? null : (i * 7) % 5;
    }

    if (i % 13 === 6) {
      properties.n = '1';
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
      properties: {},
    });
  };

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const one = (g: Graph, text: string): number => ([...query(g, text)][0] as { c: number }).c;

describe('distinct (start key, far key) value pairs (item 3003)', () => {
  const g = build();
  const chains = [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)<-[:E]-(b)-[:F]->(z)',
    // Item 3025: two hops run per middle; a MIDDLE label must filter there too.
    'MATCH (a)-[:E]->(b:Q)-[:E]->(z:P)',
    'MATCH (a)-[:E]->(b:P)-[:E]->(c)-[:E]->(z:Q)',
  ];
  const pairs = [
    'a.k AS x, z.k AS y',
    'z.n AS y, a.n AS x',
    'a.k % 2 AS x, z.n AS y',
    'a.n AS x, z.k + 1 AS y',
    '[a.k, a.n] AS x, z.k AS y',
    // ELEMENT keys, aliased: `valueKey` must tell two vertices apart exactly as the general path's DISTINCT does.
    'a AS x, z AS y',
    'z AS y, a.k AS x',
  ];

  for (const chain of chains) {
    for (const pair of pairs) {
      const tail = `WITH DISTINCT ${pair} RETURN count(*) AS c`;
      const text = `${chain} ${tail}`;

      test(text, () => {
        expect(one(g, text)).toBe(one(g, `${chain} WHERE b.n IS NULL OR b.n IS NOT NULL ${tail}`));
      });
    }
  }

  test('not vacuous: fewer distinct key pairs than distinct element pairs, and more than one', () => {
    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';
    const keys = one(g, `${chain} WITH DISTINCT a.k AS x, z.k AS y RETURN count(*) AS c`);

    expect(keys).toBeGreaterThan(1);
    expect(keys).toBeLessThan(one(g, `${chain} WITH DISTINCT a, z RETURN count(*) AS c`));
  });
});
