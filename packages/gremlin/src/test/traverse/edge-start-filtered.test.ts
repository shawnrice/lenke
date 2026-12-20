// Item 3564: `edgeFilteredHopValues` admits a run of vertex filters between `V()` and `outE`/`inE`
// (`V().hasLabel(Q).outE(E)…`). ORACLE: the same traversal with an `identity()` between the start filter and the edge step,
// which `collectVertexFilters` does not admit, so the plan takes the traverser pipeline. Compared ORDERED as JSON, each
// query run THREE times on one graph so the first ask (bucket walk) and the repeated asks (the second-ask flat arm, whose
// cursor this item adds a start-filtered twin of) are both checked. The fixture interleaves passing and failing starts
// in `graph.vertices` order, has edges missing `w`, self-loops, and a selective label.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { startFilteredEdgeWalksForTest } from '../../executor/traverse/edge-filtered-hop-values.js';
import {
  count,
  gt,
  has,
  hasLabel,
  id,
  identity,
  inE,
  inV,
  limit,
  Order,
  order,
  outE,
  toArray,
  traversal,
  V,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 || i % 7 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i, k: i % 4 },
    });
  }

  for (let e = 0; e < 160; e += 1) {
    const from = (e * 7) % 40;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${e % 13 === 0 ? from : (e * 11 + 3) % 40}`)!,
      labels: [e % 5 === 0 ? 'F' : 'E'],
      properties: e % 6 === 0 ? {} : { w: (e * 37) % 23 },
    });
  }

  return g;
};

const g = build();
const json = (t: ReturnType<typeof traversal>): string => JSON.stringify(toArray(t, g));
const lead = (o: boolean) => (o ? [identity()] : []);

describe('the edge-values walk takes a start filter (item 3564)', () => {
  for (const [name, mk] of [
    [
      'hasLabel outE values',
      (o: boolean) => traversal(V(), hasLabel('Q'), ...lead(o), outE('E'), values('w')),
    ],
    [
      'has inE values',
      (o: boolean) => traversal(V(), has('k', 1), ...lead(o), inE('E'), values('w')),
    ],
    [
      'two start filters, edge has',
      (o: boolean) =>
        traversal(
          V(),
          hasLabel('Q'),
          has('k', gt(0)),
          ...lead(o),
          outE('E'),
          has('w', gt(10)),
          values('w'),
        ),
    ],
    [
      'the BC9 page',
      (o: boolean) =>
        traversal(
          V(),
          hasLabel('Q'),
          ...lead(o),
          outE('E'),
          order().by('w', Order.desc),
          limit(5),
          values('w'),
        ),
    ],
    [
      'values then order then limit',
      (o: boolean) =>
        traversal(V(), hasLabel('Q'), ...lead(o), outE('E'), values('w'), order(), limit(9)),
    ],
    ['the edge id', (o: boolean) => traversal(V(), hasLabel('Q'), ...lead(o), outE('E'), id())],
    [
      'moved to inV',
      (o: boolean) => traversal(V(), hasLabel('Q'), ...lead(o), outE('E'), inV(), values('n')),
    ],
    [
      'count',
      (o: boolean) => traversal(V(), hasLabel('Q'), ...lead(o), outE('E'), values('w'), count()),
    ],
  ] as const) {
    test(name, () => {
      const expected = json(mk(true));

      for (let rep = 0; rep < 3; rep += 1) {
        expect(json(mk(false))).toBe(expected);
      }
    });
  }

  test('the route is taken, and an indexed start key still declines to the seed', () => {
    const before = startFilteredEdgeWalksForTest();

    toArray(traversal(V(), hasLabel('Q'), outE('E'), values('w')), g);
    expect(startFilteredEdgeWalksForTest()).toBe(before + 1);

    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });
    const at = startFilteredEdgeWalksForTest();
    const plan = traversal(V(), has('k', 1), outE('E'), values('w'));

    expect(JSON.stringify(toArray(plan, indexed))).toBe(
      JSON.stringify(
        toArray(traversal(V(), has('k', 1), identity(), outE('E'), values('w')), indexed),
      ),
    );
    expect(startFilteredEdgeWalksForTest()).toBe(at);
  });
});
