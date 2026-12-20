import { describe, expect, test } from 'bun:test';

/**
 * Item 3091: a chain that REPEATS a node variable — `(a)-->(b)-->(a)` — constrains the walk to close, and the chain
 * rungs' shared admission (`chainShapeOf`) carries no variable-distinctness check of its own. The protection is
 * UPSTREAM and whole-query: `rewrites.ts` hands the rungs NO clauses when `repeatsNodeVariable` (core.ts, the item
 * that found eight of ten such shapes diverging) holds, so the general matcher answers. Called DIRECTLY, a rung
 * without its own check answers wrong (item 3090's set rung, check removed: 30 against the true 4). These rows pin
 * the gate: removing it fails two of them.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i, k: i % 4 },
    });
  }

  let e = 0;
  const edge = (from: number, to: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: ['E'],
      properties: {},
    });
  };

  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 30);
    edge(i, (i * 11 + 1) % 30);
  }

  // Closed 2-cycles and a self-loop, so the closing constraint has rows to keep and rows to drop.
  edge(3, 24);
  edge(24, 3);
  edge(5, 5);
  edge(8, 9);
  edge(9, 8);

  return g;
};

const sorted = (g: Graph, text: string): string =>
  JSON.stringify(
    [...query(g, text)].map((r) => JSON.stringify(r)).sort((x, y) => x.localeCompare(y)),
  );

const VB = '(b.n IS NULL OR b.n IS NOT NULL)';
const VA = '(a.n IS NULL OR a.n IS NOT NULL)';

describe('a chain that repeats a node variable answers as the general path does (item 3091)', () => {
  const g = build();
  const rows: [string, string][] = [
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(a:P)', 'RETURN count(*) AS c'],
    ['MATCH (a)-[:E]->(b)-[:E]->(a)', 'RETURN count(DISTINCT a) AS c'],
    ['MATCH (a)-[:E]->(b)-[:E]->(a)', 'RETURN sum(a.n) AS s'],
    ['MATCH (a)-[:E]->(b)-[:E]->(a)', 'RETURN a.k AS k, count(*) AS c'],
    ['MATCH (a)-[:E]->(b)-[:E]->(c)-[:E]->(a)', 'RETURN count(*) AS c'],
    ['MATCH (a)-[:E]->(b)-[:E]->(a)', 'RETURN DISTINCT a.k AS k'],
    // Item 3090's undirected set rung checks distinct variables EXPLICITLY; these rows are its teeth. The TWO-hop one
    // cannot show a dropped check (with edge reuse every vertex with an edge closes `a-b-a`, so the closed set IS the
    // reached set); a THREE-hop closed walk needs a self-loop or an odd cycle nearby, and does.
    ['MATCH (a)-[:E]-(b)-[:E]-(a)', 'RETURN count(DISTINCT a) AS c'],
    ['MATCH (a)-[:E]-(b)-[:E]-(c)-[:E]-(a)', 'RETURN count(DISTINCT a) AS c'],
  ];

  for (const [match, ret] of rows) {
    test(`${match} ${ret}`, () => {
      expect(sorted(g, `${match} ${ret}`)).toBe(sorted(g, `${match} WHERE ${VB} ${ret}`));
    });
  }

  test('MATCH (a)-[:E]->(b)-[:E]->(b) RETURN count(*) (the repeat at the END: a self-loop)', () => {
    const match = 'MATCH (a)-[:E]->(b)-[:E]->(b)';

    expect(sorted(g, `${match} RETURN count(*) AS c`)).toBe(
      sorted(g, `${match} WHERE ${VA} RETURN count(*) AS c`),
    );
  });

  test('MATCH (a)-[:E]->(b)-[:E]->(a) RETURN max(b.n) (a middle aggregate over a closed walk)', () => {
    const match = 'MATCH (a)-[:E]->(b)-[:E]->(a)';

    expect(sorted(g, `${match} RETURN max(b.n) AS m`)).toBe(
      sorted(g, `${match} WHERE ${VA} RETURN max(b.n) AS m`),
    );
  });

  test('not vacuous: the closing constraint changes the answer', () => {
    const open = sorted(g, 'MATCH (a)-[:E]->(b)-[:E]->(z) RETURN count(*) AS c');
    const closed = sorted(g, 'MATCH (a)-[:E]->(b)-[:E]->(a) RETURN count(*) AS c');

    expect(closed).not.toBe(open);
  });
});
