// Item 3609: `V().outE(T).<edge tests>[.inV()|.outV()|.otherV()][.dedup()].count()` with an unlabelled, ungated start reads
// the type's cached flat edge array from the SECOND ask on a topology (item 2016's policy). ORACLE: an `identity()` after
// `outE`, which the rung refuses. Each query runs FOUR times, so the first (bucket) ask, the build and the cached reads
// are all compared. The fixture has two edge types, a self-loop, edges missing the key and a stored null.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { flatEdgeCountsForTest } from '../../executor/traverse/edge-filter-walk-count.js';
import {
  V,
  count,
  dedupe,
  gt,
  has,
  hasLabel,
  identity,
  inE,
  inV,
  otherV,
  outE,
  outV,
  toArray,
  traversal,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 30; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
}

for (let e = 0; e < 120; e += 1) {
  const from = e % 27;
  const to = e === 9 ? from : (e * 7 + 2) % 30;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${to}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: e % 6 === 0 ? {} : { w: e % 11 === 3 ? null : e % 5 },
  });
}

type Step = Parameters<typeof traversal>[number];

const CASES: [string, Step, Step[]][] = [
  ['outE(E).has(w, 2).inV().dedup().count()', outE('E'), [has('w', 2), inV(), dedupe(), count()]],
  [
    'outE(E).has(w, gt(1)).inV().dedup().count()',
    outE('E'),
    [has('w', gt(1)), inV(), dedupe(), count()],
  ],
  [
    'outE(E).has(w, 3).otherV().dedup().count()',
    outE('E'),
    [has('w', 3), otherV(), dedupe(), count()],
  ],
  ['outE(E).has(w, 1).outV().dedup().count()', outE('E'), [has('w', 1), outV(), dedupe(), count()]],
  ['outE(F).has(w).inV().dedup().count()', outE('F'), [has('w'), inV(), dedupe(), count()]],
];

describe('the edge-filter count over the flat edge array (item 3609)', () => {
  for (const [name, edge, tail] of CASES) {
    test(name, () => {
      const expected = toArray(traversal(V(), edge, identity(), ...tail), g);

      expect(expected[0]).toBeGreaterThan(0);

      for (let rep = 0; rep < 4; rep += 1) {
        expect(toArray(traversal(V(), edge, ...tail), g)).toEqual(expected);
      }
    });
  }

  test('the route: outE takes the array from the second ask; a labelled start and inE never do', () => {
    const h = new Graph();

    for (let i = 0; i < 6; i += 1) {
      // `Q` on some vertices only: a label EVERY vertex carries is dropped as vacuous (item 540), unlabelling the start.
      h.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
    }

    for (let e = 0; e < 12; e += 1) {
      h.addEdge({
        id: `e${e}`,
        from: h.getVertexById(`v${e % 6}`)!,
        to: h.getVertexById(`v${(e + 1) % 6}`)!,
        labels: ['E'],
        properties: { w: e % 3 },
      });
    }

    const plan = traversal(V(), outE('E'), has('w', 1), inV(), dedupe(), count());
    const before = flatEdgeCountsForTest();

    toArray(plan, h);
    expect(flatEdgeCountsForTest()).toBe(before);
    toArray(plan, h);
    expect(flatEdgeCountsForTest()).toBe(before + 1);

    for (let rep = 0; rep < 3; rep += 1) {
      toArray(traversal(V(), hasLabel('Q'), outE('E'), has('w', 1), inV(), dedupe(), count()), h);
      toArray(traversal(V(), inE('E'), has('w', 1), outV(), dedupe(), count()), h);
    }

    expect(flatEdgeCountsForTest()).toBe(before + 1);
  });
});
