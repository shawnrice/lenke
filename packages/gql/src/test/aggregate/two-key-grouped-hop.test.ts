import { describe, expect, test } from 'bun:test';

/**
 * Item 3304: a one-hop grouping on one key from EACH end. ORACLE: the same RETURN after `WITH a, b, abs(1) AS one` (not a
 * pass-through, so `dropPassThroughWith` keeps it, and three clauses, so the rung declines). 40 random graphs from the
 * HIGH bits of an LCG (item 3298) with missing, null, string and boolean keys, integer values with nulls, self-loops and
 * parallel edges. The ROUTE's own value is compared, and the full answer, as multisets keeping column order. A `-0`,
 * `NaN` or list key must make the route DECLINE at run time, and the query still answer as the oracle.
 */
import { Graph } from '@lenke/core';

import { detectTwoKeyGroupedHop } from '../../executor/aggregate/two-key-grouped-hop.js';
import { compileClause, type compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routeOf = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const { clauses } = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;

  return detectTwoKeyGroupedHop(clauses, clauses.map(compileClause));
};

const KEYS: unknown[] = [1, 2, 'x', true, null, undefined, 3, 'y', false, 2];

const randomGraph = (seed: number, special?: unknown): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = {};
    const k = i === 7 && special !== undefined ? special : KEYS[rnd(KEYS.length)];

    if (k !== undefined) {
      properties.k = k;
    }

    if (rnd(6) !== 0) {
      properties.n = rnd(6) === 0 ? null : rnd(20) - 5;
    }

    g.addVertex({ id: `v${i}`, labels: rnd(3) === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let e = 0; e < 70; e += 1) {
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

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

const SHAPES: [string, string][] = [
  ['MATCH (a:P)-[:E]->(b)', 'a.k AS x, b.k AS y, avg(b.n) AS m'],
  // `Q`, not `P`: every vertex carries `P`, so a `P` far label would filter nothing.
  ['MATCH (a:Q)-[:E]->(b:Q)', 'b.k AS y, count(*) AS c, a.k AS x'],
  ['MATCH (a)<-[:E]-(b)', 'a.k AS x, b.k AS y, sum(b.n) AS s, min(a.n) AS lo, max(b.n) AS hi'],
  ['MATCH (a:P)-[:F]->(b)', 'count(b.n) AS c, a.k AS x, b.k AS y'],
];

describe('a one-hop grouping on one key from each end (item 3304)', () => {
  for (const [head, ret] of SHAPES) {
    const text = `${head} RETURN ${ret}`;

    test(text, () => {
      const route = routeOf(text);

      expect(route).not.toBeNull();

      for (let seed = 1; seed <= 40; seed += 1) {
        const g = randomGraph(seed);
        const want = bag(query(g, `${head} WITH a, b, abs(1) AS one RETURN ${ret}`));

        expect(bag(route!(g, {}) ?? []), `seed ${seed} route`).toEqual(want);
        expect(bag(query(g, text)), `seed ${seed}`).toEqual(want);
      }
    });
  }

  test('not vacuous: many groups, null and missing keys among them', () => {
    const rows = query(
      randomGraph(5),
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, b.k AS y, count(*) AS c',
    );

    expect(rows.length).toBeGreaterThan(10);
    expect(rows.some((r) => r.x === null)).toBe(true);
  });

  test('declines at run time on a -0, NaN or list key, and the query still answers as the oracle', () => {
    const [[head, ret]] = SHAPES;
    const text = `${head} RETURN ${ret}`;

    for (const special of [-0, Number.NaN, [1, 2]]) {
      const g = randomGraph(9, special);

      expect(routeOf(text)!(g, {})).toBeUndefined();
      expect(bag(query(g, text))).toEqual(
        bag(query(g, `${head} WITH a, b, abs(1) AS one RETURN ${ret}`)),
      );
    }
  });

  test('declines at compile time: collect, a plain projection, a page, a WHERE, both keys on one end, an aggregate over neither end', () => {
    for (const text of [
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, b.k AS y, collect(b.n) AS xs',
      // A plain two-column PROJECTION: grouping it would collapse duplicate rows.
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, b.k AS y',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, b.k AS y, count(*) AS c LIMIT 3',
      'MATCH (a:P)-[:E]->(b) WHERE b.n > 1 RETURN a.k AS x, b.k AS y, count(*) AS c',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, a.n AS y, count(*) AS c',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, b.k AS y, sum(a.n + b.n) AS s',
    ]) {
      expect(routeOf(text)).toBeNull();
    }
  });
});
