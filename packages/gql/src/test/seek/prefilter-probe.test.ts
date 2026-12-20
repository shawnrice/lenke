/**
 * Item 3349: the start seed filter's give-up RE-ARMS. It used to stop evaluating for good after 512 seeds with no
 * rejection, which on data inserted in key order (a range filter passing a long leading run) expanded every later seed
 * and post-filtered it: 945 ms against 31 for the element-WHERE spelling at 200,000 nodes. Past the give-up point it
 * now probes one seed in 64, and a rejection resumes full evaluation. The gate is answer-neutral (the clause WHERE
 * decides every row), so its ARITHMETIC is pinned here, and the answers on a key-ordered fixture are pinned against
 * the element-WHERE spelling.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { prefilterSkips } from '../../executor/matching.js';
import { query } from '../../index.js';

describe('the seed prefilter give-up re-arms (item 3349)', () => {
  test('never skips before the give-up point, nor once anything was rejected', () => {
    for (const seen of [1, 2, 100, 511, 512]) {
      expect(`${seen} ${prefilterSkips(seen, 0)}`).toBe(`${seen} false`);
    }

    for (const seen of [513, 600, 10_000]) {
      expect(`${seen} ${prefilterSkips(seen, 1)}`).toBe(`${seen} false`);
    }
  });

  test('past the give-up point it skips every seed but one probe in 64', () => {
    const evaluated = [];

    for (let seen = 513; seen <= 512 + 64 * 3; seen += 1) {
      if (!prefilterSkips(seen, 0)) {
        evaluated.push(seen);
      }
    }

    expect(evaluated).toEqual([576, 640, 704]);
  });

  test('a key-ordered start range answers as the element-WHERE spelling, past the give-up point', () => {
    const g = new Graph();
    const N = 3000;

    for (let i = 0; i < N; i += 1) {
      g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['Q'] : ['P'], properties: { n: i } });
    }

    for (let i = 0; i < N; i += 1) {
      for (const d of [1, 7]) {
        g.addEdge({
          id: `e${i}-${d}`,
          from: g.getVertexById(`v${i}`)!,
          to: g.getVertexById(`v${(i * 3 + d) % N}`)!,
          labels: ['E'],
          properties: {},
        });
      }
    }

    // The first 1,200 Q seeds (n < 2400) pass: a run past the 512 give-up point, then only rejections.
    const sorted = (rows: unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();
    const clause = [
      ...query(g, 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.n < 2400 RETURN a.n AS a, c.n AS c'),
    ];
    const element = [
      ...query(g, 'MATCH (a:Q WHERE a.n < 2400)-[:E]->(b)-[:E]->(c) RETURN a.n AS a, c.n AS c'),
    ];

    expect(clause.length).toBe(1200 * 4);
    expect(sorted(clause)).toEqual(sorted(element));
  });
});
