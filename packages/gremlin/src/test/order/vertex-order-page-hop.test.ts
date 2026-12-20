// Item 3681: item 3632's vertex order page also takes one bare vertex hop between the page and the read —
// `….order().by(…).limit(k).out|in|both([labels]).values(j)` — walking each kept vertex's adjacency with the generic
// hop's own `adjacentEdges` and `otherEndpoint`. ORACLE: an `identity()` before the `order`, which the page refuses, so
// the generic capped `orderStep` and hop run. The fixture has tied sort keys (the arrival tie-break decides which
// vertices are kept), a self-loop (`both` meets it from each side), a TWO-type edge (an unlabelled hop must count it
// once), far ends without the read key, and kept vertices with no neighbour at all.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { vertexOrderPageRunsForTest } from '../../executor/order/vertex-order-page.js';
import {
  Order,
  V,
  both,
  hasLabel,
  identity,
  in_ as inV,
  limit,
  order,
  out,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 60; i += 1) {
  const properties: Record<string, unknown> = { k: i % 4 };

  if (i % 7 !== 2) {
    properties.n = (i * 37) % 17;
  }

  g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
}

for (let e = 0; e < 120; e += 1) {
  // Every fifth vertex has no out-edges, so some kept vertices hop to nothing.
  const from = (e * 7) % 60;

  if (from % 5 === 3) {
    continue;
  }

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${e === 9 ? from : (e * 13 + 5) % 60}`)!,
    labels: e === 4 ? ['E', 'F'] : [e % 4 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

type Step = Parameters<typeof traversal>[number];

const STARTS: [string, Step[]][] = [
  ['V()', []],
  ['hasLabel(Q)', [hasLabel('Q')]],
];

const ORDERS: [string, () => Step][] = [
  ['by(n, desc)', () => order().by('n', Order.desc)],
  ['by(k).by(n)', () => order().by('k').by('n')],
];

const HOPS: [string, () => Step][] = [
  ['out(E)', () => out('E')],
  ['in(E)', () => inV('E')],
  ['both(E)', () => both('E')],
  ['out()', () => out()],
  ['both()', () => both()],
];

const PAGES = [0, 1, 5, 200];

describe('the vertex order page with a hop before the read (item 3681)', () => {
  for (const [sn, start] of STARTS) {
    for (const [on, ord] of ORDERS) {
      for (const [hn, hop] of HOPS) {
        for (const n of PAGES) {
          test(`${sn}.order().${on}.limit(${n}).${hn}.values(n)`, () => {
            const expected = JSON.stringify(
              toArray(traversal(V(), ...start, identity(), ord(), limit(n), hop(), values('n')), g),
            );
            const before = vertexOrderPageRunsForTest();

            for (let rep = 0; rep < 3; rep += 1) {
              expect(
                JSON.stringify(
                  toArray(traversal(V(), ...start, ord(), limit(n), hop(), values('n')), g),
                ),
              ).toBe(expected);
            }

            expect(vertexOrderPageRunsForTest() - before).toBe(3);
          });
        }
      }
    }
  }

  test('declines two hops', () => {
    const before = vertexOrderPageRunsForTest();

    toArray(traversal(V(), order().by('n'), limit(3), out('E'), out('E'), values('n')), g);
    expect(vertexOrderPageRunsForTest()).toBe(before);
  });
});
