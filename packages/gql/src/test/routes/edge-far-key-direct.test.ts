import { describe, expect, test } from 'bun:test';

/**
 * Item 3161: item 3014's end-keyed edge aggregate reads a plain FAR-END property key straight off the vertex per edge
 * and groups by its value, instead of caching a group per far vertex. Two oracles: `coalesce(z.k, z.k)`, the same key
 * through the rung's per-vertex branch, and a top-level `OPTIONAL MATCH` (refused by the rung; over a non-empty label
 * it binds the same rows), which is the general path. The fixture has a MISSING key, a stored null, `-0` against `0`,
 * strings against numbers, both directions, and labelled ends. Group ORDER is the walk's (unspecified), so rows are
 * compared as a sorted multiset.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const keys: unknown[] = [1, 2, '1', -0, 0, null, 'x', 2.5];

  for (let i = 0; i < 50; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 9 !== 4) {
      properties.k = keys[i % keys.length];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 50; i += 1) {
    for (let j = 0; j < 1 + (i % 4); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 11 + j * 17 + 3) % 50}`)!,
        labels: ['F'],
        properties: j === 2 ? {} : { w: (i * 3 + j) % 7 },
      });
    }
  }

  return g;
};

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows
    .map((r) => JSON.stringify(Object.entries(r).map(([k, v]) => [k, Object.is(v, -0) ? '-0' : v])))
    .sort();

const SHAPES = [
  'MATCH (a:P)-[r:F]->(z) RETURN z.k AS k, avg(r.w) AS m',
  'MATCH (a:P)-[r:F]->(z) RETURN z.k AS k, sum(r.w) AS m',
  'MATCH (a)-[r:F]->(z:Q) RETURN count(r.w) AS m, z.k AS k',
  'MATCH (a:Q)<-[r:F]-(z) RETURN z.k AS k, max(r.w) AS m',
  'MATCH (a:P)-[r:F]->(z) RETURN z.k AS k, min(r.w) AS m',
];

describe('a far-end property key read directly (item 3161)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      const got = canon(query(g, text));

      expect(got).toEqual(canon(query(g, text.replace('z.k AS k', 'coalesce(z.k, z.k) AS k'))));
      expect(got).toEqual(canon(query(g, text.replace(/^MATCH/, 'OPTIONAL MATCH'))));
    });
  }

  test('a start-end key is unchanged (the per-vertex branch), and agrees with the general path', () => {
    const text = 'MATCH (a:P)-[r:F]->(z) RETURN a.k AS k, avg(r.w) AS m';

    expect(canon(query(g, text))).toEqual(
      canon(query(g, text.replace(/^MATCH/, 'OPTIONAL MATCH'))),
    );
  });
});
