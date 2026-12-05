/**
 * Item 3237: `path_length(p)` of a FIXED pattern bound by a non-optional MATCH is the literal hop count. ORACLE: a
 * `WITH p` between the MATCH and the RETURN (it narrows scope, so `dropPassThroughWith` keeps it, and the clauses are
 * no longer `MATCH…, RETURN`), which leaves the generic `path_length` to answer.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from './ast.js';
import { foldFixedPathLength } from './executor/fixed-path-length.js';
import { query } from './index.js';
import { parse } from './parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 9 === 0 ? `v${i}` : `v${(i * 7 + j * 3 + 1) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const clausesOf = (text: string): readonly Clause[] =>
  (parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] }).parts[0].clauses;

const oracleOf = (text: string): string => text.replace(' RETURN ', ' WITH p RETURN ');

const CASES: readonly string[] = [
  'MATCH p = (a:Q)-[:E]->(b) RETURN sum(path_length(p)) AS s',
  'MATCH p = (a:Q)-[:E]->(b)-[:E]->(c) RETURN max(path_length(p)) AS m, min(path_length(p)) AS lo',
  'MATCH p = (a:P)<-[:E]-(b:Q) RETURN avg(path_length(p) * 3 + 1) AS m',
  'MATCH p = (a:Q)-[:E]-(b) RETURN count(*) AS c, sum(path_length(p)) AS s',
  // Item 3239: inside `arith.tail` too (`3 * path_length(p)`), which a one-level mapper missed.
  'MATCH p = (a:Q)-[:E]->(b) RETURN sum(3 * path_length(p)) AS s',
];

const DECLINED: readonly string[] = [
  'MATCH (x:Q) OPTIONAL MATCH p = (x)-[:E]->(b:Q) RETURN sum(path_length(p)) AS s',
  'MATCH p = (a:Q)-[:E]->{1,3}(b) RETURN sum(path_length(p)) AS s',
  'MATCH p = (a:Q)-[:E]->(b) RETURN path_length(p)',
  'MATCH p = (a:Q)-[:E]->(b) WITH p RETURN sum(path_length(p)) AS s',
];

describe('path_length of a fixed pattern is a literal (item 3237)', () => {
  const g = build();

  for (const text of CASES) {
    test(text, () => {
      const oracle = oracleOf(text);
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(oracle).not.toBe(text);
      expect(foldFixedPathLength(clauses)).not.toBe(clauses);
      expect(foldFixedPathLength(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }

  for (const text of DECLINED) {
    test(`declines: ${text}`, () => {
      const clauses = clausesOf(text);

      expect(foldFixedPathLength(clauses)).toBe(clauses);
    });
  }

  test('the var-length and OPTIONAL declines answer as the generic path does', () => {
    for (const text of DECLINED.slice(0, 2)) {
      expect([...query(g, text)]).toEqual([...query(g, oracleOf(text))]);
    }
  });
});
