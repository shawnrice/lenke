import { describe, expect, test } from 'bun:test';

/**
 * Item 3116: `MATCH <chain> WITH <end>, count(*) AS c [WHERE <c>] RETURN <fold of c>` is answered from per-vertex walk
 * counts. ORACLE: the first relationship named AND READ (`-[r:E]-> … WHERE r IS NOT NULL` on the MATCH), which the
 * rung refuses (its chain carries no WHERE), so the general path's WITH pipeline answers. The fixture is MIXED, with
 * a self-loop, duplicate edges and branching LCG targets so walk counts vary.
 */
import { Graph } from '@lenke/core';

import { query } from './index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 7 === 0 ? ['Q'] : ['P'], properties: { n: i } });
  }

  let seed = 11;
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

  for (let i = 0; i < 60; i += 1) {
    for (let j = 0; j < 1 + (i % 4); j += 1) {
      edge(i, next() % 60);
    }
  }

  edge(5, 5);
  edge(8, 9);
  edge(8, 9);

  return g;
};

const oracle = (text: string): string =>
  text
    .replace('-[:E]->', '-[r:E]->')
    .replace('<-[:E]-', '<-[r:E]-')
    .replace(' WITH ', ' WHERE r IS NOT NULL WITH ');

describe('a WITH count fold from walk counts (item 3116)', () => {
  const g = build();

  for (const text of [
    'MATCH (a:P)-[:E]->(z:P) WITH z, count(*) AS c WHERE c > 1 RETURN count(*) AS n',
    'MATCH (a:P)-[:E]->(z) WITH a, count(*) AS d RETURN avg(d) AS m',
    'MATCH (a)-[:E]->(b)-[:E]->(z:P) WITH z, count(*) AS c WHERE c >= 3 RETURN sum(c) AS s',
    'MATCH (a:P)-[:E]->(b)-[:E]->(z) WITH a, count(*) AS c RETURN max(c) AS x',
    'MATCH (a)-[:E]->(b)-[:E]->(z) WITH a, count(*) AS c WHERE c < 4 RETURN min(c) AS x',
    'MATCH (a:P)<-[:E]-(z:P) WITH z, count(*) AS c WHERE c = 1 RETURN count(c) AS n',
    'MATCH (a)-[:E]->(b)-[:E]->(c2)-[:E]->(z:Q) WITH z, count(*) AS c RETURN avg(c) AS m',
    'MATCH (a:P)-[:E]->(z:P) WITH z, count(*) AS c WHERE c > 1000 RETURN count(*) AS n',
    'MATCH (a:P)-[:E]->(z:P) WITH z, count(*) AS c WHERE c > 1000 RETURN sum(c) AS s',
  ]) {
    test(text, () => {
      expect(oracle(text)).not.toBe(text);
      expect(JSON.stringify(query(g, text))).toBe(JSON.stringify(query(g, oracle(text))));
    });
  }
});
