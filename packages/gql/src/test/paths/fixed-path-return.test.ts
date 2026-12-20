import { describe, expect, test } from 'bun:test';

/**
 * Item 3321: `MATCH p = <1-3 plain hops> [WHERE …] RETURN p` builds each `Path` straight from the walk. ORACLE: the same
 * query through `WITH p, abs(1) AS one` (three clauses, so the rung declines; not a pass-through, so it is kept), compared
 * as MULTISETS of paths, each path canonicalized as its vertex ids and edge ids in order (row order is the walk's,
 * unspecified by contract). 30 random graphs (HIGH LCG bits) with self-loops, parallel edges, two labels and two edge
 * types; the ROUTE's own rows are compared too.
 */
import type { Path } from '@lenke/core';
import { Graph } from '@lenke/core';

import { detectFixedPathReturn } from '../../executor/paths/fixed-path-return.js';
import { compileClause, type compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routeOf = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const { clauses } = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;

  return detectFixedPathReturn(clauses, clauses.map(compileClause));
};

const randomGraph = (seed: number): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 25; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: rnd(3) === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: rnd(5) },
    });
  }

  for (let e = 0; e < 60; e += 1) {
    const from = rnd(25);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${rnd(8) === 0 ? from : rnd(25)}`)!,
      labels: [rnd(4) === 0 ? 'F' : 'E'],
      properties: { w: rnd(4) },
    });
  }

  return g;
};

const canon = (rows: readonly Record<string, unknown>[], col: string): string[] =>
  rows
    .map((r) => {
      const p = r[col] as Path;

      return `${p.vertices.map((v) => v.id).join(',')}|${p.edges.map((e) => e.id).join(',')}`;
    })
    .toSorted();

const SHAPES: [string, string][] = [
  ['MATCH p = (a:Q)-[:E]->(b)', 'p'],
  ['MATCH p = (a)<-[:E]-(b:Q)', 'p AS q'],
  ['MATCH p = (a:P)-[:E]->(b)-[:F]->(c)', 'p'],
  ['MATCH p = (a:Q)-[:E]->(b:Q)<-[:E]-(c)', 'p'],
  ['MATCH p = (a:P)-[:E]->(b)-[:E]->(c)-[:E]->(d)', 'p'],
  ['MATCH p = (a:P)-[:E]->(b) WHERE a.n < b.n', 'p'],
  ['MATCH p = (a:Q)-[:E]->(b)-[:E]->(c) WHERE c.n = 2 OR b.n IS NULL', 'p'],
];

describe('a fixed chain’s read path variable, built from the walk (item 3321)', () => {
  for (const [head, ret] of SHAPES) {
    const text = `${head} RETURN ${ret}`;
    const col = ret.endsWith('AS q') ? 'q' : 'p';

    test(text, () => {
      const route = routeOf(text);

      expect(route).not.toBeNull();

      for (let seed = 1; seed <= 30; seed += 1) {
        const g = randomGraph(seed);
        const want = canon(query(g, `${head} WITH p, abs(1) AS one RETURN ${ret}`), col);

        expect(canon(route!(g, {}), col), `seed ${seed} route`).toEqual(want);
        expect(canon(query(g, text), col), `seed ${seed}`).toEqual(want);
      }
    });
  }

  test('not vacuous: paths repeat a vertex (self-loops) and a two-hop path count is not the edge count', () => {
    const g = randomGraph(3);
    const rows = query(g, 'MATCH p = (a:P)-[:E]->(b)-[:E]->(c) RETURN p');
    const loops = rows.filter((r) => new Set((r.p as Path).vertices).size < 3);

    expect(rows.length).toBeGreaterThan(20);
    expect(loops.length).toBeGreaterThan(0);
  });

  test('declines: a WHERE reading the path, another column, a page, a relationship variable, a quantifier', () => {
    for (const text of [
      'MATCH p = (a:Q)-[:E]->(b) WHERE length(p) > 0 RETURN p',
      'MATCH p = (a:Q)-[:E]->(b) RETURN p, b',
      'MATCH p = (a:Q)-[:E]->(b) RETURN p LIMIT 3',
      'MATCH p = (a:Q)-[:E]->(b) RETURN DISTINCT p',
      'MATCH p = (a:Q)-[r:E]->(b) RETURN p',
      'MATCH p = (a:Q)-[:E]->{1,2}(b) RETURN p',
      'MATCH p = (a:Q)-[:E]->(b) RETURN length(p) AS n',
    ]) {
      expect(routeOf(text), text).toBeNull();
    }
  });
});
