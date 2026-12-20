import { describe, expect, test } from 'bun:test';

/**
 * Item 3466: a one-hop START-keyed group whose clause WHERE is a subquery on the far node takes item 2928's start-keyed
 * fold (the subquery as a per-vertex far gate) instead of `groupHopShortcut`, which evaluated it per EDGE. ANSWERS
 * against the same query with a READ path variable (`p = …`, `path_length(p) >= 0`), which every fold refuses, as
 * MULTISETS (row order is unspecified). The fixture has self-loops, parallel edges and a two-label edge. The ROUTE is
 * pinned both ways.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 3 ? { n: i } : { k: i % 4, n: i },
    });
  }

  let e = 0;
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

  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 30, ['E']);
    edge(i, (i * i + 5) % 30, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(3, 3, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 11, ['E', 'F']);

  return g;
};

const g = build();
const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();
const oracleOf = (text: string): string =>
  text.replace('MATCH ', 'MATCH p = ').replace(') WHERE ', ') WHERE path_length(p) >= 0 AND ');
const routes = (text: string): string[] => {
  const q = parse(text) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k);
};

const CASES = [
  'MATCH (a:Q)-[:E]->(b) WHERE EXISTS { (b)-[:F]->() } RETURN a.k AS k, count(*) AS c',
  'MATCH (a:Q)-[:E]->(b) WHERE NOT EXISTS { (b)-[:F]->() } RETURN a.k AS k, count(*) AS c',
  'MATCH (a)-[:E]->(b) WHERE EXISTS { (b)-[:E]->(:Q) } RETURN a.k AS k, sum(b.n) AS s',
  'MATCH (a:P)<-[:E]-(b) WHERE EXISTS { (b)<-[:F]-() } RETURN a.k AS k, avg(b.n) AS m, count(*) AS c',
  'MATCH (a)-[:E|F]->(b) WHERE NOT EXISTS { (b)-[:F]->() } RETURN a.k AS k, count(*) AS c',
];

describe('a subquery-gated one-hop group keyed on the start, on the start fold (item 3466)', () => {
  for (const text of CASES) {
    test(text, () => {
      const r = routes(text);

      expect(r).toContain('chainStartGroupedFold');
      expect(r).not.toContain('groupHopShortcut');

      const want = query(g, oracleOf(text));

      expect(want.length).toBeGreaterThan(1);
      expect(bag(query(g, text))).toEqual(bag(want));
    });
  }

  test('a subquery reading the START is the fold KEY gate (`keyAndFarGates`), and agrees', () => {
    const text =
      'MATCH (a:Q)-[:E]->(b) WHERE EXISTS { (a)-[:F]->() } RETURN a.k AS k, count(*) AS c';

    expect(routes(text)).toContain('chainStartGroupedFold');
    expect(routes(text)).not.toContain('groupHopShortcut');
    expect(bag(query(g, text))).toEqual(bag(query(g, oracleOf(text))));
  });

  test('without a subquery the one-hop group keeps groupHopShortcut', () => {
    expect(routes('MATCH (a:Q)-[:E]->(b) WHERE b.k = 1 RETURN a.k AS k, count(*) AS c')).toContain(
      'groupHopShortcut',
    );
  });
});
