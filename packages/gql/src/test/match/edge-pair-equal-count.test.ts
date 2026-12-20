/**
 * Item 3191: `MATCH (a)-[r]-(b)-[s]-(c) WHERE r.k = s.k RETURN count(*)` as a per-middle tally. ORACLE: the same query
 * with a vacuous `AND b IS NOT NULL` (the rung refuses any other conjunct), so the general matcher enumerates the walks.
 * The weights cover every `=` case the tally keys on: `0` / `-0` (equal), `1` / `'1'` (not), booleans, `NaN` (equals
 * nothing), `Infinity`, null and missing; plus self loops, two-label edges, labelled nodes, both directions, a
 * multi-type and an untyped hop, and a small-integer key past the typed-array range.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectEdgePairEqualCount } from '../../executor/match/edge-pair-equal-count.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const W: readonly unknown[] = [
  0,
  -0,
  1,
  '1',
  true,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  2,
  70,
  0,
  1,
  2,
];
const LABELS: readonly string[][] = [['F'], ['E', 'F'], ['E'], ['F'], ['F']];

const build = (extra?: unknown): Graph => {
  const g = new Graph();

  for (let i = 0; i < 36; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  for (let i = 0; i < 36; i += 1) {
    for (let j = 0; j < 1 + (i % 4); j += 1) {
      const properties: Record<string, unknown> = {};
      const pick = (i * 5 + j * 3) % (W.length + 2);

      if (pick < W.length) {
        properties.w = W[pick];
      } else if (pick === W.length) {
        properties.w = null;
      }

      if (extra !== undefined && i === 7 && j === 0) {
        properties.w = extra;
      }

      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 7 === 0 ? `v${i}` : `v${(i * 11 + j * 5 + 4) % 36}`)!,
        labels: LABELS[(i + j) % LABELS.length],
        properties,
      });
    }
  }

  return g;
};

const taken = (text: string): boolean => {
  const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parsed.parts;

  return detectEdgePairEqualCount(clauses, clauses.map(compileClause)) !== null;
};

const oracleOf = (text: string): string => text.replace(' RETURN', ' AND b IS NOT NULL RETURN');

const SHAPES: readonly string[] = [
  'MATCH (a:Q)-[r:F]->(b)-[s:F]->(c) WHERE r.w = s.w RETURN count(*) AS c',
  'MATCH (a)-[r:F]->(b)-[s:E]->(c) WHERE s.w = r.w RETURN count(*) AS c',
  'MATCH (a)<-[r:F]-(b:Q)-[s:F]->(c:Q) WHERE r.w = s.w RETURN count(*) AS c',
  'MATCH (a:Q)-[r:E|F]->(b)<-[s]-(c) WHERE r.w = s.w RETURN count(*) AS c',
  'MATCH (a)-[r]->(b)-[s]->(c) WHERE r.w = s.w RETURN count(*) AS c',
];

describe('a two-hop edge-pair equality count, per middle vertex (item 3191)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      expect(taken(text)).toBe(true);
      expect(taken(oracleOf(text))).toBe(false);
      expect([...query(g, text)]).toEqual([...query(g, oracleOf(text))]);
    });
  }

  test('the walk counts the SAME self loop in both positions', () => {
    const h = new Graph();

    h.addVertex({ id: 'a', labels: ['Q'], properties: {} });
    h.addVertex({ id: 'b', labels: ['P'], properties: {} });
    h.addEdge({
      id: 'l',
      from: h.getVertexById('a')!,
      to: h.getVertexById('a')!,
      labels: ['F'],
      properties: { w: 1 },
    });
    h.addEdge({
      id: 'x',
      from: h.getVertexById('a')!,
      to: h.getVertexById('b')!,
      labels: ['F'],
      properties: { w: 1 },
    });

    expect([...query(h, SHAPES[0])]).toEqual([{ c: 2 }]);
  });

  test('declines: a second conjunct, an edge-to-node compare, a repeated variable, a third hop, DISTINCT', () => {
    for (const text of [
      'MATCH (a:Q)-[r:F]->(b)-[s:F]->(c) WHERE r.w = s.w AND a.k = 1 RETURN count(*) AS c',
      'MATCH (a:Q)-[r:F]->(b)-[s:F]->(c) WHERE r.w = c.w RETURN count(*) AS c',
      'MATCH (a:Q)-[r:F]->(b)-[s:F]->(a) WHERE r.w = s.w RETURN count(*) AS c',
      'MATCH (a:Q)-[r:F]->(b)-[s:F]->(c)-[t:F]->(d) WHERE r.w = s.w RETURN count(*) AS c',
      'MATCH (a:Q)-[r:F]->(b)-[s:F]->(c) WHERE r.w = s.w RETURN count(DISTINCT c) AS c',
    ]) {
      expect(taken(text)).toBe(false);
    }
  });

  test('a list-valued weight hands the query back, and the answer still agrees', () => {
    const h = build([1, 2]);

    expect([...query(h, SHAPES[4])]).toEqual([...query(h, oracleOf(SHAPES[4]))]);
  });

  test('EQUAL lists on both hops: structural =, so the rung must hand the query back', () => {
    const h = new Graph();

    for (const id of ['a', 'b', 'c']) {
      h.addVertex({ id, labels: ['Q'], properties: {} });
    }

    h.addEdge({
      id: 'r',
      from: h.getVertexById('a')!,
      to: h.getVertexById('b')!,
      labels: ['F'],
      properties: { w: [1, 2] },
    });
    h.addEdge({
      id: 's',
      from: h.getVertexById('b')!,
      to: h.getVertexById('c')!,
      labels: ['F'],
      properties: { w: [1, 2] },
    });

    expect([...query(h, SHAPES[0])]).toEqual([...query(h, oracleOf(SHAPES[0]))]);
  });
});
