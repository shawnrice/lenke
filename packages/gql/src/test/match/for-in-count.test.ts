/**
 * Item 3211: `FOR x IN [distinct literals] MATCH (a… {k: x}) … RETURN count(*)` normalizes to `a.k IN [...]`. ORACLE:
 * the same query with one list item written as an EXPRESSION (`1 + 2` for `3`, `'b' || ''` for `'b'`): no longer a
 * literal, so the pass declines and FOR runs per element. Plus the pass directly: duplicates, null, a second read of
 * `x`, and a non-count RETURN are left alone. Item 3593 adds the clause-WHERE spelling (`WHERE a.k = x`).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { inlineForInCount } from '../../executor/match/for-in-count.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const S: readonly string[] = ['a', 'b', 'c'];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    const properties: Record<string, unknown> = { n: i, s: S[i % 3], f: i % 2 === 0 };

    if (i % 7 !== 0) {
      properties.k = i % 6 === 5 ? -0 : i % 6;
    }

    g.addVertex({ id: `v${i}`, labels: i % 4 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 60; i += 1) {
    g.addEdge({
      id: `e${i}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + 2) % 60}`)!,
      labels: ['E'],
      properties: {},
    });
  }

  return g;
};

const clausesOf = (text: string): readonly Clause[] =>
  (parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] }).parts[0].clauses;

const CASES: [string, string][] = [
  [
    'FOR x IN [1, 2, 3] MATCH (a:P {k: x}) RETURN count(*) AS c',
    'FOR x IN [1, 2, 1 + 2] MATCH (a:P {k: x}) RETURN count(*) AS c',
  ],
  [
    "FOR x IN ['a', 'b'] MATCH (a:Q {s: x}) RETURN count(*) AS c",
    "FOR x IN ['a', 'b' || ''] MATCH (a:Q {s: x}) RETURN count(*) AS c",
  ],
  [
    'FOR x IN [0, 4] MATCH (a:P {k: x}) WHERE a.n > 10 RETURN count(*) AS c',
    'FOR x IN [0, 2 + 2] MATCH (a:P {k: x}) WHERE a.n > 10 RETURN count(*) AS c',
  ],
  [
    'FOR x IN [true] MATCH (a:P {f: x, k: 2}) RETURN count(*) AS c',
    'FOR x IN [NOT false] MATCH (a:P {f: x, k: 2}) RETURN count(*) AS c',
  ],
  [
    'FOR x IN [1, 3] MATCH (a:P {k: x})-[:E]->(b) RETURN count(*) AS c',
    'FOR x IN [1, 1 + 2] MATCH (a:P {k: x})-[:E]->(b) RETURN count(*) AS c',
  ],
  // Item 3593: the clause-WHERE spelling of the same equality.
  [
    'FOR x IN [1, 2, 3] MATCH (a:P) WHERE a.k = x RETURN count(*) AS c',
    'FOR x IN [1, 2, 1 + 2] MATCH (a:P) WHERE a.k = x RETURN count(*) AS c',
  ],
  [
    "FOR x IN ['a', 'c'] MATCH (a:Q) WHERE x = a.s RETURN count(*) AS c",
    "FOR x IN ['a', 'c' || ''] MATCH (a:Q) WHERE x = a.s RETURN count(*) AS c",
  ],
  [
    'FOR x IN [0, 4] MATCH (a:P) WHERE a.n > 10 AND a.k = x RETURN count(*) AS c',
    'FOR x IN [0, 2 + 2] MATCH (a:P) WHERE a.n > 10 AND a.k = x RETURN count(*) AS c',
  ],
  [
    'FOR x IN [1, 2] MATCH (a:P) WHERE a.k = x AND a.n < 50 AND a.f = true RETURN count(*) AS c',
    'FOR x IN [1, 1 + 1] MATCH (a:P) WHERE a.k = x AND a.n < 50 AND a.f = true RETURN count(*) AS c',
  ],
  [
    'FOR x IN [1, 3] MATCH (a:P {f: false})-[:E]->(b) WHERE a.k = x RETURN count(*) AS c',
    'FOR x IN [1, 1 + 2] MATCH (a:P {f: false})-[:E]->(b) WHERE a.k = x RETURN count(*) AS c',
  ],
];

describe('FOR over a distinct literal list under count(*) (item 3211)', () => {
  const g = build();

  for (const [text, oracle] of CASES) {
    test(text, () => {
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(inlineForInCount(clauses)).not.toBe(clauses);
      expect(inlineForInCount(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }

  test('a -0 element matches stored 0 and -0, as = does', () => {
    const text = 'FOR x IN [-0.0] MATCH (a:P {k: x}) RETURN count(*) AS c';

    expect([...query(g, text)]).toEqual([
      ...query(g, 'FOR x IN [0 - 0] MATCH (a:P {k: x}) RETURN count(*) AS c'),
    ]);
  });

  test('the WHERE spelling: a -0 element matches stored 0 and -0, as = does', () => {
    const text = 'FOR x IN [-0.0] MATCH (a:P) WHERE a.k = x RETURN count(*) AS c';

    expect([...query(g, text)]).toEqual([
      ...query(g, 'FOR x IN [0 - 0] MATCH (a:P) WHERE a.k = x RETURN count(*) AS c'),
    ]);
  });

  test('the WHERE spelling left alone: OR, x read again, <>, another variable, duplicates, null', () => {
    for (const text of [
      'FOR x IN [1, 2] MATCH (a:P) WHERE a.k = x OR a.n = 1 RETURN count(*) AS c',
      'FOR x IN [1, 2] MATCH (a:P) WHERE a.k = x AND a.n > x RETURN count(*) AS c',
      'FOR x IN [1, 2] MATCH (a:P {n: x}) WHERE a.k = x RETURN count(*) AS c',
      'FOR x IN [1, 2] MATCH (a:P) WHERE a.k <> x RETURN count(*) AS c',
      'FOR x IN [1, 2] MATCH (a:P)-[:E]->(b) WHERE b.k = x RETURN count(*) AS c',
      'FOR x IN [1, 2, 1] MATCH (a:P) WHERE a.k = x RETURN count(*) AS c',
      'FOR x IN [1, null] MATCH (a:P) WHERE a.k = x RETURN count(*) AS c',
      'FOR x IN [1, 2] MATCH (a:P) WHERE a.k = x RETURN x, count(*) AS c',
    ]) {
      const clauses = clausesOf(text);

      expect(inlineForInCount(clauses)).toBe(clauses);
    }
  });

  test('left alone: duplicates (incl. 0 / -0), null, x read again, a non-count RETURN, OPTIONAL', () => {
    for (const text of [
      'FOR x IN [1, 2, 1] MATCH (a:P {k: x}) RETURN count(*) AS c',
      'FOR x IN [0, -0.0] MATCH (a:P {k: x}) RETURN count(*) AS c',
      'FOR x IN [1, null] MATCH (a:P {k: x}) RETURN count(*) AS c',
      'FOR x IN [1, 2] MATCH (a:P {k: x}) WHERE a.n > x RETURN count(*) AS c',
      'FOR x IN [1, 2] MATCH (a:P {k: x, n: x}) RETURN count(*) AS c',
      'FOR x IN [1, 2] MATCH (a:P {k: x}) RETURN x, count(*) AS c',
      'FOR x IN [1, 2] OPTIONAL MATCH (a:P {k: x}) RETURN count(*) AS c',
    ]) {
      const clauses = clausesOf(text);

      expect(inlineForInCount(clauses)).toBe(clauses);
    }
  });
});
