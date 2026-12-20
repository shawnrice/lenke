import { describe, expect, test } from 'bun:test';

/**
 * Item 3329: a DIRECTED chain's `count(DISTINCT z)` (two segments or more) is the reached set's size, by item 3090's
 * level-wise set expansion over the CSR, ahead of the weighted level fold. ORACLE: the same count through
 * `WITH z, abs(1) AS one` (three clauses, so no chain rung takes it). 30 random graphs with self-loops, parallel edges,
 * two node labels and two edge types; the route is pinned, and its declines.
 */
import { Graph } from '@lenke/core';

import { detectDirectedChainDistinctCount } from '../../executor/distinct/undirected-distinct-count.js';
import { compileClause, type compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routeOf = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const { clauses } = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;

  return detectDirectedChainDistinctCount(clauses, clauses.map(compileClause));
};

const randomGraph = (seed: number): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: rnd(3) === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  for (let e = 0; e < 70; e += 1) {
    const from = rnd(40);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${rnd(8) === 0 ? from : rnd(40)}`)!,
      labels: [rnd(4) === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

const CHAINS = [
  '(a:Q)-[:E]->()-[:E]->(z)',
  '(a:P)-[:E]->(m:Q)<-[:F]-(z)',
  '(a)<-[:E]-(m)-[:E]->(z:Q)',
  '(a:Q)-[:E]->()-[:F]->()-[:E]->(z:P)',
];

describe('a directed chain count(DISTINCT z) is the reached set (item 3329)', () => {
  for (const chain of CHAINS) {
    const text = `MATCH ${chain} RETURN count(DISTINCT z) AS c`;

    test(text, () => {
      expect(routeOf(text)).not.toBeNull();

      for (let seed = 1; seed <= 30; seed += 1) {
        const g = randomGraph(seed);
        const want = query(g, `MATCH ${chain} WITH z, abs(1) AS one RETURN count(DISTINCT z) AS c`);

        expect(query(g, text), `seed ${seed}`).toEqual(want);
      }
    });
  }

  test('not vacuous: the reached set is smaller than the walk count', () => {
    const g = randomGraph(5);
    const [{ c: distinct }] = query(
      g,
      'MATCH (a:Q)-[:E]->()-[:E]->(z) RETURN count(DISTINCT z) AS c',
    );
    const [{ c: walks }] = query(g, 'MATCH (a:Q)-[:E]->()-[:E]->(z) RETURN count(z) AS c');

    expect(distinct as number).toBeGreaterThan(0);
    expect(distinct as number).toBeLessThan(walks as number);
  });

  test('declines: one hop, an undirected segment (item 3090 keeps it), a WHERE, a path, count(z)', () => {
    for (const text of [
      'MATCH (a:Q)-[:E]->(z) RETURN count(DISTINCT z) AS c',
      'MATCH (a:Q)-[:E]-()-[:E]->(z) RETURN count(DISTINCT z) AS c',
      'MATCH (a:Q)-[:E]->()-[:E]->(z) WHERE z.k = 1 RETURN count(DISTINCT z) AS c',
      'MATCH p = (a:Q)-[:E]->()-[:E]->(z) RETURN count(DISTINCT z) AS c',
      'MATCH (a:Q)-[:E]->()-[:E]->(z) RETURN count(z) AS c',
    ]) {
      expect(routeOf(text), text).toBeNull();
    }
  });
});
