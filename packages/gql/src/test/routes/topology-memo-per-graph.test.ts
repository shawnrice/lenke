import { describe, expect, test } from 'bun:test';

/**
 * Item 3454: the three-hop count's `topologyMemo` (item 2135) was keyed on `topologyVersion` ALONE, while a compiled
 * plan is cached per query TEXT and shared by every graph. Two graphs at the same generation therefore shared one memo
 * slot: once the plan was warm on graph A, graph B answered A's count. This pins the per-graph key with two graphs
 * built to the SAME `topologyVersion` and different answers, the plan warmed on A first (the memo is consulted only on
 * the warm CSR arm, which a first ask does not take).
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (edges: readonly [number, number][]): Graph => {
  const g = new Graph();
  const vs = [0, 1, 2, 3].map((i) => g.addVertex({ labels: ['P'], properties: { n: i } }));

  for (const [u, v] of edges) {
    g.addEdge({ from: vs[u], to: vs[v], labels: ['K'] });
  }

  return g;
};

/** Directed three-walks over `edges`, by enumeration. */
const walks3 = (edges: readonly [number, number][]): number => {
  const out = new Map<number, number[]>();

  for (const [u, v] of edges) {
    out.set(u, [...(out.get(u) ?? []), v]);
  }

  let n = 0;
  const walk = (at: number, depth: number): void => {
    if (depth === 3) {
      n += 1;

      return;
    }

    for (const next of out.get(at) ?? []) {
      walk(next, depth + 1);
    }
  };

  for (const v of [0, 1, 2, 3]) {
    walk(v, 0);
  }

  return n;
};

describe('the three-hop count memo is per graph (item 3454)', () => {
  for (const q of [
    'MATCH (a)-[:K]->(b)-[:K]->(c)-[:K]->(d) RETURN count(*) AS c',
    'MATCH WALK (a)-[:K]->()-[:K]->()-[:K]->(d) RETURN count(*) AS c',
  ]) {
    test(q, () => {
      const ringEdges: [number, number][] = [
        [0, 1],
        [1, 2],
        [2, 3],
        [3, 0],
      ];
      const loopEdges: [number, number][] = [
        [0, 0],
        [0, 0],
        [0, 1],
        [1, 0],
      ];
      const ring = build(ringEdges);
      const loops = build(loopEdges);
      const count = (g: Graph): unknown => (query(g, q)[0] as { c: unknown }).c;

      expect(ring.topologyVersion).toBe(loops.topologyVersion);
      expect(walks3(ringEdges)).not.toBe(walks3(loopEdges));

      for (let k = 0; k < 4; k += 1) {
        expect(count(ring)).toBe(walks3(ringEdges));
      }

      expect(count(loops)).toBe(walks3(loopEdges));
      expect(count(loops)).toBe(walks3(loopEdges));
      expect(count(ring)).toBe(walks3(ringEdges));
    });
  }
});
