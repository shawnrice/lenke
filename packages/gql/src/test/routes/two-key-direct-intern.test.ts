import { describe, expect, test } from 'bun:test';

/**
 * Item 3165: item 3007's two-key grouped count interns primitive keys without a `valueKey` string (`valueInterner`)
 * and reads a plain `<end>.k` key straight off the vertex (`endKeyIds`).
 *
 *   - `valueInterner` must partition values EXACTLY as `valueKey` does: checked pairwise over a mixed list.
 *   - The rung's answers must match the general path's: the oracle adds a vacuous `WHERE a IS NOT NULL`, which item
 *     3007 refuses. Rows compare as a sorted multiset with `-0` folded to `0` (a merged group's representative is the
 *     first value the walk meets, and walk order is unspecified — item 3162's note).
 */
import { Graph } from '@lenke/core';

import { valueInterner, valueKey } from '../../executor/rows.js';
import { query } from '../../index.js';

const MIXED: unknown[] = [
  0,
  -0,
  1,
  1.5,
  '1',
  'a',
  '',
  true,
  false,
  'true',
  null,
  undefined,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  '#NaN',
  'n1',
  [1],
  [1, 2],
  ['1'],
  { id: 'v1' },
  { id: 'v2' },
  { k: 1 },
  // Raw strings spelled like `valueKey` output: a single table for both kinds would merge them.
  'N',
  '@v1',
  'n0',
  'bT',
];

const build = (): Graph => {
  const g = new Graph();
  const keys: unknown[] = [1, '1', -0, 0, true, 'x', 2.5, null, 7, Number.NaN];

  for (let i = 0; i < 50; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 11 !== 3) {
      properties.k = keys[i % keys.length];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 50; i += 1) {
    for (let j = 0; j < 1 + (i % 4); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 13 + j * 7 + 2) % 50}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const shown = (v: unknown): unknown => {
  if (Number.isNaN(v)) {
    return 'NaN';
  }

  return Object.is(v, -0) ? 0 : v;
};

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).map(([k, v]) => [k, shown(v)]))).sort();

describe('two-key grouped count: primitive interning and direct key reads (item 3165)', () => {
  test('valueInterner partitions exactly as valueKey does', () => {
    const values: unknown[] = [];
    const intern = valueInterner(values);
    const ids = MIXED.map((v) => intern(v));

    for (let i = 0; i < MIXED.length; i += 1) {
      for (let j = 0; j < MIXED.length; j += 1) {
        expect(ids[i] === ids[j]).toBe(valueKey(MIXED[i]) === valueKey(MIXED[j]));
      }
    }

    // Each group keeps its FIRST value as the representative, at its id: `-0` joins `0`'s group and shows `0`.
    for (const [i, v] of MIXED.entries()) {
      const first = MIXED.find((w) => valueKey(w) === valueKey(v));

      expect(Object.is(values[ids[i]], first)).toBe(true);
    }
  });

  const g = build();

  for (const text of [
    'MATCH (a:Q)-[:E]->(z) RETURN a.k AS x, z.k AS y, count(*) AS c',
    'MATCH (a)-[:E]->(z:Q) RETURN z.k AS y, count(*) AS c, a.k AS x',
    'MATCH (a:P)<-[:E]-(z) RETURN a.k AS x, z.k AS y, count(*) AS c',
    'MATCH (a:P)-[:E]->(z) RETURN a.n % 3 AS x, z.k AS y, count(*) AS c',
    'MATCH (a:P)-[:E]->()-[:E]->(z) RETURN a.k AS x, z.k AS y, count(*) AS c',
    'MATCH (a:Q)-[:E]->(z) WITH a.k AS x, z.k AS y, count(*) AS c WHERE c > 1 RETURN count(*) AS g',
    // Item 3166: item 3025's distinct pair count (two hops, and the `pairWalks` arm at three), and item 3007's
    // three-hop arm, on the shared key ids.
    'MATCH (a:Q)-[:E]->()-[:E]->(z) WITH DISTINCT a.k AS x, z.k AS y RETURN count(*) AS c',
    'MATCH (a)-[:E]->()-[:E]->()-[:E]->(z) WITH DISTINCT a.k AS x, z.n % 5 AS y RETURN count(*) AS c',
    'MATCH (a:P)-[:E]->()-[:E]->()-[:E]->(z) RETURN a.k AS x, z.k AS y, count(*) AS c',
  ]) {
    test(text, () => {
      const oracle = text.replace(/\) (RETURN|WITH) /, ') WHERE a IS NOT NULL $1 ');

      expect(oracle).not.toBe(text);
      expect(canon(query(g, text))).toEqual(canon(query(g, oracle)));
    });
  }
});
