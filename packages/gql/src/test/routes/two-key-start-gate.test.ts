import { describe, expect, test } from 'bun:test';

/**
 * Item 3427: item 3304's two-key grouped hop (`detectTwoKeyGroupedHop`) takes a WHERE reading only the START that
 * cannot raise, LIFTED and tested once per start, and declines at run time when an index can seek it. ORACLE: the
 * general path through a READ path variable. Groups are compared as multisets.
 */
import { Graph } from '@lenke/core';

import { detectTwoKeyGroupedHop } from '../../executor/aggregate/two-key-grouped-hop.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const detect = (text: string) => {
  const [{ clauses }] = (
    parse(text) as never as { parts: readonly { clauses: readonly never[] }[] }
  ).parts;

  return detectTwoKeyGroupedHop(clauses, clauses.map(compileClause));
};

const build = (indexed = false): Graph => {
  const g = new Graph();

  for (let i = 0; i < 36; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i, s: 'x' } : { n: i, k: i % 4, s: `${i}` },
    });
  }

  let e = 0;

  for (let i = 0; i < 36; i += 1) {
    for (const to of [(i * 5 + 1) % 36, (i * 11 + 4) % 36, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  if (indexed) {
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['n'] });
  }

  return g;
};

const g = build();
const sorted = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();
const oracleOf = (text: string): string =>
  text.replace('MATCH ', 'MATCH p = ').replace(' RETURN', ' AND path_length(p) > 0 RETURN');

const CASES = [
  'MATCH (a:Q)-[:E]->(b) WHERE a.k < 2 RETURN a.k AS x, b.k AS y, count(*) AS c',
  'MATCH (a)-[:E]->(b:Q) WHERE a.k IS NULL RETURN a.n AS x, b.k AS y, count(*) AS c',
  'MATCH (a:P)<-[:E]-(b) WHERE a.n > 10 AND a.k <> 1 RETURN a.k AS x, b.k AS y, max(b.n) AS m',
];

describe('the two-key grouped hop takes a start-only WHERE (item 3427)', () => {
  for (const text of CASES) {
    test(text, () => {
      const fn = detect(text);

      expect(fn).not.toBeNull();
      expect(sorted(fn!(g, {})!)).toEqual(sorted(query(g, oracleOf(text))));
      expect(sorted(query(g, text))).toEqual(sorted(query(g, oracleOf(text))));
    });
  }

  test('declines at run time when an INDEX can seek the start gate, and the query still answers', () => {
    const indexed = build(true);
    const text = 'MATCH (a:Q)-[:E]->(b) WHERE a.n = 12 RETURN a.k AS x, b.k AS y, count(*) AS c';

    expect(detect(text)!(indexed, {})).toBeUndefined();
    expect(detect(text)!(g, {})).toBeArray();
    expect(sorted(query(indexed, text))).toEqual(sorted(query(g, text)));
  });

  test('declines a WHERE reading the far node, or one that can raise', () => {
    expect(
      detect('MATCH (a:Q)-[:E]->(b) WHERE b.k < 2 RETURN a.k AS x, b.k AS y, count(*) AS c'),
    ).toBeNull();
    expect(
      detect(
        'MATCH (a:Q)-[:E]->(b) WHERE CAST(a.s AS INTEGER) > 3 RETURN a.k AS x, b.k AS y, count(*) AS c',
      ),
    ).toBeNull();
  });

  test('not vacuous: the gate changes the groups', () => {
    expect(sorted(query(g, CASES[0]))).not.toEqual(
      sorted(query(g, 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS x, b.k AS y, count(*) AS c')),
    );
  });
});
