/**
 * Item 3190: `MATCH (a…)-[:T]->{lo,hi}(b[:L]) RETURN sum(b.k)` with `hi <= 2`, from level sums with the self-loop trail
 * correction. ORACLE: `sum(b.k + 0)`, which the rung refuses (the argument is not a bare property), so the general
 * matcher enumerates the trails. The fixture has SELF LOOPS (one vertex with two), two-label edges, null / missing
 * values, a labelled endpoint, inline-property seeds, and both directions.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectTrailSum } from '../../executor/paths/trail-sum.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const LABELS: readonly string[][] = [['F'], ['E', 'F'], ['E'], ['F']];

const build = (override: Readonly<Record<number, unknown>> = {}): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = { k: i % 3 };

    if (i % 6 === 1) {
      properties.n = null;
    } else if (i % 6 !== 2) {
      properties.n = (i % 9) - 3;
    }

    if (i in override) {
      properties.n = override[i];
    }

    g.addVertex({ id: `v${i}`, labels: i % 4 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 5 === 0 ? `v${i}` : `v${(i * 11 + j * 7 + 3) % 40}`)!,
        labels: LABELS[(i + j) % 4],
        properties: {},
      });
    }
  }

  return g;
};

const taken = (text: string): boolean => {
  const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parsed.parts;

  return detectTrailSum(clauses, clauses.map(compileClause)) !== null;
};

const SHAPES: readonly string[] = [
  'MATCH (a:Q)-[:F]->{1,2}(z) RETURN sum(z.n) AS s',
  'MATCH (a)-[:F]->{0,2}(z) RETURN sum(z.n) AS s',
  'MATCH (a:Q)-[:F]->{2,2}(z) RETURN sum(z.n) AS s',
  'MATCH (a)-[:F]->{1,1}(z:Q) RETURN sum(z.n) AS s',
  'MATCH (a:P)<-[:E]-{1,2}(z) RETURN sum(z.n) AS s',
  'MATCH (a {k: 1})-[:F]->{0,1}(z) RETURN sum(z.k) AS s',
  'MATCH (a:Q)-[:F]->{1,2}(z:Q) RETURN sum(z.n) AS s',
];

describe('a short quantified trail summed from level sums (item 3190)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      const oracle = text.replace(/sum\((z\.[nk])\)/, 'sum($1 + 0)');

      expect(oracle).not.toBe(text);
      expect(taken(text)).toBe(true);
      expect(taken(oracle)).toBe(false);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }

  test('a self loop at the start: the double-loop walk is not a trail', () => {
    const h = new Graph();

    h.addVertex({ id: 'a', labels: ['Q'], properties: { n: 10 } });
    h.addVertex({ id: 'b', labels: ['P'], properties: { n: 3 } });

    for (const [id, to] of [
      ['l1', 'a'],
      ['l2', 'a'],
      ['x', 'b'],
    ]) {
      h.addEdge({
        id,
        from: h.getVertexById('a')!,
        to: h.getVertexById(to)!,
        labels: ['F'],
        properties: {},
      });
    }

    // Length 1: a, a, b = 23. Length 2 trails: l1 l2, l2 l1 (a, a), l1 x, l2 x (b, b) = 26. Not l1 l1 or l2 l2.
    expect([...query(h, 'MATCH (a:Q)-[:F]->{1,2}(z) RETURN sum(z.n) AS s')]).toEqual([{ s: 49 }]);
  });

  test('declines at compile time: ACYCLIC, undirected, two types, a clause WHERE, LIMIT, hi = 3', () => {
    for (const text of [
      'MATCH ACYCLIC (a:Q)-[:F]->{1,2}(z) RETURN sum(z.n) AS s',
      'MATCH (a:Q)-[:F]-{1,2}(z) RETURN sum(z.n) AS s',
      'MATCH (a:Q)-[:F|E]->{1,2}(z) RETURN sum(z.n) AS s',
      'MATCH (a:Q)-[:F]->{1,2}(z) WHERE a.k = 1 RETURN sum(z.n) AS s',
      'MATCH (a:Q)-[:F]->{1,2}(z) RETURN sum(z.n) AS s LIMIT 1',
      'MATCH (a:Q)-[:F]->{1,3}(z) RETURN sum(z.n) AS s',
    ]) {
      expect(taken(text)).toBe(false);
    }
  });

  test('declines at run time and agrees: a string value (reached or not), a huge value', () => {
    const outcome = (g: Graph, text: string): string => {
      try {
        return JSON.stringify([...query(g, text)]);
      } catch {
        return 'RAISED';
      }
    };
    const text = 'MATCH (a)-[:F]->{1,2}(z) RETURN sum(z.n) AS s';
    const oracle = text.replace('sum(z.n)', 'sum(z.n + 0)');
    // v3 is not an F endpoint here (the general path answers); every vertex a string is surely reached.
    const everywhere = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [i, 'x']));

    for (const g of [build({ 3: 'x' }), build(everywhere), build({ 3: 2 ** 52, 7: 2 ** 52 })]) {
      expect(outcome(g, text)).toBe(outcome(g, oracle));
    }

    expect(outcome(build(everywhere), text)).toBe('RAISED');
  });
});
