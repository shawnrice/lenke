/**
 * Item 3193: `MATCH (a…) WHERE EXISTS { (a)-[r…]-(z) WHERE f } RETURN count(*) AS c` normalizes to item 3192's
 * `count(DISTINCT a)` shape. ORACLE: the same query WITHOUT an alias, which the pass refuses (the output column would
 * be renamed), so the subquery runs per start; the VALUES are compared. Also the pass itself, directly: what it
 * builds, and what it must leave alone.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from './ast.js';
import { normalizeExistsEdgeCount } from './executor/exists-edge-count.js';
import { query } from './index.js';
import { parse } from './parser.js';

const W: readonly unknown[] = [0, 3, null, Number.NaN, 'x', 4, 1, 2.5];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 4 },
    });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      const pick = (i * 3 + j * 7) % (W.length + 1);

      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 9 === 0 ? `v${i}` : `v${(i * 13 + j * 5 + 2) % 40}`)!,
        labels: (i + j) % 3 === 0 ? ['E', 'F'] : ['E'],
        properties: pick < W.length ? { w: W[pick] } : {},
      });
    }
  }

  return g;
};

const clausesOf = (text: string): readonly Clause[] =>
  (parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] }).parts[0].clauses;

const valuesOf = (rows: readonly Record<string, unknown>[]): unknown[] =>
  rows.map((r) => Object.values(r));

const SHAPES: readonly string[] = [
  'MATCH (a:P) WHERE EXISTS { MATCH (a)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
  'MATCH (a:P) WHERE EXISTS { (a)-[r:E]->(z) WHERE r.w <= 1 } RETURN count(*) AS c',
  'MATCH (a:Q) WHERE EXISTS { (a)<-[r:F]-(z:Q) WHERE r.w IS NOT NULL } RETURN count(*) AS c',
  'MATCH (a {k: 1}) WHERE EXISTS { (a)-[r]->() WHERE r.w > 0 } RETURN count(*) AS c',
  'MATCH (a:P) WHERE COUNT { (a)-[r:E]->() WHERE r.w > 2 } > 0 RETURN count(*) AS c',
];

describe('a one-hop edge-filtered EXISTS under count(*) (item 3193)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      const oracle = text.replace(' AS c', '');

      expect(valuesOf([...query(g, text)] as Record<string, unknown>[])).toEqual(
        valuesOf([...query(g, oracle)] as Record<string, unknown>[]),
      );
      expect([...query(g, text)][0]).toHaveProperty('c');
    });
  }

  test('the pass builds the count(DISTINCT a) shape, keeping the alias', () => {
    const out = normalizeExistsEdgeCount(clausesOf(SHAPES[0]));
    const [m, ret] = out;

    expect(m.kind === 'match' && m.patterns[0].segments.length).toBe(1);
    expect(m.kind === 'match' && m.where?.kind).toBe('compare');
    expect(ret.kind === 'return' && ret.projection.items[0]).toEqual({
      expr: {
        kind: 'func',
        name: 'count',
        args: [{ kind: 'var', name: 'a' }],
        distinct: true,
        star: false,
      },
      alias: 'c',
    });
  });

  test('left alone: no alias, NOT EXISTS, no inner WHERE, two hops, a labelled inner start, another conjunct, uncorrelated', () => {
    for (const text of [
      'MATCH (a:P) WHERE EXISTS { (a)-[r:E]->() WHERE r.w > 2 } RETURN count(*)',
      'MATCH (a:P) WHERE NOT EXISTS { (a)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
      'MATCH (a:P) WHERE EXISTS { (a)-[r:E]->() } RETURN count(*) AS c',
      'MATCH (a:P) WHERE EXISTS { (a)-[r:E]->()-[s:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
      'MATCH (a:P) WHERE EXISTS { (a:Q)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
      'MATCH (a:P) WHERE EXISTS { (a)-[r:E]->() WHERE r.w > 2 } AND a.k = 1 RETURN count(*) AS c',
      'MATCH (a:P) WHERE EXISTS { (a)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c, abs(1) AS one',
      // An UNCORRELATED subquery: a different start variable is the same EXISTS for every row, not a per-start test.
      'MATCH (a:P) WHERE EXISTS { (b)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
    ]) {
      const clauses = clausesOf(text);

      expect(normalizeExistsEdgeCount(clauses)).toBe(clauses);
    }
  });
});
