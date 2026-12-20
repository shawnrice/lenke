/**
 * Item 3274: two adjacent bare non-optional `MATCH` clauses become one comma `MATCH`. ORACLE: the same query with the
 * second clause written `MATCH … WHERE true` (the pass declines a WHERE; the general clause sequence answers). Compared
 * as MULTISETS, counts and row projections. The fixture has triangles, self-loops, a parallel pair and an `E`+`F` edge,
 * so an edge matching in BOTH clauses is exercised (this engine has no cross-pattern uniqueness, either spelling).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { mergeAdjacentMatches } from '../../executor/rewrite/merge-adjacent-matches.ts';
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
  let s = 11;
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
  edge(4, 5, ['E']);
  edge(4, 5, ['E']);
  edge(7, 8, ['E', 'F']);

  return g;
};

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();

const CASES: [string, string, string, string][] = [
  ['closing hop', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c)', 'MATCH (a)-[:F]->(c)', 'count(*) AS n'],
  ['chain', 'MATCH (a:Q)-[:E]->(b)', 'MATCH (b)-[:E]->(c)', 'a.k AS x, c.k AS z'],
  [
    'shared edge type (an E+F edge may serve both)',
    'MATCH (a)-[:E]->(b)',
    'MATCH (a)-[:F]->(b)',
    'count(*) AS n',
  ],
  ['disconnected (a product)', 'MATCH (a:Q)', 'MATCH (b:Q)-[:F]->()', 'count(*) AS n'],
];

describe('adjacent bare MATCH clauses merge (item 3274)', () => {
  const g = build();

  for (const [name, first, second, ret] of CASES) {
    test(name, () => {
      const want = canon(query(g, `${first} ${second} WHERE true RETURN ${ret}`));

      expect(want.length).toBeGreaterThan(0);
      expect(canon(query(g, `${first} ${second} RETURN ${ret}`))).toEqual(want);
    });
  }

  test('the rewrite: merged when bare, untouched with a WHERE or an OPTIONAL', () => {
    const kinds = (src: string): string => {
      const q = parse(src) as never as { parts: readonly { clauses: readonly never[] }[] };

      return mergeAdjacentMatches(q.parts[0].clauses)
        .map((c) => (c.kind === 'match' ? `match/${c.patterns.length}` : c.kind))
        .join(' ');
    };

    expect(
      kinds('MATCH (a)-[:E]->(b) MATCH (b)-[:E]->(c) MATCH (c)-[:E]->(d) RETURN count(*) AS n'),
    ).toBe('match/3 return');

    for (const [src, want] of [
      [
        'MATCH (a)-[:E]->(b) WHERE a.k = 1 MATCH (b)-[:E]->(c) RETURN count(*) AS n',
        'match/1 match/1 return',
      ],
      [
        'MATCH (a)-[:E]->(b) MATCH (b)-[:E]->(c) WHERE c.k = 1 RETURN count(*) AS n',
        'match/1 match/1 return',
      ],
      [
        'MATCH (a)-[:E]->(b) OPTIONAL MATCH (b)-[:E]->(c) RETURN count(*) AS n',
        'match/1 match/1 return',
      ],
    ] as const) {
      expect(`${src} => ${kinds(src)}`).toBe(`${src} => ${want}`);
    }
  });
});
