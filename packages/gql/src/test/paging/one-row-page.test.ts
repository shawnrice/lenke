/**
 * Item 3242: an ungrouped aggregating RETURN's own ORDER BY, a literal LIMIT n >= 1 and SKIP 0 are dropped (its ONE
 * row cannot be reordered or cut). ORACLE: the same page with a COMPUTED sort key (`c + 0`) and PARAMETER bounds, both
 * of which the pass keeps, so the generic sort and page run. LIMIT 0 and SKIP 1 must still empty the result, and a grouped RETURN keeps its page.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { dropOneRowPage } from '../../executor/paging/one-row-page.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i, k: i % 4 },
    });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j + 2) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const clausesOf = (text: string): readonly Clause[] =>
  (parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] }).parts[0].clauses;

const H = 'MATCH (a:Q)-[:E]->(b)-[:E]->(c)';

// The oracle's page is PARAMETERS, which the pass keeps (a parameter could be 0).
const PARAMS = { one: 1, five: 5 };

const CASES: readonly [string, string][] = [
  [`${H} RETURN count(*) AS c ORDER BY c`, `${H} RETURN count(*) AS c ORDER BY c + 0`],
  [`${H} RETURN count(*) AS c LIMIT 1`, `${H} RETURN count(*) AS c ORDER BY c + 0 LIMIT $one`],
  [
    `${H} RETURN count(*) AS c SKIP 0 LIMIT 5`,
    `${H} RETURN count(*) AS c ORDER BY c + 0 LIMIT $five`,
  ],
  [
    'MATCH (a:P) RETURN collect(a.n) AS l, max(a.n) AS m ORDER BY m DESC',
    'MATCH (a:P) RETURN collect(a.n) AS l, max(a.n) AS m ORDER BY m + 0 DESC',
  ],
  [
    'MATCH (a:Z) RETURN count(*) AS c ORDER BY c LIMIT 1',
    'MATCH (a:Z) RETURN count(*) AS c ORDER BY c + 0 LIMIT $one',
  ],
];

const DECLINED: readonly string[] = [
  `${H} RETURN count(*) AS c LIMIT 0`,
  `${H} RETURN count(*) AS c SKIP 1`,
  `${H} RETURN c.k AS k, count(*) AS c ORDER BY c LIMIT 1`,
  `${H} RETURN count(*) AS c ORDER BY c + 0`,
];

describe('the page of a one-row aggregate is dropped (item 3242)', () => {
  const g = build();

  for (const [text, oracle] of CASES) {
    test(text, () => {
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(dropOneRowPage(clauses)).not.toBe(clauses);
      expect(dropOneRowPage(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle, PARAMS)]);
    });
  }

  for (const text of DECLINED) {
    test(`kept: ${text}`, () => {
      const clauses = clausesOf(text);

      expect(dropOneRowPage(clauses)).toBe(clauses);
    });
  }

  test('LIMIT 0 and SKIP 1 still empty the one row', () => {
    expect([...query(g, DECLINED[0])]).toEqual([]);
    expect([...query(g, DECLINED[1])]).toEqual([]);
  });
});
