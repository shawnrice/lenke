import { describe, expect, test } from 'bun:test';

/**
 * Item 3543: three per-element sites evaluate through item 3528's `envFor` (one env per binding, rebuilt when the params
 * or the graph differ) instead of a `{ binding, params, graph }` literal per element. Each shape here is re-run with a
 * DIFFERENT parameter through the query cache, so a stale env would answer with the first run's value; the oracle is
 * the `WITH … abs(1) AS one` general path with the same parameter.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i, k: i % 6 } });
  }

  for (let e = 0; e < 120; e += 1) {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${e % 40}`)!,
      to: g.getVertexById(`v${(e * 7 + 1) % 40}`)!,
      labels: ['E'],
      properties: { w: e % 5, x: e % 4 },
    });
  }

  return g;
};

const g = build();
const bag = (text: string, params: Record<string, unknown>): string[] =>
  [...query(g, text, params)].map((r) => JSON.stringify(r)).sort();

const SHAPES: readonly [string, string][] = [
  // the edge filter's compiled (raising) arm
  [
    'MATCH (a)-[e:E]->(b) WHERE 10 / (e.w + $d) > 3 RETURN e.x AS w, count(*) AS c',
    'MATCH (a)-[e:E]->(b) WHERE 10 / (e.w + $d) > 3 WITH a, e, b, abs(1) AS one RETURN e.x AS w, count(*) AS c',
  ],
  // the grouped count's computed key
  [
    'MATCH (n:P) RETURN n.k % $d AS k, count(*) AS c',
    'MATCH (n:P) WITH n, abs(1) AS one RETURN n.k % $d AS k, count(*) AS c',
  ],
  // the node projection's computed item
  [
    'MATCH (n:P) RETURN n.n + $d AS x, n.k AS k',
    'MATCH (n:P) WITH n, abs(1) AS one RETURN n.n + $d AS x, n.k AS k',
  ],
];

describe('per-element env reuse reads the params of each run (item 3543)', () => {
  for (const [text, oracle] of SHAPES) {
    test(text, () => {
      for (const d of [1, 3, 2, 1]) {
        expect(bag(text, { d })).toStrictEqual(bag(oracle, { d }));
      }
    });
  }
});
