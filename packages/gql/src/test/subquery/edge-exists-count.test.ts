/**
 * Item 3205: `MATCH (a…) WHERE [NOT] EXISTS { (a)-[r:T]->(z) WHERE f(r) } RETURN count(*)` in the `chainStarCount` slot,
 * ahead of `countShortcut`. ORACLE: the same query with a vacuous `AND a IS NOT NULL` on the outer WHERE (the rung
 * refuses any other conjunct), so `countShortcut` evaluates the subquery per start. Covers `NOT EXISTS` (clause and
 * inline filters), the un-aliased `EXISTS` (item 3193's pass needs an alias), `COUNT { } = 0` (normalized to
 * `NOT EXISTS`), an inward hop to a labelled far end, an inline-property start, and the gates.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { compileClause } from '../../executor/rewrites.js';
import { detectEdgeExistsCount } from '../../executor/subquery/edge-exists-distinct.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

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

const taken = (text: string): boolean => {
  const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parsed.parts;

  return detectEdgeExistsCount(clauses, clauses.map(compileClause)) !== null;
};

const oracleOf = (text: string): string => text.replace(' RETURN', ' AND a IS NOT NULL RETURN');

const SHAPES: readonly string[] = [
  'MATCH (a:P) WHERE NOT EXISTS { (a)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
  'MATCH (a:P) WHERE NOT EXISTS { (a)-[r:E WHERE r.w <= 1]->(z) } RETURN count(*) AS c',
  'MATCH (a:P) WHERE EXISTS { (a)-[r:E]->() WHERE r.w > 2 } RETURN count(*)',
  'MATCH (a:Q) WHERE NOT EXISTS { MATCH (a)<-[r:F]-(z:Q) WHERE r.w IS NOT NULL } RETURN count(*) AS c',
  'MATCH (a {k: 1}) WHERE NOT EXISTS { (a)-[r]->() WHERE r.w >= 0 } RETURN count(*) AS c',
];

describe('[NOT] EXISTS over one edge-filtered hop under count(*) (item 3205)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      expect(taken(text)).toBe(true);
      expect(taken(oracleOf(text))).toBe(false);
      expect([...query(g, text)]).toEqual([...query(g, oracleOf(text))]);
    });
  }

  test('COUNT { … } = 0 reaches it as NOT EXISTS and agrees', () => {
    const text = 'MATCH (a:P) WHERE COUNT { (a)-[r:E]->() WHERE r.w > 2 } = 0 RETURN count(*) AS c';

    expect([...query(g, text)]).toEqual([...query(g, oracleOf(SHAPES[0]))]);
  });

  test('declined: a raising filter, a labelled inner start, two hops, an uncorrelated subquery', () => {
    for (const text of [
      'MATCH (a:P) WHERE NOT EXISTS { (a)-[r:E]->() WHERE r.w + 1 > 2 } RETURN count(*) AS c',
      'MATCH (a:P) WHERE NOT EXISTS { (a:Q)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
      'MATCH (a:P) WHERE NOT EXISTS { (a)-[r:E]->()-[s:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
      'MATCH (a:P) WHERE NOT EXISTS { (b)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
    ]) {
      expect(taken(text)).toBe(false);
    }
  });
});
