import { describe, expect, test } from 'bun:test';

/**
 * Item 3299: `MATCH (a)-[:T]->(b) RETURN sum(a.p * b.q)` distributed per start. ORACLE: `sum(a.p * b.q + 0)`, a
 * two-term `arith` the rung declines (for integers `+ 0` changes no value). Each query runs TWICE, cold (the walk) and
 * warm (the CSR column, item 3127's second ask), and the ROUTE's own value is compared too. 40 random graphs from the
 * HIGH bits of an LCG (item 3298) with null and absent values, negatives, zero, self-loops, parallel edges, two labels
 * and two types. Non-integers, strings and unsafe magnitudes must reach the general path (a decline), whose answer or
 * error the query must match.
 */
import { Graph } from '@lenke/core';

import { detectHopProductSum } from '../../executor/aggregate/hop-product-sum.js';
import { compileClause, type compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routeOf = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const { clauses } = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;

  return detectHopProductSum(clauses, clauses.map(compileClause));
};

const randomGraph = (seed: number, value: (rnd: (n: number) => number) => unknown): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 30; i += 1) {
    const r = rnd(8);
    const properties: Record<string, unknown> = {};

    if (r === 0) {
      properties.n = null;
    } else if (r !== 1) {
      properties.n = value(rnd);
    }

    // A second key, so swapping which end reads which key changes the answer.
    properties.m = rnd(7) - 3;

    g.addVertex({ id: `v${i}`, labels: rnd(3) === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let e = 0; e < 60; e += 1) {
    const from = rnd(30);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${rnd(6) === 0 ? from : rnd(30)}`)!,
      labels: [rnd(4) === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

const ints = (rnd: (n: number) => number): number => rnd(21) - 10;

const SHAPES = [
  'MATCH (a:P)-[:E]->(b) RETURN sum(a.n * b.n) AS s',
  'MATCH (a:Q)-[:E]->(b) RETURN sum(b.n * a.n) AS s',
  'MATCH (a)<-[:E]-(b:Q) RETURN sum(a.n * b.n) AS s',
  'MATCH (a:P)-[:F]->(b:P) RETURN sum(a.n * b.n) AS s',
  'MATCH (a:P)-[:E]->(b) RETURN sum(b.m * a.n) AS s',
];

describe('sum(a.p * b.q) over one hop, distributed (item 3299)', () => {
  for (const text of SHAPES) {
    test(text, () => {
      const oracle = text.replace(/sum\((.*)\) AS s/, 'sum($1 + 0) AS s');
      const route = routeOf(text);

      expect(route).not.toBeNull();
      expect(routeOf(oracle)).toBeNull();

      for (let seed = 1; seed <= 40; seed += 1) {
        const g = randomGraph(seed, ints);
        const want = query(g, oracle);

        expect(query(g, text), `seed ${seed} cold`).toEqual(want);
        expect(query(g, text), `seed ${seed} warm`).toEqual(want);
        expect(route!(g, {}), `seed ${seed} route`).toEqual(want);
      }
    });
  }

  test('not vacuous: the sums are non-zero and nulls are reached', () => {
    const g = randomGraph(7, ints);
    const [{ s }] = query(g, SHAPES[0]);
    const [{ c }] = query(
      g,
      'MATCH (a:P)-[:E]->(b) WHERE a.n IS NULL OR b.n IS NULL RETURN count(*) AS c',
    );

    expect(s).not.toBe(0);
    expect(c).toBeGreaterThan(0);
  });

  test('declines to the general path: a fraction, a huge value, a string (which raises the same error)', () => {
    const [text] = SHAPES;
    const oracle = text.replace('a.n * b.n', 'a.n * b.n + 0');
    const fraction = randomGraph(3, (rnd) => rnd(7) + 0.5);
    const huge = randomGraph(3, (rnd) => (rnd(3) + 1) * 2 ** 40);

    for (const g of [fraction, huge]) {
      query(g, text);
      expect(routeOf(text)!(g, {})).toBeUndefined();
      expect(query(g, text)).toEqual(query(g, oracle));
    }

    const strings = randomGraph(3, (rnd) => (rnd(5) === 0 ? 'x' : rnd(9)));
    let message = '';

    try {
      query(strings, oracle);
    } catch (error) {
      ({ message } = error as Error);
    }

    expect(message).not.toBe('');
    expect(() => query(strings, text)).toThrow(message);
  });
});
