/**
 * Item 3273: `(a)-…->(c), (a)-[:F]->(c)` is spliced into ONE closed path `(a)-…->(c)<-[:F]-(a)`. ORACLE: the same
 * query with the closing hop's far node written `(c:P)` (every vertex carries `P`, so the answer is unchanged, but the
 * node is no longer a bare reference, so the splice declines and the general join runs). Compared as MULTISETS of rows,
 * counts and projections both. The fixture is dense enough for many triangles and has self-loops, parallel edges and an
 * edge carrying BOTH `E` and `F` (one edge matching both patterns).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { spliceChainedPatterns } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const build = (): Graph => {
  const g = new Graph();
  const N = 24;

  for (let i = 0; i < N; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 4 },
    });
  }

  let e = 0;
  let s = 7;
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

  for (let k = 0; k < N * 5; k += 1) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const a = s % N;

    s = (s * 1103515245 + 12345) % 2147483648;
    edge(a, s % N, [k % 3 === 0 ? 'F' : 'E']);
  }

  edge(2, 2, ['E']);
  edge(3, 3, ['F']);
  edge(4, 5, ['E']);
  edge(4, 5, ['E']);
  edge(6, 6, ['E', 'F']);
  edge(7, 8, ['E', 'F']);

  return g;
};

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();

const CASES: [string, string, string][] = [
  ['count, outward close', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c)', 'count(*) AS n'],
  ['count, inward close', 'MATCH (a)-[:E]->(b)-[:E]->(c), (a)<-[:F]-(c)', 'count(*) AS n'],
  [
    'rows a.k, b.k, c.k',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c)',
    'a.k AS x, b.k AS y, c.k AS z',
  ],
  ['one hop then close (a 2-cycle)', 'MATCH (a)-[:E]->(c), (a)-[:F]->(c)', 'count(*) AS n'],
];

describe('the closing-hop splice (item 3273)', () => {
  const g = build();

  for (const [name, match, ret] of CASES) {
    test(name, () => {
      const oracle = `${match.replace(/->\(c\)$|-\(c\)$/, (m) => m.replace('(c)', '(c:P)'))} RETURN ${ret}`;

      expect(oracle).toContain('(c:P)');

      const want = canon(query(g, oracle));

      expect(want.length).toBeGreaterThan(0);
      expect(canon(query(g, `${match} RETURN ${ret}`))).toEqual(want);
    });
  }

  test('not vacuous: there are triangles, and the E+F edge contributes through both patterns', () => {
    const [{ n }] = query(g, 'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c) RETURN count(*) AS n');

    expect(n as number).toBeGreaterThan(0);
    expect(
      query(g, 'MATCH (a)-[:E]->(c), (a)-[:F]->(c) WHERE a.k = 2 AND c.k = 2 RETURN count(*) AS n'),
    ).toEqual(
      query(
        g,
        'MATCH (a)-[:E]->(c), (a)-[:F]->(c:P) WHERE a.k = 2 AND c.k = 2 RETURN count(*) AS n',
      ),
    );
  });

  test('the rewrite: one closed pattern when it applies, untouched when it does not', () => {
    const patterns = (src: string): number => {
      const q = parse(src) as never as { parts: readonly { clauses: readonly never[] }[] };
      const [m] = spliceChainedPatterns(q.parts[0].clauses) as unknown as { patterns: unknown[] }[];

      return m.patterns.length;
    };

    expect(patterns('MATCH (a)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c) RETURN count(*) AS n')).toBe(1);

    for (const src of [
      'MATCH (a)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c:P) RETURN count(*) AS n',
      'MATCH (a)-[:E]->(b)-[:E]->(c), (a)-[:F]->(d) RETURN count(*) AS n',
      'MATCH (a)-[:E]->(b)-[:E]->(c), (a)-[:F]->()-[:F]->(c) RETURN count(*) AS n',
      // Its FIRST segment closes onto `c`; admitting it would drop the second segment, a wrong answer.
      'MATCH (a)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c)-[:E]->(d) RETURN count(*) AS n',
    ]) {
      expect(`${src} ${patterns(src)}`).toBe(`${src} 2`);
    }
  });
});
