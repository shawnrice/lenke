/**
 * Item 3192: `MATCH (a…)-[r:T]->(z) WHERE <reads only r> RETURN count(DISTINCT a)` as per-start existence, stopping at
 * the first passing edge. ORACLE: the same query with a vacuous `AND z IS NOT NULL` (the filter then reads two
 * variables, so the rung refuses it). The weights mix numbers, null, missing, NaN and a string (so the ordering
 * compare's non-number arm is reached), over self loops, two-label edges, labelled starts and far ends, both
 * directions, a parameter bound, a label disjunction and an inline-property start (the `seedVertices` arm).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { compileClause } from '../../executor/rewrites.js';
import { detectEdgeExistsDistinct } from '../../executor/subquery/edge-exists-distinct.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const W: readonly unknown[] = [0, 3, null, Number.NaN, 'x', 4, 1, -0, 2.5, 7];
const LABELS: readonly string[][] = [['E'], ['E', 'F'], ['F'], ['E']];
const VERTEX_LABELS: readonly string[][] = [['P', 'Q'], ['P'], ['R']];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: VERTEX_LABELS[i % 3],
      properties: { k: i % 4 },
    });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      const pick = (i * 3 + j * 7) % (W.length + 1);
      const properties: Record<string, unknown> = pick < W.length ? { w: W[pick] } : {};

      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 9 === 0 ? `v${i}` : `v${(i * 13 + j * 5 + 2) % 40}`)!,
        labels: LABELS[(i + j) % 4],
        properties,
      });
    }
  }

  return g;
};

const taken = (text: string): boolean => {
  const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parsed.parts;

  return detectEdgeExistsDistinct(clauses, clauses.map(compileClause)) !== null;
};

const SHAPES: readonly [string, string][] = [
  [
    'MATCH (a:P)-[r:E]->(z) WHERE r.w > 2 RETURN count(DISTINCT a) AS c',
    'MATCH (a:P)-[r:E]->(z) WHERE r.w > 2 AND z IS NOT NULL RETURN count(DISTINCT a) AS c',
  ],
  [
    'MATCH (a:P)-[r:E WHERE r.w <= 1]->(z) RETURN count(DISTINCT a) AS c',
    'MATCH (a:P)-[r:E]->(z) WHERE r.w <= 1 AND z IS NOT NULL RETURN count(DISTINCT a) AS c',
  ],
  [
    'MATCH (a:Q)<-[r:F]-(z:P) WHERE r.w >= 0 RETURN count(DISTINCT a) AS c',
    'MATCH (a:Q)<-[r:F]-(z:P) WHERE r.w >= 0 AND z IS NOT NULL RETURN count(DISTINCT a) AS c',
  ],
  [
    'MATCH (a)-[r]->(z) WHERE r.w IS NOT NULL RETURN count(DISTINCT a) AS c',
    'MATCH (a)-[r]->(z) WHERE r.w IS NOT NULL AND z IS NOT NULL RETURN count(DISTINCT a) AS c',
  ],
  [
    'MATCH (a:P|R)-[r:E|F]->(z) WHERE r.w = 3 RETURN count(DISTINCT a) AS c',
    'MATCH (a:P|R)-[r:E|F]->(z) WHERE r.w = 3 AND z IS NOT NULL RETURN count(DISTINCT a) AS c',
  ],
  [
    'MATCH (a:P {k: 1})-[r:E]->(z) WHERE r.w < 5 RETURN count(DISTINCT a) AS c',
    'MATCH (a:P {k: 1})-[r:E]->(z) WHERE r.w < 5 AND z IS NOT NULL RETURN count(DISTINCT a) AS c',
  ],
  [
    'MATCH (a:P)-[r:E]->(z) WHERE r.w > $lo RETURN count(DISTINCT a) AS c',
    'MATCH (a:P)-[r:E]->(z) WHERE r.w > $lo AND z IS NOT NULL RETURN count(DISTINCT a) AS c',
  ],
];

describe('edge-filtered count(DISTINCT a) as per-start existence (item 3192)', () => {
  const g = build();

  for (const [text, oracle] of SHAPES) {
    test(text, () => {
      expect(taken(text)).toBe(true);
      expect(taken(oracle)).toBe(false);

      for (const lo of [-1, 2, 2.5, 'a']) {
        expect([...query(g, text, { lo })]).toEqual([...query(g, oracle, { lo })]);
      }
    });
  }

  test('declines: a filter that can raise, a filter reading the start, both WHERE forms, count(DISTINCT z)', () => {
    for (const text of [
      'MATCH (a:P)-[r:E]->(z) WHERE r.w + 1 > 2 RETURN count(DISTINCT a) AS c',
      'MATCH (a:P)-[r:E]->(z) WHERE r.w > a.k RETURN count(DISTINCT a) AS c',
      'MATCH (a:P)-[r:E WHERE r.w > 0]->(z) WHERE r.w < 5 RETURN count(DISTINCT a) AS c',
      'MATCH (a:P)-[r:E]->(z) WHERE r.w > 2 RETURN count(DISTINCT z) AS c',
    ]) {
      expect(taken(text)).toBe(false);
    }
  });

  test('an EQUALITY against a parameter keeps the general compare: NaN, -0 and 0 bounds', () => {
    const text = 'MATCH (a:P)-[r:E]->(z) WHERE r.w = $lo RETURN count(DISTINCT a) AS c';
    const oracle =
      'MATCH (a:P)-[r:E]->(z) WHERE r.w = $lo AND z IS NOT NULL RETURN count(DISTINCT a) AS c';

    for (const lo of [Number.NaN, -0, 0, 3]) {
      expect([...query(g, text, { lo })]).toEqual([...query(g, oracle, { lo })]);
    }
  });
});
