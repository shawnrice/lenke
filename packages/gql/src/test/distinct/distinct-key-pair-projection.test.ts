import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

/*
 * Item 3049: `MATCH (a)-[]->(b)-[]->(z) RETURN DISTINCT <expr on a>, <expr on z>` emits item 3025's non-zero
 * (start key, far key) cells as rows, ahead of `hop2Projection`'s per-walk enumeration (3.8 s -> 134 ms at 200,000
 * nodes). The ORACLE is the same query with an always-true conjunct over both ends, which this rung declines.
 *
 * The keys split every DISTINCT equivalence (`1` / `'1'`, `0` / `-0`, `NaN`, equal lists), some vertices have NO key
 * (a null pair is a DISTINCT row like any other), and the projection's item order is kept (rows are compared as JSON,
 * so a swapped column fails).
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
  ];

  ks.forEach((k, i) => {
    g.addVertex({
      id: `v${String(i)}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: k === undefined ? { n: i } : { k, n: i },
    });
  });

  const n = ks.length;

  for (let i = 0; i < n; i += 1) {
    for (const j of [(i * 5 + 1) % n, (i * 3 + 2) % n, (i * 7 + 4) % n]) {
      g.addEdge({
        id: `e${String(i)}-${String(j)}`,
        from: g.getVertexById(`v${String(i)}`)!,
        to: g.getVertexById(`v${String(j)}`)!,
        labels: [j % 2 === 0 ? 'E' : 'F'],
        properties: {},
      });
    }
  }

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

const ALWAYS = '(a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)';

describe('two-hop RETURN DISTINCT <start key>, <far key> from the per-middle pairs (item 3049)', () => {
  const g = fixture();

  for (const [head, ret] of [
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z:P)', 'RETURN DISTINCT a.k AS j, z.k AS k'],
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z:P)', 'RETURN DISTINCT z.k AS k, a.k AS j'],
    ['MATCH (a:Q)-[:E]->(b:P)-[:F]->(z)', 'RETURN DISTINCT a.k AS j, z.n % 3 AS m'],
    ['MATCH (a)<-[:E]-(b)-[:F]->(z:Q)', 'RETURN DISTINCT a.k AS j, z.k AS k'],
    // Item 3056: ONE hop, the pairs straight off the edges (both column orders, labels, a reversed arrow, a self-loop
    // in the fixture's edges).
    ['MATCH (a:P)-[:E]->(z:P)', 'RETURN DISTINCT a.k AS j, z.k AS k'],
    ['MATCH (a:Q)-[:F]->(z)', 'RETURN DISTINCT z.k AS k, a.n % 4 AS j'],
    ['MATCH (a)<-[:E]-(z:Q)', 'RETURN DISTINCT a.k AS j, z.k AS k'],
  ] as const) {
    const text = `${head} ${ret}`;

    test(text, () => {
      expect(routes(text)).toContain('chainStartGroupedFold');
      expect(routes(text)).not.toContain('hop2Projection');
      expect(routes(text)).not.toContain('hopDistinctProjection');
      expect(bag(query(g, text))).toStrictEqual(bag(query(g, `${head} WHERE ${ALWAYS} ${ret}`)));
    });
  }

  test('declines: a WHERE, an ORDER BY, one end only, a non-DISTINCT RETURN, three hops, an untyped hop', () => {
    for (const text of [
      `MATCH (a:P)-[:E]->(b)-[:E]->(z:P) WHERE ${ALWAYS} RETURN DISTINCT a.k AS j, z.k AS k`,
      'MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN DISTINCT a.k AS j, z.k AS k ORDER BY j',
      'MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN DISTINCT a.k AS j, a.n AS k',
      'MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN a.k AS j, z.k AS k',
      'MATCH (a:P)-[:E]->(b)-[:E]->(c)-[:E]->(z:P) RETURN DISTINCT a.k AS j, z.k AS k',
      // An UNTYPED hop has no level for the chain shape (`chainShapeOf` needs one type per hop).
      'MATCH (a)-[]->(b)-[]->(z) RETURN DISTINCT a.k AS j, z.k AS k',
    ]) {
      expect(routes(text)).not.toContain('chainStartGroupedFold');
    }
  });
});
