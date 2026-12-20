import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.ts';

/*
 * Item 3048: the level fold's `count(DISTINCT x)` / `sum(DISTINCT x)` key their seen-set by `objectKeyInterner`, not a
 * `valueKey` string per reached vertex. The two must be the SAME equivalence. The far values here split every case
 * that a cheaper key would merge or split wrongly:
 *
 * - `1` against `'1'`, and `true` against `'true'`: a `String(x)` key merges them;
 * - `0` with `-0`, and `NaN` with `NaN`: one value each;
 * - two EQUAL lists: one value, which a raw-reference key splits;
 * - null: skipped by the aggregate.
 *
 * The oracle is the general path, reached by a conjunct over BOTH ends that is always true.
 */
const fixture = (): Graph => {
  const g = new Graph();
  const ks: unknown[] = [
    1,
    '1',
    1,
    0,
    -0,
    Number.NaN,
    Number.NaN,
    true,
    'true',
    [1, 2],
    [1, 2],
    undefined,
    2,
  ];

  const hub = g.addVertex({ id: 'hub', labels: ['S'], properties: { n: 0 } });

  ks.forEach((k, i) => {
    const v = g.addVertex({
      id: `v${String(i)}`,
      labels: ['P'],
      properties: k === undefined ? { n: i } : { k, n: i },
    });

    g.addEdge({ id: `h${String(i)}`, from: hub, to: v, labels: ['E'], properties: {} });
    g.addEdge({
      id: `p${String(i)}`,
      from: v,
      to: g.getVertexById(`v${String((i * 5 + 1) % (i + 1))}`) ?? v,
      labels: ['E'],
      properties: {},
    });
  });

  return g;
};

const ALWAYS = '(a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)';

describe("the level fold's DISTINCT keeps valueKey's equivalence (item 3048)", () => {
  const g = fixture();

  for (const head of [
    'MATCH (a:S)-[:E]->(z:P)',
    'MATCH (a:S)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a)-[:E]->(z)',
  ]) {
    test(`${head} RETURN count(DISTINCT z.k)`, () => {
      const fast = query(g, `${head} RETURN count(DISTINCT z.k) AS c`);

      expect(fast).toEqual(query(g, `${head} WHERE ${ALWAYS} RETURN count(DISTINCT z.k) AS c`));
    });
  }

  test('the one-hop count is the eight non-null distinct values', () => {
    // 1, '1', 0 (with -0), NaN, true, 'true', [1, 2], 2.
    expect(query(g, 'MATCH (a:S)-[:E]->(z:P) RETURN count(DISTINCT z.k) AS c')).toEqual([{ c: 8 }]);
  });

  test('sum(DISTINCT) over numbers counts 0 / -0 and NaN once', () => {
    const h = new Graph();
    const hub = h.addVertex({ id: 'hub', labels: ['S'], properties: {} });

    [1, 1, 0, -0, 2, 2, 3].forEach((k, i) => {
      const v = h.addVertex({ id: `v${String(i)}`, labels: ['P'], properties: { k } });

      h.addEdge({ id: `e${String(i)}`, from: hub, to: v, labels: ['E'], properties: {} });
    });

    expect(
      query(h, 'MATCH (a:S)-[:E]->(z:P) RETURN sum(DISTINCT z.k) AS s, avg(DISTINCT z.k) AS m'),
    ).toEqual([{ s: 6, m: 1.5 }]);
  });
});
