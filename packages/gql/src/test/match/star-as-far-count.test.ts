import { describe, expect, test } from 'bun:test';

/**
 * Item 3098: a chain `count(*)` the star rungs decline (a middle-node `WHERE`) answered by the far fold as
 * `count(<far>)`. ORACLE: the same query with a RELATIONSHIP named and read (`-[r:E]->` … `AND r IS NOT NULL`), which
 * the level rungs refuse (`levelOf` takes no edge variable), so the general path answers. Compared WITH COLUMN NAMES:
 * the rewrite must keep an unaliased `count(*)`'s own name.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 2 ? { k: i % 4 } : { k: i % 4, n: i },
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

  for (let i = 0; i < 36; i += 1) {
    edge(i, (i * 7 + 3) % 40);
    edge(i, (i * 11 + 1) % 40);
  }

  edge(4, 4);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const outcome = (g: Graph, text: string): string => {
  try {
    return JSON.stringify(query(g, text));
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('a middle-gated chain count(*) as the fold count(<far>) (item 3098)', () => {
  const g = build();
  const cases: [string, string, string][] = [
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'b.k = 1', 'count(*) AS c'],
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'b.n > 20', 'count(*) AS c'],
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z)', 'b.k = 1 AND z.k = 2', 'count(*) AS c'],
    ['MATCH (a:Q)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P)', 'c.k <> 0', 'count(*) AS c'],
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'b.k = 1', 'count(*)'],
    ['MATCH (a:P)-[:E]->(b:P)<-[:E]-(z:Q)', 'b.n IS NULL', 'count(*) AS c'],
  ];

  for (const [match, where, ret] of cases) {
    test(`${match} WHERE ${where} RETURN ${ret}`, () => {
      const fast = `${match} WHERE ${where} RETURN ${ret}`;
      const slow = `${match.replace('-[:E]->', '-[r:E]->')} WHERE (${where}) AND r IS NOT NULL RETURN ${ret}`;

      expect(outcome(g, fast)).toBe(outcome(g, slow));
    });
  }
});
