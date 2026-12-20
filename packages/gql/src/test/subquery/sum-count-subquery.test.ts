import { describe, expect, test } from 'bun:test';

/**
 * Item 3425: `MATCH (a…) RETURN sum(COUNT { (a)-… })` is rewritten to the hop's `count(*)` (`sumCountSubqueryAsHop`).
 * ORACLE: `sum(COUNT { … }) + 0`, which the pass declines (the item is no longer a bare `sum`), so the general path
 * answers it.
 */
import { Graph } from '@lenke/core';

import { sumCountSubqueryAsHop } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { n: i, k: i % 5 },
    });
  }

  let e = 0;

  for (let i = 0; i < 30; i += 1) {
    for (const to of [(i * 3 + 1) % 30, (i * 7 + 2) % 30, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [e % 4 === 0 ? 'F' : 'E'],
        properties: { w: e % 3 },
      });
    }
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string => text.replace(' AS s', ' + 0 AS s');
const rewrites = (text: string): boolean => {
  const [{ clauses }] = (
    parse(text) as never as { parts: readonly { clauses: readonly never[] }[] }
  ).parts;

  return sumCountSubqueryAsHop(clauses) !== clauses;
};

const CASES = [
  'MATCH (a:Q) RETURN sum(COUNT { (a)-[:E]->(b) WHERE b.k > 2 }) AS s',
  // The subquery WHERE reads the OUTER variable too.
  'MATCH (a:P) RETURN sum(COUNT { (a)-[:E]->(b) WHERE b.k > a.k }) AS s',
  'MATCH (a:Q) WHERE a.k < 3 RETURN sum(COUNT { (a)-[:E]->(b)-[:F]->(c) }) AS s',
  'MATCH (a:P {k: 1}) RETURN sum(COUNT { (a)<-[r:E]-(b) WHERE r.w = 1 }) AS s',
  // An empty outer label: the empty `sum` and the empty `count(*)` agree.
  'MATCH (a:NONE) RETURN sum(COUNT { (a)-[:E]->(b) }) AS s',
];

describe('sum(COUNT { … }) over a single-node match as the hop count (item 3425)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(rewrites(text)).toBe(true);
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    });
  }

  test('declines DISTINCT, a labelled subquery start, a second outer pattern, a grouping key and a window', () => {
    for (const text of [
      'MATCH (a:Q) RETURN sum(DISTINCT COUNT { (a)-[:E]->(b) }) AS s',
      'MATCH (a:Q) RETURN sum(COUNT { (a:P)-[:E]->(b) }) AS s',
      'MATCH (a:Q), (z:P) RETURN sum(COUNT { (a)-[:E]->(b) }) AS s',
      'MATCH (a:Q) RETURN a.k AS k, sum(COUNT { (a)-[:E]->(b) }) AS s',
      'MATCH (a:Q)-[:E]->(m) RETURN sum(COUNT { (a)-[:E]->(b) }) AS s',
      'MATCH (a:Q) RETURN sum(COUNT { (x)-[:E]->(b) }) AS s',
    ]) {
      expect(rewrites(text)).toBe(false);
    }
  });

  test('not vacuous: the subquery WHERE changes the count', () => {
    expect(query(g, CASES[0])).not.toEqual(
      query(g, 'MATCH (a:Q) RETURN sum(COUNT { (a)-[:E]->(b) }) AS s'),
    );
  });
});
