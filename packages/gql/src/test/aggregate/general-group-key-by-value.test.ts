/*
 * Item 2790 — the general grouped path keys ONE grouping key by the value itself (a primitive) or by a symbol interned
 * per distinct `valueKey` (an object), instead of building `valueKey`'s string per row.
 *
 * THE ORACLE is the TWO-key spelling of the same grouping — the real key plus a constant — which still takes the
 * multi-key path (`JSON.stringify` of `valueKey`s, unchanged): the same groups, the constant column dropped. The keys
 * are the equality edge cases, plus a STRING equal to a list's `valueKey` rendering (`'[n1,n2,]'` is exactly
 * `valueKey([1, 2])`), which a string-tagged scheme would merge with the list and the symbol scheme must not.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.ts';

const keys: unknown[] = [
  -0,
  0,
  Number.NaN,
  Number.NaN,
  5,
  '5',
  true,
  'true',
  null,
  undefined,
  [1, 2],
  [1, 2],
  [2, 1],
  '[n1,n2,]',
  'n5',
];

const graph = (): Graph => {
  const g = new Graph();

  for (const [i, k] of keys.entries()) {
    const props: Record<string, unknown> = { n: i };

    if (k !== undefined) {
      props.k = k;
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
  }

  return g;
};

const bag = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => `${JSON.stringify(r.g)}|${String(r.v)}|${String(r.c)}`).sort();

describe('the general grouped path keys one grouping key by value (item 2790)', () => {
  const g = graph();

  for (const [name, one, two] of [
    [
      'avg + count',
      'MATCH (a:P) WHERE a.n % 1 = 0 RETURN a.k AS g, avg(a.n) AS v, count(*) AS c',
      'MATCH (a:P) WHERE a.n % 1 = 0 RETURN a.k AS g, 1 AS z, avg(a.n) AS v, count(*) AS c',
    ],
    [
      'collect size + count',
      'MATCH (a:P) WHERE a.n % 1 = 0 RETURN a.k AS g, size(collect(a.n)) AS v, count(*) AS c',
      'MATCH (a:P) WHERE a.n % 1 = 0 RETURN a.k AS g, 1 AS z, size(collect(a.n)) AS v, count(*) AS c',
    ],
  ] as const) {
    test(`${name}: the one-key path groups exactly as the two-key oracle`, () => {
      expect(bag(query(g, one))).toEqual(bag(query(g, two)));
    });
  }

  test('the classes are the right ones: 15 vertices, 11 groups, and the look-alike string stays apart', () => {
    const rows = query(
      g,
      'MATCH (a:P) WHERE a.n % 1 = 0 RETURN a.k AS g, avg(a.n) AS v, count(*) AS c',
    );

    // -0|0, NaN, 5, '5', true, 'true', null|absent, [1,2], [2,1], '[n1,n2,]', 'n5'
    expect(rows).toHaveLength(11);
    expect(rows.some((r) => r.g === '[n1,n2,]' && r.c === 1)).toBe(true);
    expect(rows.some((r) => r.g === 'n5' && r.c === 1)).toBe(true);
  });
});
