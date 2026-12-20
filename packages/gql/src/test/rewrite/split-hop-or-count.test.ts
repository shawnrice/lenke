import { describe, expect, test } from 'bun:test';

/**
 * Item 3293: a one-hop `count(*)` under a top-level `OR` of start-only and far-only disjuncts, from item 3146's CSR
 * masks. Each query runs TWICE (item 3127's second-ask policy: the CSR route answers only warm) and must equal the same
 * question with `AND a = a` appended, which reads both ends and so declines the split. The fixture has null and absent
 * keys (UNKNOWN disjuncts: UNKNOWN OR FALSE drops the edge, UNKNOWN OR TRUE keeps it), two labels on either end,
 * parallel edges and a self-loop.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 7 === 3) {
      properties.k = null;
    } else if (i % 5 !== 2) {
      properties.k = i % 4;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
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

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      edge(i, (i * 7 + j * 11 + 3) % 40);
    }
  }

  edge(4, 4);
  edge(6, 9);
  edge(6, 9);

  return g;
};

describe('a start-or-far OR one-hop count (item 3293)', () => {
  const g = build();
  const hops = ['(a:P)-[:E]->(b)', '(a:Q)-[:E]->(b:Q)', '(a)<-[:E]-(b:Q)', '(a:Q)-[:E]->(b:P)'];
  const wheres = [
    'a.k = 3 OR b.k = 3',
    'b.k = 1 OR a.k = 1',
    'a.k = 2 OR b.n > 30 OR a.n < 5',
    'a.k IS NULL OR b.k = 0',
    'a.k = 9 OR b.k = 9',
    // One-sided ORs: the split must decline them (both groups are required).
    'a.k = 1 OR a.n > 30',
    'b.k = 1 OR b.n < 4',
  ];

  for (const hop of hops) {
    for (const where of wheres) {
      const text = `MATCH ${hop} WHERE ${where} RETURN count(*) AS c`;

      test(text, () => {
        const want = query(g, `MATCH ${hop} WHERE (${where}) AND a = a RETURN count(*) AS c`);

        expect(query(g, text)).toEqual(want);
        expect(query(g, text)).toEqual(want);
      });
    }
  }

  test('not vacuous: the OR count exceeds each side and an UNKNOWN disjunct is reached', () => {
    const c = (w: string): number =>
      query(g, `MATCH (a:P)-[:E]->(b) WHERE ${w} RETURN count(*) AS c`)[0].c as number;

    expect(c('a.k = 3 OR b.k = 3')).toBeGreaterThan(c('a.k = 3'));
    expect(c('a.k = 3 OR b.k = 3')).toBeGreaterThan(c('b.k = 3'));
    expect(c('a.k IS NULL')).toBeGreaterThan(0);
  });
});
