/**
 * Item 3235: a `WITH … ORDER BY` (no SKIP / LIMIT) before a RETURN of only `count` / `sum` / `avg` / `min` / `max` drops
 * its sort. ORACLE: the same query with `SKIP 0` on the WITH, which selects nothing away but makes the pass decline, so
 * the sort runs. Values are integers (a float sum's bits may move under the precision contract, which `toEqual`
 * cannot express) and strings; keys are missing on some nodes.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { dropWithOrderBeforeAggregate } from '../../executor/paging/with-order-aggregate.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 50; i += 1) {
    const properties: Record<string, unknown> = { n: i * 3 - 40, s: `s${(i * 7) % 11}` };

    if (i % 6 !== 0) {
      properties.k = i % 9;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 50; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % 50}`)!,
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
  [
    'MATCH (a:P)-[:E]->(b) WITH b ORDER BY b.n RETURN count(*) AS c',
    'MATCH (a:P)-[:E]->(b) WITH b ORDER BY b.n SKIP 0 RETURN count(*) AS c',
  ],
  [
    'MATCH (a:P)-[:E]->(b) WITH b.n AS n ORDER BY n DESC RETURN max(n) AS m, min(n) AS lo',
    'MATCH (a:P)-[:E]->(b) WITH b.n AS n ORDER BY n DESC SKIP 0 RETURN max(n) AS m, min(n) AS lo',
  ],
  [
    'MATCH (a:Q)-[:E]->(b) WITH b, a ORDER BY b.s, a.n RETURN sum(b.k) AS s, avg(a.n) AS m',
    'MATCH (a:Q)-[:E]->(b) WITH b, a ORDER BY b.s, a.n SKIP 0 RETURN sum(b.k) AS s, avg(a.n) AS m',
  ],
  [
    'MATCH (a:P) WITH a.s AS s ORDER BY s RETURN min(s) AS lo, max(s) AS hi, count(s) AS c',
    'MATCH (a:P) WITH a.s AS s ORDER BY s SKIP 0 RETURN min(s) AS lo, max(s) AS hi, count(s) AS c',
  ],
];

const DECLINED: readonly string[] = [
  'MATCH (a:P) WITH a ORDER BY a.n LIMIT 5 RETURN count(*) AS c',
  'MATCH (a:P) WITH a ORDER BY a.n RETURN collect(a.n) AS l',
  'MATCH (a:P) WITH a ORDER BY a.n RETURN a.k AS k, count(*) AS c',
  'MATCH (a:P) WITH a ORDER BY a.n + 1 RETURN count(*) AS c',
  'MATCH (a:P) WITH a ORDER BY a.n RETURN count(*) AS c ORDER BY c',
];

describe('a WITH sort before order-free aggregates is dropped (item 3235)', () => {
  const g = build();

  for (const [text, oracle] of CASES) {
    test(text, () => {
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(dropWithOrderBeforeAggregate(clauses)).not.toBe(clauses);
      expect(dropWithOrderBeforeAggregate(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }

  for (const text of DECLINED) {
    test(`declines: ${text}`, () => {
      const clauses = clausesOf(text);

      expect(dropWithOrderBeforeAggregate(clauses)).toBe(clauses);
    });
  }
});
