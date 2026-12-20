// Item 3565: the edge-values walk admits the bare three-step `V().outE(T).<step>` (its length guard was `< 4`). ORACLE: the
// same traversal with an `identity()` after `V()`, which the rung does not admit, compared ORDERED as JSON (an edge is
// written as its id). Each query runs three times so the first-ask bucket walk and the second-ask flat arm are both
// checked. The route test reads `unfilteredEdgeWalksForTest`; `count()` keeps its own closed-form route.
import { describe, expect, test } from 'bun:test';

import { Edge, Graph } from '@lenke/core';

import { unfilteredEdgeWalksForTest } from '../../executor/traverse/edge-filtered-hop-values.js';
import { count, has, id, identity, inE, outE, toArray, traversal, V, values } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 30; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i } });
}

for (let e = 0; e < 120; e += 1) {
  const from = (e * 7) % 30;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${e % 11 === 0 ? from : (e * 13 + 5) % 30}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: e % 6 === 0 ? {} : { w: (e * 37) % 9 },
  });
}

const json = (t: ReturnType<typeof traversal>): string =>
  JSON.stringify(toArray(t, g), (_k, v: unknown) => (v instanceof Edge ? `edge:${v.id}` : v));
const lead = (o: boolean) => (o ? [identity()] : []);

describe('the bare three-step edge walk (item 3565)', () => {
  for (const [name, mk] of [
    ['outE values', (o: boolean) => traversal(V(), ...lead(o), outE('E'), values('w'))],
    ['inE values', (o: boolean) => traversal(V(), ...lead(o), inE('E'), values('w'))],
    ['outE id', (o: boolean) => traversal(V(), ...lead(o), outE('E'), id())],
    ['outE has (edges)', (o: boolean) => traversal(V(), ...lead(o), outE('E'), has('w', 4))],
    ['outE count', (o: boolean) => traversal(V(), ...lead(o), outE('E'), count())],
    // Item 3566: the bare two-step edge stream.
    ['outE (edges)', (o: boolean) => traversal(V(), ...lead(o), outE('E'))],
    ['inE (edges)', (o: boolean) => traversal(V(), ...lead(o), inE('E'))],
  ] as const) {
    test(name, () => {
      const expected = json(mk(true));

      for (let rep = 0; rep < 3; rep += 1) {
        expect(json(mk(false))).toBe(expected);
      }
    });
  }

  test('the two-step edge stream takes the walk (item 3566)', () => {
    const before = unfilteredEdgeWalksForTest();

    toArray(traversal(V(), outE('E')), g);
    expect(unfilteredEdgeWalksForTest()).toBe(before + 1);
  });

  test('the three-step values plan takes the walk', () => {
    const before = unfilteredEdgeWalksForTest();

    toArray(traversal(V(), outE('E'), values('w')), g);
    expect(unfilteredEdgeWalksForTest()).toBe(before + 1);
  });
});
