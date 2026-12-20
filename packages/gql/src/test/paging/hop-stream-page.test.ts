import { describe, expect, test } from 'bun:test';

/**
 * Item 3406: a one-hop page over a GATED start, any sort keys, as a streaming top-k (`detectHopStreamPage`). ORACLE:
 * the general path through a READ path variable (item 3398), which the rung declines. Sort keys are distinct per far
 * vertex except where a test says otherwise, so the page is fully determined; the fixture has nulls, missing keys, a
 * second edge type and self-loops.
 */
import { Graph } from '@lenke/core';

import { detectHopStreamPage } from '../../executor/paging/hop-stream-page.js';
import { compileClause, compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const clausesOf = (text: string) =>
  (parse(text) as never as { parts: readonly { clauses: readonly never[] }[] }).parts[0].clauses;
const detect = (text: string) => {
  const clauses = clausesOf(text);

  return detectHopStreamPage(clauses, clauses.map(compileClause));
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      // `k` distinct per vertex (a permutation), missing on every 7th; `s` a string on some.
      properties:
        i % 7 === 0 ? { n: i } : { n: i, k: (i * 17) % 41, s: i % 5 === 0 ? `s${i}` : null },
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
        labels: [e % 5 === 0 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string => {
  const [head, tail] = text.split(' RETURN ');
  const where = head.includes(') WHERE ') ? ' AND path_length(p) > 0' : ' WHERE path_length(p) > 0';

  return `${head.replace('MATCH ', 'MATCH p = ')}${where} RETURN ${tail}`;
};

const CASES = [
  'MATCH (a:Q WHERE a.k < 30)-[:E]->(b) RETURN b.n AS x ORDER BY b.k LIMIT 5',
  'MATCH (a:Q)-[:E]->(b) WHERE a.k < 30 RETURN b.n AS x ORDER BY b.k DESC LIMIT 4',
  // A start-only conjunct (per start) beside a row conjunct (per edge), two keys, a SKIP.
  'MATCH (a)-[:E]->(b) WHERE a.k > 5 AND b.n > 3 RETURN a.n AS y, b.n AS x ORDER BY b.k, a.n DESC SKIP 2 LIMIT 6',
  // The row conjunct removes the best keys, so the page depends on it.
  'MATCH (a:Q)-[:E]->(b) WHERE a.k < 30 AND b.k > 20 RETURN b.n AS x ORDER BY b.k LIMIT 5',
  // Inbound, a far label, a computed key.
  'MATCH (a:P WHERE a.n > 4)<-[:E]-(b:Q) RETURN b.n AS x ORDER BY b.n * 3 + 1 DESC LIMIT 5',
  // Null keys (missing `k`) placed by NULLS FIRST, and by the default.
  'MATCH (a WHERE a.n > 10)-[:E]->(b) RETURN b.n AS x ORDER BY b.k NULLS FIRST, b.n LIMIT 7',
  'MATCH (a WHERE a.n > 10)-[:E]->(b) RETURN b.n AS x ORDER BY b.k DESC, b.n LIMIT 7',
];

describe('a one-hop page over a gated start as a streaming top-k (item 3406)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(detect(text)).not.toBeNull();

      const slot = compileLinear(
        (parse(text) as never as { parts: readonly unknown[] }).parts[0] as never,
      ).chainStarCount;

      expect(slot?.(g, {})).toEqual(query(g, oracleOf(text)));
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    });
  }

  test('an indexed start seeks, and answers the same', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    const text = 'MATCH (a:Q WHERE a.k = 10)-[:E]->(b) RETURN b.n AS x ORDER BY b.k LIMIT 3';

    expect(query(indexed, text)).toEqual(query(indexed, oracleOf(text)));
    expect(query(indexed, text).length).toBeGreaterThan(0);
  });

  test('declines an ungated start, a relationship variable, a faultable filter, and an unwindowed sort', () => {
    for (const text of [
      'MATCH (a:Q)-[:E]->(b) RETURN b.n AS x ORDER BY b.k LIMIT 5',
      'MATCH (a:Q WHERE a.k < 30)-[r:E]->(b) RETURN b.n AS x ORDER BY b.k LIMIT 5',
      'MATCH (a:Q WHERE a.k < 30)-[:E]->(b) RETURN b.n AS x ORDER BY b.k',
      'MATCH (a:Q WHERE a.k < 30)-[:E]->(b) RETURN b.n AS x ORDER BY b.k LIMIT 0',
    ]) {
      expect(detect(text)).toBeNull();
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    }
  });

  test('a filter that can fault is declined, and raises as the general path does', () => {
    const text =
      'MATCH (a:Q)-[:E]->(b) WHERE CAST(a.s AS INTEGER) > 1 RETURN b.n AS x ORDER BY b.k LIMIT 5';

    expect(detect(text)).toBeNull();
    expect(() => query(g, oracleOf(text))).toThrow();
    expect(() => query(g, text)).toThrow();
  });

  test('a key that faults raises, as the general path does', () => {
    const text = 'MATCH (a:Q WHERE a.k < 30)-[:E]->(b) RETURN b.n AS x ORDER BY b.s + 1 LIMIT 3';

    expect(detect(text)).not.toBeNull();
    expect(() => query(g, oracleOf(text))).toThrow();
    expect(() => query(g, text)).toThrow();
  });

  test('not vacuous: the gate and the window change the page', () => {
    const gated = query(g, CASES[0]);

    expect(gated).toHaveLength(5);
    expect(gated).not.toEqual(
      query(g, 'MATCH (a:Q)-[:E]->(b) RETURN b.n AS x ORDER BY b.k LIMIT 5'),
    );
  });
});
