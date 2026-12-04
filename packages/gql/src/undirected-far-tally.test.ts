import { describe, expect, test } from 'bun:test';

/**
 * Item 3106: the undirected far-keyed grouped count is filled from per-far-vertex weights, its group ORDER from a
 * discovery walk. ORACLE, IN ORDER: the same query with an always-true far inline gate (`z WHERE z.n IS NULL OR z.n IS
 * NOT NULL`), which keeps the SAME tally (same anchor, same start order) but declines the weights (`gated`), so it
 * takes item 3096's per-edge walk. Group order is this tally's pinned contract, so rows compare POSITIONALLY. The
 * fixture is MIXED (no label is vacuous) and has self-loops, duplicate edges, a two-type edge and absent keys.
 */
import { Graph } from '@lenke/core';

import { query } from './index.js';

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
