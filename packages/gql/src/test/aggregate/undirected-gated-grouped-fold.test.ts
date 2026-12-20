import { describe, expect, test } from 'bun:test';

/**
 * Item 3464: a lone UNDIRECTED hop whose START is gated, grouped by a far key, takes item 3045's far-grouped level fold
 * (`detectChainGroupedFoldLevels`, now with `loneUndirected` when `startGated`). ANSWERS against the same query with a
 * READ path variable (`p = …`, `path_length(p) >= 0`), which every fold refuses, compared as MULTISETS (row order is
 * unspecified). The fixture has self-loops (met ONCE by an undirected hop), a 2-cycle, parallel edges and a two-label
 * edge. The ROUTE is pinned: these shapes reach `chainGroupedFoldLevels`, and an ungated one keeps item 3096's tally.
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

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(3, 3, ['E']);
  edge(6, 6, ['E']);
  edge(6, 9, ['E']);
  edge(9, 6, ['E']);
  edge(6, 9, ['E']);
  edge(10, 11, ['E', 'F']);

  return g;
};

const g = build();
const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();
const oracleOf = (text: string): string =>
  text
    .replace('MATCH ', 'MATCH p = ')
    .replace(
      ' RETURN',
      text.includes(') WHERE ')
        ? ' AND path_length(p) >= 0 RETURN'
        : ' WHERE path_length(p) >= 0 RETURN',
    );
const routes = (text: string): string[] => {
  const q = parse(text) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k);
};

const CASES = [
  'MATCH (a:Q WHERE a.k < 3)-[:E]-(b) RETURN b.k AS k, count(*) AS c',
  'MATCH (a:Q)-[:E]-(b) WHERE a.k < 3 RETURN b.k AS k, count(*) AS c',
  'MATCH (a {k: 0})-[:E]-(b:Q) RETURN b.k AS k, count(*) AS c',
  'MATCH (a:P WHERE a.n > 4)-[:E]-(b) RETURN b.k AS k, sum(b.n) AS s, count(*) AS c',
  'MATCH (a:P WHERE a.k = 2)-[:E|F]-(b) RETURN b.k AS k, max(b.n) AS m',
  'MATCH (a:P WHERE a.k <> 1)-[:E]-(b) RETURN b.k % 2 AS k, count(*) AS c',
];

describe('a gated lone undirected hop grouped by a far key, on the level fold (item 3464)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(routes(text)).toContain('chainGroupedFoldLevels');

      const want = query(g, oracleOf(text));

      expect(want.length).toBeGreaterThan(1);
      expect(bag(query(g, text))).toEqual(bag(want));
    });
  }

  test('an UNGATED undirected group takes the fold too since item 3465, and agrees', () => {
    const text = 'MATCH (a:Q)-[:E]-(b) RETURN b.k AS k, count(*) AS c';

    expect(routes(text)).toContain('chainGroupedFoldLevels');
    expect(bag(query(g, text))).toEqual(bag(query(g, oracleOf(text))));
  });
});
