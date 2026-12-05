/**
 * Item 3246: `count(v)` of a node or edge variable bound by non-optional MATCHes is `count(*)`. ORACLE:
 * `count(coalesce(v, v))`, the same non-null count, but not a bare variable, so the pass declines and the generic
 * count runs. OPTIONAL MATCH (a null `v` is not counted), a quantified segment (group variables bind lists), a path
 * variable, DISTINCT and an un-aliased item decline.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from './ast.js';
import { boundVarCountAsStar } from './executor/bound-var-count.js';
import { query } from './index.js';
import { parse } from './parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 4 },
    });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const clausesOf = (text: string): readonly Clause[] =>
  (parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] }).parts[0].clauses;

const CASES: readonly [string, string][] = [
  ['MATCH (a:Q)-[r:E]->(b)-[:E]->(c) RETURN count(r) AS x', 'r'],
  ['MATCH (a:P)-[:E]->(b) RETURN count(b) AS x', 'b'],
  ['MATCH (a:P)-[r:E]->(b) WHERE b.k > 1 RETURN a.k AS k, count(r) AS x', 'r'],
  ['MATCH (a:Q) MATCH (a)-[r:E]->(b) RETURN count(a) AS x, count(r) AS y', 'a'],
];

const oracleOf = (text: string, v: string): string =>
  text
    .replaceAll(`count(${v})`, `count(coalesce(${v}, ${v}))`)
    .replaceAll('count(r)', 'count(coalesce(r, r))');

const DECLINED: readonly string[] = [
  'MATCH (a:Q) OPTIONAL MATCH (a)-[r:E]->(b:Q) RETURN count(r) AS x',
  'MATCH (a:Q)-[r:E]->{1,2}(b) RETURN count(r) AS x',
  'MATCH p = (a:Q)-[:E]->(b) RETURN count(p) AS x',
  'MATCH (a:Q)-[r:E]->(b) RETURN count(DISTINCT b) AS x',
  'MATCH (a:Q)-[r:E]->(b) RETURN count(r)',
];

describe('count(<bound element>) is count(*) (item 3246)', () => {
  const g = build();

  for (const [text, v] of CASES) {
    test(text, () => {
      const oracle = oracleOf(text, v);
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(boundVarCountAsStar(clauses)).not.toBe(clauses);
      expect(boundVarCountAsStar(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }

  for (const text of DECLINED) {
    test(`declines: ${text}`, () => {
      const clauses = clausesOf(text);

      expect(boundVarCountAsStar(clauses)).toBe(clauses);
    });
  }

  test('the OPTIONAL case really differs: a null r is not counted, a row is', () => {
    const counted = [...query(g, DECLINED[0])] as { x: number }[];
    const rows = [
      ...query(g, 'MATCH (a:Q) OPTIONAL MATCH (a)-[r:E]->(b:Q) RETURN count(*) AS x'),
    ] as { x: number }[];

    expect(counted[0].x).toBeLessThan(rows[0].x);
  });
});
