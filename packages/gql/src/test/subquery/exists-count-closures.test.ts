import { describe, expect, test } from 'bun:test';

/**
 * Item 3547: the per-row `EXISTS { (a)-[:T…]->() }` probe (`oneHopExists`) and the degree `COUNT { … }`
 * (`compileCountSubquery`) loop over their type list and inner variables instead of `.some(arrow)`, whose arrows
 * captured a per-row value and allocated a function and a scope per OUTER ROW. These pin the MULTI-TYPE probe, which no
 * test reached before: a start whose only matching edge is of the SECOND listed type must still pass. ORACLE: the
 * same predicate spelled as a pattern with a `count(*)` per start (the general path's own matcher).
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 12; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i } });
  }

  // v0..v3 have only E out-edges, v4..v7 only F, v8..v11 none.
  for (let i = 0; i < 8; i += 1) {
    g.addEdge({
      id: `e${i}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i + 5) % 12}`)!,
      labels: [i < 4 ? 'E' : 'F'],
      properties: {},
    });
  }

  return g;
};

const g = build();
const ns = (text: string): number[] =>
  [...query(g, text)].map((r) => (r as { n: number }).n).sort((a, b) => a - b);

describe('EXISTS / COUNT probes without per-row closures (item 3547)', () => {
  test('EXISTS over a type alternation passes a start whose edge is of the SECOND type', () => {
    const got = ns('MATCH (a:P) WHERE EXISTS { (a)-[:E|F]->() } RETURN a.n AS n');

    expect(got).toStrictEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(got).toStrictEqual(ns('MATCH (a:P)-[:E|F]->() RETURN DISTINCT a.n AS n'));
    expect(ns('MATCH (a:P) WHERE EXISTS { (a)-[:F|E]->() } RETURN a.n AS n')).toStrictEqual(got);
  });

  test('NOT EXISTS over a type alternation keeps only the starts with neither type', () => {
    expect(ns('MATCH (a:P) WHERE NOT EXISTS { (a)-[:E|F]->() } RETURN a.n AS n')).toStrictEqual([
      8, 9, 10, 11,
    ]);
  });

  test('a degree COUNT answers per start, and a bound inner variable still correlates', () => {
    expect([
      ...query(g, 'MATCH (a:P) RETURN a.n AS n, COUNT { (a)-[:E|F]->() } AS c ORDER BY n'),
    ]).toStrictEqual(Array.from({ length: 12 }, (_, n) => ({ n, c: n < 8 ? 1 : 0 })));
  });
});
