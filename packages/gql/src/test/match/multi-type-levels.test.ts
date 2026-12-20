import { describe, expect, test } from 'bun:test';

/**
 * Item 3124: a level may carry an edge TYPE SET (`-[:E|F]->`), so every level-walk rung admits multi-type hops. ORACLE:
 * the first relationship named and READ in the MATCH (`WHERE r IS NOT NULL`), which the chain shape refuses, so the
 * general path answers. Rows compare as MULTISETS (level-walk group order is first-seen in vertex order, unspecified).
 * The fixture has MULTI-LABEL edges (`E` and `F` both: `-[:E|F]->` must match each ONCE), a self-loop, both directions,
 * three types, absent keys and labels that exclude.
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
      properties: i % 7 === 2 ? { n: i } : { k: i % 4, n: i },
    });
  }

  let seed = 21;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

    return seed >>> 8;
  };
  const TYPES = [['E'], ['F'], ['G'], ['E', 'F']];

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${next() % 40}`)!,
        labels: TYPES[(i + j) % 4],
        properties: { w: (i + j) % 3 },
      });
    }
  }

  g.addEdge({
    id: 'loop',
    from: g.getVertexById('v6')!,
    to: g.getVertexById('v6')!,
    labels: ['E', 'F'],
    properties: {},
  });

  return g;
};

const bag = (rows: unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();
// The read goes right after the MATCH, before whichever clause follows it (a WITH or the RETURN), once.
const oracle = (text: string): string => {
  const named = text.replace(/(<?)-\[:([\w|]+)\]-(>?)/, '$1-[r:$2]-$3');
  const at = named.includes(' WITH ') ? ' WITH ' : ' RETURN ';

  return named.replace(at, ` WHERE r IS NOT NULL${at}`);
};

describe('multi-type levels (item 3124)', () => {
  const g = build();

  for (const text of [
    'MATCH (a:P)-[:E|F]->(b)-[:E|F]->(z:Q) RETURN z.k AS k, count(*) AS c',
    'MATCH (a)-[:E|F]->(b)-[:F]->(z) RETURN count(*) AS c',
    'MATCH (a:Q)-[:E|G]->(b)<-[:F|E]-(z) RETURN a.k AS k, count(*) AS c',
    'MATCH (a)-[:E|F|G]->(b)-[:E|F]->(c)-[:G|E]->(z) RETURN count(*) AS c',
    'MATCH (a:P)-[:E|F]->(b)-[:E|F]->(z) RETURN sum(z.n) AS s',
    'MATCH (a)-[:E|F]->(b)-[:E|F]->(z:P) RETURN count(DISTINCT z) AS c',
    'MATCH (a)-[:E|F]->(b)-[:E|F]->(z) RETURN z.n AS n ORDER BY n DESC LIMIT 5',
    'MATCH (a:P)-[:E|F]->(b)-[:E|F]->(z) WITH z, count(*) AS c WHERE c > 1 RETURN count(*) AS n',
    'MATCH (a)-[:E|F]->(b)-[:E|F]->(z) RETURN count(DISTINCT a.k + z.k) AS c',
    'MATCH (a)-[:F|E]->(b)-[:E]->(z:Q) RETURN a.k AS j, z.k AS k, count(*) AS c',
  ]) {
    test(text, () => {
      const fast = bag(query(g, text));

      expect(oracle(text)).not.toBe(text);
      expect(fast.length).toBeGreaterThan(0);
      expect(fast).toEqual(bag(query(g, oracle(text))));
    });
  }
});
