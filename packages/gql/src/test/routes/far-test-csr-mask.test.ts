import { describe, expect, test } from 'bun:test';

/**
 * Item 3424: a START-keyed grouped hop count behind a far-only WHERE counts through a lazily filled far-test MASK over
 * the CSR (built on the SECOND ask in a topology generation, item 3127's policy), with the test LIFTED when it cannot
 * raise. ORACLE: the general path through a READ path variable. Each case is asked TWICE, so both the memo (first ask)
 * and the mask (second ask) are compared. Groups are compared as multisets.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { n: i, k: i % 5, s: `${'abc'[i % 3]}x${i % 4}` },
    });
  }

  let e = 0;

  for (let i = 0; i < 40; i += 1) {
    for (const to of [(i * 3 + 1) % 40, (i * 7 + 2) % 40, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [e % 4 === 0 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

const sorted = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();
const oracleOf = (text: string): string =>
  text.replace('MATCH ', 'MATCH p = ').replace(' RETURN', ' AND path_length(p) > 0 RETURN');

const CASES = [
  'MATCH (a:Q)-[:E]->(b) WHERE b.k = 3 RETURN a.k AS k, count(*) AS c',
  "MATCH (a:Q)-[:E]->(b) WHERE b.s CONTAINS 'x1' RETURN a.k AS k, count(*) AS c",
  "MATCH (a:P)-[:E]->(b) WHERE b.s STARTS WITH 'a' RETURN a.n AS k, count(*) AS c",
  'MATCH (a:Q)<-[:E]-(b:Q) WHERE b.k IS NULL RETURN a.k AS k, count(*) AS c',
  'MATCH (a:P)-[:F]->(b) WHERE b.k > 1 AND b.n < 30 RETURN a.k AS k, count(*) AS c',
];

describe('the start-keyed grouped count behind a far-only WHERE (item 3424)', () => {
  for (const text of CASES) {
    test(text, () => {
      const g = build();
      const want = sorted(query(g, oracleOf(text)));

      expect(sorted(query(g, text))).toEqual(want);
      // The second ask takes the CSR mask.
      expect(sorted(query(g, text))).toEqual(want);
    });
  }

  test('a far test that CAN raise keeps the compiled test, on both asks', () => {
    const g = build();
    const text =
      // The equality is written SECOND: a lifted test would check it first and skip the CAST that raises.
      'MATCH (a:Q)-[:E]->(b) WHERE CAST(b.s AS INTEGER) > 0 AND b.k = 99 RETURN a.k AS k, count(*) AS c';
    const run = (): string => {
      try {
        return JSON.stringify(sorted(query(g, text)));
      } catch (error) {
        return `raised: ${String(error)}`;
      }
    };

    expect(run()).toStartWith('raised:');
    expect(run()).toStartWith('raised:');
  });

  test('not vacuous: the far filter changes the groups', () => {
    const g = build();

    expect(sorted(query(g, CASES[0]))).not.toEqual(
      sorted(query(g, 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, count(*) AS c')),
    );
  });
});
