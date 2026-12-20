import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

/*
 * Item 3050: a two-hop `RETURN DISTINCT <expr on the middle>` from two degree tests per middle vertex (2.6 s -> see
 * CLOSED.md at 200,000 nodes). The ORACLE adds an always-true conjunct over all three nodes, which the rung declines.
 *
 * The fixture has SELF-LOOPS and PARALLEL edges (a middle whose only in- and out-edge is one loop, a walk that reuses
 * an edge), two edge types, labels on a subset, and middle values that split every DISTINCT equivalence (`1` / `'1'`,
 * `0` / `-0`, `NaN`, equal lists) plus vertices with no key.
 */
const fixture = (): Graph => {
  const g = new Graph();
  const ks: unknown[] = [
    1,
    '1',
    1,
    0,
    -0,
    Number.NaN,
    Number.NaN,
    true,
    [1, 2],
    [1, 2],
    undefined,
    2,
    'x',
    3,
  ];
  const n = ks.length;

  ks.forEach((k, i) => {
    g.addVertex({
      id: `v${String(i)}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: k === undefined ? { n: i } : { k, n: i },
    });
  });

  let e = 0;
  const edge = (from: number, to: number, type: string): void => {
    g.addEdge({
      id: `e${String(e)}`,
      from: g.getVertexById(`v${String(from)}`)!,
      to: g.getVertexById(`v${String(to)}`)!,
      labels: [type],
      properties: {},
    });
    e += 1;
  };

  for (let i = 0; i < n - 2; i += 1) {
    edge(i, (i * 5 + 1) % (n - 2), 'E');
    edge(i, (i * 3 + 2) % (n - 2), i % 2 === 0 ? 'E' : 'F');
  }

  edge(4, 4, 'E'); // a self-loop
  edge(n - 2, n - 2, 'E'); // a vertex whose ONLY edges are one self-loop
  edge(1, 2, 'E'); // a parallel edge
  edge(1, 2, 'E');

  return g;
};

const routes = (text: string): string[] => {
  const q = parse(text) as never as { parts: readonly never[] };

  return Object.entries(compileLinear(q.parts[0]) as unknown as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k);
};

const bag = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r, (_k, v: unknown) => (Number.isNaN(v) ? 'NaN' : v))).sort();

const ALWAYS = '(a.n IS NULL OR a.n IS NOT NULL OR b.n IS NULL OR z.n IS NULL)';

describe('two-hop RETURN DISTINCT over the MIDDLE node (item 3050)', () => {
  const g = fixture();

  for (const [head, ret] of [
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'RETURN DISTINCT b.k AS k'],
    ['MATCH (a:Q)-[:E]->(b)-[:F]->(z)', 'RETURN DISTINCT b.k AS k'],
    // `b.n` is unique per vertex, so a middle the label should drop changes the rows.
    ['MATCH (a)-[:E]->(b:Q)<-[:E]-(z:P)', 'RETURN DISTINCT b.n AS m'],
    ['MATCH (a)<-[:E]-(b)-[:E]->(z:Q)', 'RETURN DISTINCT b.k AS k'],
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z)', 'RETURN DISTINCT b AS v'],
  ] as const) {
    const text = `${head} ${ret}`;

    test(text, () => {
      expect(routes(text)).toContain('chainStartGroupedFold');
      expect(routes(text)).not.toContain('hop2Projection');
      expect(bag(query(g, text))).toStrictEqual(bag(query(g, `${head} WHERE ${ALWAYS} ${ret}`)));
    });
  }

  test('declines: a WHERE, an ORDER BY, two items, an item on an end, three hops', () => {
    for (const text of [
      `MATCH (a:P)-[:E]->(b)-[:E]->(z:P) WHERE ${ALWAYS} RETURN DISTINCT b.k AS k`,
      'MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN DISTINCT b.k AS k ORDER BY k',
      'MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN DISTINCT b.k AS k, b.n AS n',
      'MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN DISTINCT b.k + z.n AS k',
      'MATCH (a:P)-[:E]->(b)-[:E]->(c)-[:E]->(z:P) RETURN DISTINCT b.k AS k',
    ]) {
      expect(routes(text)).not.toContain('chainStartGroupedFold');
    }
  });
});
