import { describe, expect, test } from 'bun:test';

/**
 * Item 3127: a NARROW-seed reachability query on a cold topology keeps the adjacency arm on its FIRST ask (item 2005),
 * and builds the CSR on its SECOND (item 1889's policy), so a repeated query stops hashing a string per reached vertex.
 * Pinned: the first ask leaves the tables unbuilt, the second builds them, and every ask answers the same, against an
 * expectation computed here, independently of the route.
 */
import { Graph } from '@lenke/core';

import { csrIsBuilt } from '../../executor/csr-cache.js';
import { query } from '../../index.js';

const N = 400;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { k: i % 50 } });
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

  return g;
};

/** The distinct vertices 1..3 hops from the seeds, by plain BFS over ids. */
const expected = (seeds: number[]): number => {
  const out = (i: number): number[] => [1, 7].map((d) => (i * 3 + d) % N);
  const reached = new Set<number>();
  let frontier = seeds;

  for (let depth = 0; depth < 3; depth += 1) {
    const next: number[] = [];

    for (const v of frontier) {
      for (const w of out(v)) {
        if (!reached.has(w)) {
          reached.add(w);
          next.push(w);
        }
      }
    }

    frontier = next;
  }

  return reached.size;
};

describe('a repeated narrow-seed reachability builds the tables on its second ask (item 3127)', () => {
  test('first ask: adjacency arm; second: tables; every answer equal', () => {
    const g = build();
    const text = 'MATCH (a:P {k: 1})-[:E]->{1,3}(z) RETURN count(DISTINCT z) AS c';
    const want = [{ c: expected([1, 51, 101, 151, 201, 251, 301, 351]) }];

    expect(csrIsBuilt(g, false, ['E'])).toBe(false);
    expect(query(g, text)).toEqual(want);
    expect(csrIsBuilt(g, false, ['E'])).toBe(false);
    expect(query(g, text)).toEqual(want);
    expect(csrIsBuilt(g, false, ['E'])).toBe(true);
    expect(query(g, text)).toEqual(want);
  });
});
