import { describe, expect, test } from 'bun:test';

/**
 * Item 3143: item 2997's middle-node aggregate counts `count(DISTINCT b)` — the argument IS the folded vertex — as one
 * per reached index, with no `valueKey` / `Symbol` per vertex. ORACLE: the same text with `WHERE a IS NOT NULL`, which
 * `chainShapeOf` refuses, so the general path answers. A MIXED argument (`coalesce(b.m, b)`, where several middles
 * share `m = 7`) yields EQUAL values from DIFFERENT vertices, so it must keep the key path, which merges them.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const N = 24;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    // Several middles share `m = 7`, so a MIXED argument yields EQUAL values that DISTINCT must merge.
    if (i % 5 === 2) {
      properties.m = 7;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 2 && i % 4 === 0 ? `v${i}` : `v${(i * 5 + j * 7 + 1) % N}`)!,
        labels: [j === 1 ? 'F' : 'E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

/** [MATCH pattern, RETURN] — the oracle adds `WHERE a IS NOT NULL` between them. */
const CASES: [string, string][] = [
  ['MATCH (a:Q)-[:E]->(b)-[:E]->(z:Q)', 'RETURN count(DISTINCT b) AS c'],
  ['MATCH (a)-[:E]->(b:Q)-[:F]->(z)', 'RETURN count(DISTINCT b) AS c'],
  ['MATCH (a:P)-[:E]->(b)-[:E]->(c)-[:F]->(z)', 'RETURN count(DISTINCT c) AS c'],
  ['MATCH (a:P)-[:E]->(b)-[:E]->(c)-[:F]->(z)', 'RETURN count(DISTINCT b) AS c'],
  ['MATCH (a:Q)-[:E]->(b)-[:E]->(z:Q)', 'RETURN count(b) AS c'],
  ['MATCH (a)-[:E]->(b)-[:E]->(z)', 'RETURN count(DISTINCT coalesce(b.m, b)) AS c'],
];

describe('count(DISTINCT <middle vertex>) without a key (item 3143)', () => {
  const g = build();

  for (const [match, ret] of CASES) {
    test(`${match} ${ret}`, () => {
      expect(query(g, `${match} ${ret}`)).toEqual(query(g, `${match} WHERE a IS NOT NULL ${ret}`));
    });
  }
});
