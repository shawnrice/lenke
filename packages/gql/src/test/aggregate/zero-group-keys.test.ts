/*
 * Item 3698 — a merged `-0` / `0` group key is ALWAYS `+0` (owner ruling 2026-12-09, settling item 3162's question).
 * Before it, the group was labelled with whichever zero the walk met first, so on a graph whose first `k` is `-0` every
 * grouping and `DISTINCT` shape below answered `-0`, while native (whose JSON cannot carry `-0`) answered `0`.
 *
 * Each shape runs over BOTH insertion orders, and the oracle is a literal `0` by `Object.is`. A NON-grouped read must
 * keep its `-0`: it is a stored value, not a merged key.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.ts';

const build = (first: number, second: number): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { k: first, n: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: { k: second, n: 2 } });
  const c = g.addVertex({ id: 'c', labels: ['Q'], properties: { k: 1, n: 3 } });

  g.addEdge({ id: 'e1', from: c, to: a, labels: ['E'] });
  g.addEdge({ id: 'e2', from: c, to: b, labels: ['E'] });
  g.addEdge({ id: 'e3', from: a, to: b, labels: ['E'] });

  return g;
};

const SHAPES = [
  'MATCH (n:P) RETURN n.k AS k, count(*) AS c',
  'MATCH (n) RETURN n.k AS k, count(*) AS c',
  'MATCH (c:Q)-[:E]->(n) RETURN n.k AS k, count(*) AS c',
  'MATCH (n:P) RETURN n.k AS k, sum(n.n) AS s',
  'MATCH (n:P) RETURN DISTINCT n.k AS k',
  'MATCH (n:P) RETURN n.k AS k, collect(n.n) AS l',
  'MATCH (c:Q)-[:E]->(n) RETURN n.k AS k, count(DISTINCT c) AS d',
  'MATCH (n:P) WITH n.k AS k, count(*) AS c RETURN k, c',
  'MATCH (n:P) WITH DISTINCT n.k AS k RETURN k',
  'MATCH (n:P) RETURN n.k AS k, count(*) AS c ORDER BY c DESC LIMIT 5',
  'MATCH (n:P) RETURN n.k AS k, count(*) + 0 AS c',
];

// No rung claims a `FOR` over a list, so these reach the GENERAL projection (`applyProjection`), the other exit; the
// MATCH shapes above are all rung-answered. A mutant removing either exit's pass fails one of the two groups.
const GENERAL = [
  ['-0 first', 'FOR x IN [-0.0, 0.0] RETURN x AS k, count(*) AS c'],
  ['-0 first', 'FOR x IN [-0.0, 0.0] RETURN DISTINCT x AS k'],
  ['-0 first', 'FOR x IN [-0.0, 0.0] WITH x AS k, count(*) AS c RETURN k, c'],
  ['0 first', 'FOR x IN [0.0, -0.0] RETURN x AS k, count(*) AS c'],
] as const;

describe('a merged -0 / 0 group key is +0 on the general path (item 3698)', () => {
  for (const [label, q] of GENERAL) {
    test(`${label}: ${q}`, () => {
      const rows = query(new Graph(), q);

      expect(rows.length).toBe(1);
      expect(Object.is(rows[0].k, 0)).toBe(true);
    });
  }
});

describe('a merged -0 / 0 group key is +0 (item 3698)', () => {
  for (const [label, first, second] of [
    ['-0 first', -0, 0],
    ['0 first', 0, -0],
  ] as const) {
    const g = build(first, second);

    for (const q of SHAPES) {
      test(`${label}: ${q}`, () => {
        const zeros = query(g, q).filter((r) => r.k === 0);

        // One merged group, and its key is +0.
        expect(zeros.length).toBe(1);
        expect(Object.is(zeros[0].k, 0)).toBe(true);
      });
    }

    test(`${label}: a NON-grouped read keeps the stored -0`, () => {
      const rows = query(g, 'MATCH (n:P) RETURN n.k AS k, n.n AS n ORDER BY n');

      expect(rows.map((r) => Object.is(r.k, -0))).toEqual([
        Object.is(first, -0),
        Object.is(second, -0),
      ]);
    });
  }
});
