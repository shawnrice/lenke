/**
 * Item 3209: `MATCH … WITH <prop/var> AS x … WHERE f(x) RETURN count(*)` normalizes to the MATCH's own filtered count.
 * ORACLE: the same query with an extra unused `a.n + 0 AS zz` item (arithmetic may raise, so the pass refuses it and the
 * general WITH pipeline runs). Plus the pass itself: what it builds, and what it leaves alone.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { inlineWithFilterCount } from '../../executor/match/with-filter-count.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { k: i % 11, n: i },
    });
  }

  for (let i = 0; i < 60; i += 1) {
    g.addEdge({
      id: `e${i}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + 3) % 60}`)!,
      labels: ['E'],
      properties: { w: i % 4 },
    });
  }

  return g;
};

const clausesOf = (text: string): readonly Clause[] =>
  (parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] }).parts[0].clauses;

/** The extra unused item goes into the WITH's projection, before the WITH's own WHERE (not the MATCH's). */
const oracleOf = (text: string): string => {
  const at = text.indexOf(' WITH ');
  const tail = text.slice(at).replace(' WHERE', ', a.n + 0 AS zz WHERE');

  return text.slice(0, at) + tail;
};

const SHAPES: readonly string[] = [
  'MATCH (a:P) WITH a.k AS k WHERE k > 5 RETURN count(*) AS c',
  'MATCH (a:Q) WHERE a.n > 10 WITH a.k AS k WHERE k IS NOT NULL RETURN count(*) AS c',
  'MATCH (a:P) WITH a.k AS k, a.n AS m WHERE k < m AND m > 20 RETURN count(*) AS c',
  'MATCH (a:P) WITH a.k AS a WHERE a = 3 RETURN count(*) AS c',
  'MATCH (a:P)-[r:E]->(b) WITH r.w AS w, b WHERE w = 1 AND b.n > 5 RETURN count(*) AS c',
];

describe('a filtered non-aggregating WITH under count(*) (item 3209)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      const clauses = clausesOf(text);
      const oracle = oracleOf(text);

      const oracleClauses = clausesOf(oracle);

      expect(inlineWithFilterCount(clauses)).not.toBe(clauses);
      expect(inlineWithFilterCount(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }

  test('the rewrite: one MATCH whose WHERE carries both filters, then the RETURN', () => {
    const out = inlineWithFilterCount(clausesOf(SHAPES[1]));
    const [m] = out;

    expect(out.length).toBe(2);
    expect(m.kind === 'match' && m.where?.kind).toBe('and');
  });

  test('left alone: a raising item, DISTINCT, an aggregating WITH, a non-count RETURN, OPTIONAL, no WITH WHERE', () => {
    for (const text of [
      'MATCH (a:P) WITH a.k + 1 AS k WHERE k > 5 RETURN count(*) AS c',
      'MATCH (a:P) WITH DISTINCT a.k AS k WHERE k > 5 RETURN count(*) AS c',
      'MATCH (a:P) WITH a.k AS k, count(*) AS n WHERE n > 1 RETURN count(*) AS c',
      'MATCH (a:P) WITH a.k AS k WHERE k > 5 RETURN k, count(*) AS c',
      'OPTIONAL MATCH (a:P) WITH a.k AS k WHERE k > 5 RETURN count(*) AS c',
      'MATCH (a:P) WITH a.k AS k RETURN count(*) AS c',
      // An alias used INSIDE a subquery: `substituteVarsDeep` does not descend there, so `k` stays free and declines.
      'MATCH (a:P) WITH a.k AS k, a WHERE EXISTS { (a)-[:E]->(b) WHERE b.k = k } RETURN count(*) AS c',
    ]) {
      const clauses = clausesOf(text);

      expect(inlineWithFilterCount(clauses)).toBe(clauses);
    }
  });
});
