import { describe, expect, test } from 'bun:test';

/**
 * Item 3118: item 3007's two-key grouped count over ONE hop is tallied off the CSR. ORACLE: the relationship named AND
 * READ (`WHERE r IS NOT NULL`), which the chain shape refuses. Group order is unspecified for this rung, so rows
 * compare as a MULTISET. The fixture is MIXED (labels exclude), with absent keys, a self-loop and duplicate edges.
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

  for (let i = 0; i < 50; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: labelsOf(i),
      properties: i % 9 === 4 ? { m: i } : { k: i % 4, m: i % 3 },
    });
  }

  let seed = 3;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

    return seed >>> 8;
  };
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

  for (let i = 0; i < 50; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      edge(i, next() % 50);
    }
  }

  edge(4, 4);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const bag = (rows: unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();
const oracle = (text: string): string =>
  text
    .replace(/(<?)-\[:(\w+)\]-(>?)/, '$1-[r:$2]-$3')
    .replace(' RETURN ', ' WHERE r IS NOT NULL RETURN ');

describe('a one-hop two-key grouped count off the CSR (item 3118)', () => {
  const g = build();

  for (const text of [
    'MATCH (a:P)-[:E]->(z:P) RETURN a.k AS j, z.k AS k, count(*) AS c',
    'MATCH (a:Q)-[:E]->(z) RETURN a.k AS j, z.m AS k, count(*) AS c',
    'MATCH (a)-[:E]->(z:Q) RETURN count(*) AS c, z.k AS k, a.m AS j',
    'MATCH (a:P)<-[:E]-(z:Q) RETURN a.k AS j, z.k AS k, count(*) AS c',
    'MATCH (a)-[:E]->(z) RETURN a.k + 1 AS j, z.k AS k, count(*) AS c',
  ]) {
    test(text, () => {
      const fast = bag(query(g, text));

      expect(oracle(text)).not.toBe(text);
      expect(fast.length).toBeGreaterThan(2);
      expect(fast).toEqual(bag(query(g, oracle(text))));
    });
  }
});
