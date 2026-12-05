/**
 * Item 3275: `(a)-…->(b), (c)<-[:E]-(b)` (a right hop ENDING at the join from a fresh start) is spliced into the chain
 * `(a)-…->(b)-[:E]->(c)`. ORACLE: the same query with the right pattern's start written `(c:P)` (every vertex is `P`,
 * so the answer is unchanged, but the splice gate declines a non-bare start and the general join runs). Compared as
 * MULTISETS, counts and row projections. The fixture has self-loops, a parallel pair and an `E`+`F` edge.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { spliceChainedPatterns } from './executor/rewrites.ts';
import { query } from './index.ts';
import { parse } from './parser.ts';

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
  let s = 5;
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

const CASES: [string, string, string, string][] = [
  ['count, inward right hop', 'MATCH (a:Q)-[:E]->(b), ', '(c)<-[:E]-(b)', 'count(*) AS n'],
  ['count, outward right hop', 'MATCH (a:Q)-[:E]->(b), ', '(c)-[:F]->(b)', 'count(*) AS n'],
  ['rows', 'MATCH (a:Q)-[:E]->(b)-[:E]->(d), ', '(c)<-[:F]-(d)', 'a.k AS x, d.k AS y, c.k AS z'],
];

describe('the reversed-tail splice (item 3275)', () => {
  const g = build();

  for (const [name, left, right, ret] of CASES) {
    test(name, () => {
      const want = canon(query(g, `${left}${right.replace('(c)', '(c:P)')} RETURN ${ret}`));

      expect(want.length).toBeGreaterThan(0);
      expect(canon(query(g, `${left}${right} RETURN ${ret}`))).toEqual(want);
    });
  }

  test('the rewrite: one chain when it applies, two patterns when it must not', () => {
    const patterns = (src: string): number => {
      const q = parse(src) as never as { parts: readonly { clauses: readonly never[] }[] };
      const [m] = spliceChainedPatterns(q.parts[0].clauses) as unknown as { patterns: unknown[] }[];

      return m.patterns.length;
    };

    expect(patterns('MATCH (a)-[:E]->(b), (c)<-[:E]-(b) RETURN count(*) AS n')).toBe(1);

    for (const src of [
      // The start is BOUND in the left pattern (its middle node): that would close the path, and is declined.
      'MATCH (a)-[:E]->(b)-[:E]->(c), (b)<-[:F]-(c) RETURN count(*) AS n',
      // The right hop ends on ANOTHER node: splicing it onto `b` would be a wrong answer.
      'MATCH (a)-[:E]->(b), (c)<-[:E]-(d) RETURN count(*) AS n',
      // Its FIRST hop ends on `b`; admitting two hops would drop the second, a wrong answer.
      'MATCH (a)-[:E]->(b), (c)<-[:E]-(b)<-[:E]-(d) RETURN count(*) AS n',
      // Two hops on the right.
      'MATCH (a)-[:E]->(b), (c)<-[:E]-()<-[:E]-(b) RETURN count(*) AS n',
      // The right hop ends on a labelled reference.
      'MATCH (a)-[:E]->(b), (c)<-[:E]-(b:P) RETURN count(*) AS n',
    ]) {
      expect(`${src} ${patterns(src)}`).toBe(`${src} 2`);
    }
  });
});
