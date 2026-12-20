/**
 * Item 3236: `<non-optional MATCHes> WITH DISTINCT v RETURN count(*)` is `RETURN count(DISTINCT v)`. ORACLE: `WITH
 * DISTINCT v, v AS v2 RETURN count(*)`, the same distinct rows with two items, which the pass declines. Over nodes,
 * edges, a two-hop far end and a filtered match; OPTIONAL MATCH (a null `v` would count as a row), an alias, a path
 * variable and a non-`count(*)` RETURN decline.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { withDistinctVarCount } from '../../executor/distinct/with-distinct-var-count.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i, k: i % 5 },
    });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 9 === 0 ? `v${i}` : `v${(i * 7 + j * 3 + 1) % 40}`)!,
        labels: ['E'],
        properties: { w: j },
      });
    }
  }

  return g;
};

const clausesOf = (text: string): readonly Clause[] =>
  (parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] }).parts[0].clauses;

const oracleOf = (text: string, v: string): string =>
  text.replace(`WITH DISTINCT ${v} RETURN`, `WITH DISTINCT ${v}, ${v} AS ${v}2 RETURN`);

const CASES: readonly [string, string][] = [
  ['MATCH (a:P)-[:E]->(b) WITH DISTINCT b RETURN count(*) AS c', 'b'],
  ['MATCH (a:Q)-[r:E]->(b) WITH DISTINCT r RETURN count(*) AS c', 'r'],
  ['MATCH (a:P)-[:E]->(b) WITH DISTINCT a RETURN count(*) AS c', 'a'],
  ['MATCH (a:Q)-[:E]->(b)-[:E]->(c) WITH DISTINCT c RETURN count(*) AS c2', 'c'],
  ['MATCH (a:P)-[:E]->(b) WHERE b.k > 1 WITH DISTINCT b RETURN count(*) AS c', 'b'],
  ['MATCH (a:Q) MATCH (a)-[:E]->(b) WITH DISTINCT b RETURN count(*) AS c', 'b'],
];

const DECLINED: readonly string[] = [
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b:Q) WITH DISTINCT b RETURN count(*) AS c',
  'MATCH (a:P)-[:E]->(b) WITH DISTINCT b AS x RETURN count(*) AS c',
  'MATCH p = (a:Q)-[:E]->(b) WITH DISTINCT p RETURN count(*) AS c',
  'MATCH (a:P)-[:E]->(b) WITH DISTINCT b RETURN count(b) AS c',
  'MATCH (a:P)-[:E]->(b) WITH DISTINCT b LIMIT 3 RETURN count(*) AS c',
];

describe('WITH DISTINCT v RETURN count(*) is count(DISTINCT v) (item 3236)', () => {
  const g = build();

  for (const [text, v] of CASES) {
    test(text, () => {
      const oracle = oracleOf(text, v);
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(oracle).not.toBe(text);
      expect(withDistinctVarCount(clauses)).not.toBe(clauses);
      expect(withDistinctVarCount(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }

  for (const text of DECLINED) {
    test(`declines: ${text}`, () => {
      const clauses = clausesOf(text);

      expect(withDistinctVarCount(clauses)).toBe(clauses);
    });
  }

  test('the OPTIONAL case really differs: a null b is a row for WITH DISTINCT, not for count(DISTINCT b)', () => {
    const withDistinct = [...query(g, DECLINED[0])];
    const countDistinct = [
      ...query(g, 'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b:Q) RETURN count(DISTINCT b) AS c'),
    ];

    expect(withDistinct).not.toEqual(countDistinct);
  });
});
