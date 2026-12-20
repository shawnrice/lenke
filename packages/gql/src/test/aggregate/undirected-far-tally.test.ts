import { describe, expect, test } from 'bun:test';

/**
 * Item 3106: the undirected far-keyed grouped count is filled from per-far-vertex weights, its group ORDER from a
 * discovery walk. ORACLE, IN ORDER: the same query with an always-true far inline gate (`z WHERE z.n IS NULL OR z.n IS
 * NOT NULL`), which keeps the SAME tally (same anchor, same start order) but declines the weights (`gated`), so it
 * takes item 3096's per-edge walk. Group order is this tally's pinned contract, so rows compare POSITIONALLY. The
 * fixture is MIXED (no label is vacuous) and has self-loops, duplicate edges, a two-type edge and absent keys.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const labelsOf = (i: number): string[] => {
  if (i % 5 === 0) {
    return ['Q'];
  }

  return i % 3 === 0 ? ['P', 'Q'] : ['P'];
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: labelsOf(i),
      properties: i % 7 === 2 ? { n: i } : { k: (i * 5) % 9, n: i },
    });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[] = ['E']): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 40; i += 1) {
    edge(i, (i * 7 + 3) % 40);
    edge((i * 11 + 5) % 40, i, i % 6 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4);
  edge(10, 10);
  edge(6, 9);
  edge(6, 9);
  edge(12, 13, ['E', 'F']);

  return g;
};

const rows = (g: Graph, text: string): string => JSON.stringify(query(g, text));
const gated = (text: string): string =>
  text.replace(/\(z(:\w+)?\)/, '(z$1 WHERE z.n IS NULL OR z.n IS NOT NULL)');

describe('the undirected far-keyed tally from weights (item 3106)', () => {
  const g = build();

  for (const text of [
    'MATCH (a:P)-[:E]-(z:P) RETURN z.k AS k, count(*) AS c',
    'MATCH (a)-[:E]-(z:Q) RETURN z.k AS k, count(*) AS c',
    'MATCH (a:Q)-[:E]-(z) RETURN count(*) AS c, z.k AS k',
    'MATCH (a:P)-[:E]-(z) RETURN z AS z, count(*) AS c',
    'MATCH (a:P)-[:F]-(z:P) RETURN z.k AS k, count(*) AS c',
    'MATCH (a:P)-[:E]-(z:P) RETURN z.k AS k, count(*) AS c ORDER BY c DESC, k LIMIT 3',
  ]) {
    test(text, () => {
      const fast = rows(g, text);

      expect(gated(text)).not.toBe(text);
      expect(fast).not.toBe('[]');
      expect(fast).toBe(rows(g, gated(text)));
    });
  }
});

describe('the undirected START-keyed count, start by start (item 3107)', () => {
  // ORACLE: an always-true PAIR test (`a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL`) keeps the SAME tally but
  // declines the count arm, so it walks per edge. Item 3097 admits a pair test only where the far end is unlabelled
  // or shares the start's label; the other shapes leave this tally, and compare as MULTISETS. Each fast query runs
  // TWICE: the CSR count is built on the SECOND ask (item 1889's policy), so the first run is the bucket count.
  const paired = (text: string): string =>
    text.replace(' RETURN ', ' WHERE a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL RETURN ');
  const sorted = (graph: Graph, text: string): string =>
    JSON.stringify((query(graph, text) as unknown[]).map((r) => JSON.stringify(r)).sort());

  for (const [text, inOrder] of [
    ['MATCH (a:P)-[:E]-(z) RETURN a.k AS k, count(*) AS c', true],
    ['MATCH (a:P)-[:E]-(z:P) RETURN a.k AS k, count(*) AS c', true],
    ['MATCH (a)-[:E]-(z) RETURN count(*) AS c, a.k AS k', true],
    ['MATCH (a:P {k: 1})-[:E]-(z) RETURN a AS a, count(*) AS c', true],
    ['MATCH (a:P)-[:F]-(z) RETURN a.k AS k, count(*) AS c', true],
    ['MATCH (a:Q)-[:E]-(z:P) RETURN a.k AS k, count(*) AS c', false],
  ] as const) {
    test(text, () => {
      // A FRESH graph, so the first run is the bucket count (no CSR built yet) and the second the CSR count.
      const fresh = build();
      const run = (q: string): string => (inOrder ? rows(fresh, q) : sorted(fresh, q));
      const first = run(text);
      const oracle = run(paired(text));

      expect(paired(text)).not.toBe(text);
      expect(first).not.toBe('[]');
      expect(first).toBe(oracle);
      expect(run(text)).toBe(oracle);
      expect(run(text)).toBe(oracle);
    });
  }
});
