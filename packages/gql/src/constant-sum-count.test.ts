/**
 * Item 3239: `sum(<integer literal c>)` is `c * count(*)` in an aliased RETURN / WITH item. ORACLE: `sum(c + 0)`, whose
 * argument is no longer a literal, so the pass declines and the generic `sum` adds `c` per row. Grouped, nested inside
 * an expression (`arith.tail`), an EMPTY match (0 on both), and through a WITH; a float, `-0`, DISTINCT, an un-aliased
 * item and a literal past the 2^21 bound decline.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from './ast.js';
import { constantSumAsCount } from './executor/constant-sum-count.js';
import { query } from './index.js';
import { parse } from './parser.js';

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
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % 40}`)!,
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
  ['MATCH (a:Q)-[:E]->(b) RETURN sum(1) AS s', 'MATCH (a:Q)-[:E]->(b) RETURN sum(1 + 0) AS s'],
  [
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN sum(2) AS s',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN sum(2 + 0) AS s',
  ],
  [
    'MATCH (a:P)-[:E]->(b) RETURN a.k AS k, sum(-3) AS s',
    'MATCH (a:P)-[:E]->(b) RETURN a.k AS k, sum(-3 + 0) AS s',
  ],
  [
    'MATCH (a:P)-[:E]->(b) RETURN 1 + sum(2) AS s',
    'MATCH (a:P)-[:E]->(b) RETURN 1 + sum(2 + 0) AS s',
  ],
  ['MATCH (a:Z)-[:E]->(b) RETURN sum(7) AS s', 'MATCH (a:Z)-[:E]->(b) RETURN sum(7 + 0) AS s'],
  [
    'MATCH (a:P)-[:E]->(b) WITH sum(5) AS s RETURN s',
    'MATCH (a:P)-[:E]->(b) WITH sum(5 + 0) AS s RETURN s',
  ],
];

const DECLINED: readonly string[] = [
  'MATCH (a:P) RETURN sum(0.5) AS s',
  'MATCH (a:P) RETURN sum(-0.0) AS s',
  'MATCH (a:P) RETURN sum(DISTINCT 2) AS s',
  'MATCH (a:P) RETURN sum(2)',
  'MATCH (a:P) RETURN sum(4194304) AS s',
];

describe('sum(<integer literal>) is c * count(*) (item 3239)', () => {
  const g = build();

  for (const [text, oracle] of CASES) {
    test(text, () => {
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(constantSumAsCount(clauses)).not.toBe(clauses);
      expect(constantSumAsCount(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }

  for (const text of DECLINED) {
    test(`declines: ${text}`, () => {
      const clauses = clausesOf(text);

      expect(constantSumAsCount(clauses)).toBe(clauses);
    });
  }

  test('an empty match sums to 0 on both spellings', () => {
    expect([...query(g, CASES[4][0])]).toEqual([{ s: 0 }]);
  });
});

describe('min / max / avg of a literal are nullif(count(*), 0) * 0 + c (item 3247)', () => {
  const g = build();

  for (const [text, oracle] of [
    [
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN min(2) AS m',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN min(2 + 0) AS m',
    ],
    [
      'MATCH (a:P)-[:E]->(b) RETURN max(0.5) AS m',
      'MATCH (a:P)-[:E]->(b) RETURN max(0.5 + 0) AS m',
    ],
    [
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS k, max(-3) AS m',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS k, max(-3 + 0) AS m',
    ],
    ['MATCH (a:P)-[:E]->(b) RETURN avg(4) AS m', 'MATCH (a:P)-[:E]->(b) RETURN avg(4 + 0) AS m'],
    ['MATCH (a:Z)-[:E]->(b) RETURN min(7) AS m', 'MATCH (a:Z)-[:E]->(b) RETURN min(7 + 0) AS m'],
  ] as const) {
    test(text, () => {
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(constantSumAsCount(clauses)).not.toBe(clauses);
      expect(constantSumAsCount(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }

  test('an empty match answers null, not 0', () => {
    expect([...query(g, 'MATCH (a:Z)-[:E]->(b) RETURN min(7) AS m')]).toEqual([{ m: null }]);
  });

  test('declines: a float avg, -0, a string, DISTINCT', () => {
    for (const text of [
      'MATCH (a:P) RETURN avg(0.5) AS m',
      'MATCH (a:P) RETURN min(-0.0) AS m',
      "MATCH (a:P) RETURN max('x') AS m",
      'MATCH (a:P) RETURN max(DISTINCT 2) AS m',
    ]) {
      const clauses = clausesOf(text);

      expect(constantSumAsCount(clauses)).toBe(clauses);
    }
  });
});
