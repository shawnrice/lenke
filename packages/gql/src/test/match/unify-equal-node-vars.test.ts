/**
 * Item 3276: `WHERE x = y` over two node variables first bound in one non-optional MATCH becomes a shared variable.
 * ORACLE: the equality written `NOT (x <> y)` (the same truth for two bound nodes; the pass does not read it), so the
 * general path evaluates it over the cross product. Compared as MULTISETS, counts and row projections. The fixture has
 * self-loops, a parallel pair, an `E`+`F` edge and repeated keys.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { unifyEqualNodeVars } from '../../executor/match/unify-equal-node-vars.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const build = (): Graph => {
  const g = new Graph();
  const N = 20;

  for (let i = 0; i < N; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 4 },
    });
  }

  let e = 0;
  let s = 3;
  const edge = (a: number, b: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties: {},
    });
  };

  for (let k = 0; k < N * 4; k += 1) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const a = s % N;

    s = (s * 1103515245 + 12345) % 2147483648;
    edge(a, s % N, [k % 3 === 0 ? 'F' : 'E']);
  }

  edge(2, 2, ['E']);
  edge(4, 5, ['E']);
  edge(4, 5, ['E']);
  edge(7, 8, ['E', 'F']);

  return g;
};

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();

const oracleOf = (src: string): string =>
  src.replace(
    /WHERE (.*) RETURN/,
    (_, w: string) => `WHERE ${w.replace(/(\w+) = (\w+)/g, 'NOT ($1 <> $2)')} RETURN`,
  );

const CASES: [string, string][] = [
  // `c` is labelled and `b` bare: the pass drops `b`, and `c:Q` keeps its label through the second pattern.
  [
    'the labelled side is kept',
    'MATCH (a)-[:E]->(b), (c:Q)-[:E]->(d) WHERE b = c RETURN count(*) AS n',
  ],
  // `c` is read, so the pass keeps `c` and drops `b`.
  [
    'the read side is kept',
    'MATCH (a:Q)-[:E]->(b), (c)-[:E]->(d) WHERE b = c RETURN c.k AS z, d.k AS w',
  ],
  ['a chain join', 'MATCH (a:Q)-[:E]->(b), (c)-[:E]->(d) WHERE b = c RETURN count(*) AS n'],
  [
    'reversed equality, rows',
    'MATCH (a:Q)-[:E]->(b), (c)-[:F]->(d) WHERE c = b RETURN a.k AS x, d.k AS y',
  ],
  [
    'with another conjunct',
    'MATCH (a)-[:E]->(b), (c)-[:E]->(d) WHERE b = c AND d.k > 1 RETURN count(*) AS n',
  ],
  [
    'a triangle from three equalities',
    'MATCH (a:Q)-[:E]->(b), (c)-[:E]->(d), (e)-[:F]->(f) WHERE b = c AND d = f AND a = e RETURN count(*) AS n',
  ],
  [
    'the dropped variable occurs twice',
    'MATCH (a)-[:E]->(b), (c)-[:E]->(d)-[:E]->(c) WHERE b = c RETURN count(*) AS n',
  ],
];

describe('equal node variables become one (item 3276)', () => {
  const g = build();

  for (const [name, src] of CASES) {
    test(name, () => {
      const oracle = oracleOf(src);

      expect(oracle).toContain('NOT (');
      expect(oracle).not.toBe(src);

      const want = canon(query(g, oracle));

      expect(want.length).toBeGreaterThan(0);
      expect(canon(query(g, src))).toEqual(want);
    });
  }

  test('not vacuous: the joined counts are non-zero and differ from the unjoined product', () => {
    const [{ n }] = query(
      g,
      'MATCH (a:Q)-[:E]->(b), (c)-[:E]->(d) WHERE b = c RETURN count(*) AS n',
    );
    const [{ n: all }] = query(g, 'MATCH (a:Q)-[:E]->(b), (c)-[:E]->(d) RETURN count(*) AS n');

    expect(n as number).toBeGreaterThan(0);
    expect(n).not.toBe(all);
  });

  test('the rewrite: unified when safe, untouched otherwise', () => {
    // `kept` while ANY clause still carries an `=` comparison; the first clause is not necessarily the joined one.
    const where = (src: string): string => {
      const q = parse(src) as never as { parts: readonly { clauses: readonly never[] }[] };

      return JSON.stringify(unifyEqualNodeVars(q.parts[0].clauses)).includes('"op":"="')
        ? 'kept'
        : 'unified';
    };

    expect(where('MATCH (a)-[:E]->(b), (c)-[:E]->(d) WHERE b = c RETURN count(*) AS n')).toBe(
      'unified',
    );

    for (const src of [
      // BOTH are read by the projection (with only one read, the other side is dropped instead).
      'MATCH (a)-[:E]->(b), (c)-[:E]->(d) WHERE b = c RETURN b.k AS y, c.k AS z',
      // `b` carries a label AND `c` is labelled: neither side is bare.
      'MATCH (a)-[:E]->(b:Q), (c:P)-[:E]->(d) WHERE b = c RETURN count(*) AS n',
      // Edge variables.
      'MATCH (a)-[r:E]->(b), (c)-[s:E]->(d) WHERE r = s RETURN count(*) AS n',
      // `c` is bound by an EARLIER clause.
      'MATCH (c:Q) MATCH (a)-[:E]->(b), (c)-[:E]->(d) WHERE b = c RETURN count(*) AS n',
      // OPTIONAL.
      'MATCH (a)-[:E]->(b) OPTIONAL MATCH (c)-[:E]->(d) WHERE b = c RETURN count(*) AS n',
    ]) {
      expect(`${src} => ${where(src.includes('OPTIONAL') ? src : src)}`).not.toContain(
        '=> unified',
      );
    }
  });
});
