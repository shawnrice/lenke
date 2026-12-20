// Item 3680: item 3632's vertex order page also takes a DEGREE `by` — `out|in|both(labels).count()` — which `evalBy`
// answers from the adjacency buckets (item 2988), under item 2987's soundness gate (`vertexDegreeOf`: one named type,
// or no edge carrying two). ORACLE: an `identity()` before the `order`, which the page refuses, so the generic capped
// `orderStep` runs. The fixture has heavily tied degrees (the arrival tie-break decides), a self-loop, two edge types,
// vertices without the read key, and a vertex labelled late (the label index's order is not the id order). A second
// graph carries a TWO-type edge, where an unlabelled degree must decline and still answer correctly.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { vertexOrderPageRunsForTest } from '../../executor/order/vertex-order-page.js';
import {
  Order,
  V,
  both,
  count,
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

const build = (twoTypeEdge: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    const properties: Record<string, unknown> = { k: i % 3 };

    if (i % 7 !== 2) {
      properties.n = (i * 37) % 17;
    }

    g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  g.setVertexLabels(g.getVertexById('v1')!, ['P', 'Q']);

  for (let e = 0; e < 150; e += 1) {
    const from = (e * 7) % 60;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${e === 9 ? from : (e * 13 + 5) % 60}`)!,
      labels: twoTypeEdge && e === 4 ? ['E', 'F'] : [e % 4 === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

type Step = Parameters<typeof traversal>[number];

const STARTS: [string, Step[]][] = [
  ['V()', []],
  ['hasLabel(Q)', [hasLabel('Q')]],
];

const ORDERS: [string, () => Step][] = [
  ['by(out(E).count(), desc)', () => order().by(traversal(out('E'), count()), Order.desc)],
  ['by(in(E).count())', () => order().by(traversal(inV('E'), count()))],
  ['by(both(E).count(), desc)', () => order().by(traversal(both('E'), count()), Order.desc)],
  ['by(out().count(), desc)', () => order().by(traversal(out(), count()), Order.desc)],
  [
    'by(k).by(out(F).count(), desc)',
    () =>
      order()
        .by('k')
        .by(traversal(out('F'), count()), Order.desc),
  ],
];

const PAGES = [0, 1, 5, 200];

describe('the vertex order page by a degree (item 3680)', () => {
  const g = build(false);

  for (const [sn, start] of STARTS) {
    for (const [on, ord] of ORDERS) {
      for (const n of PAGES) {
        test(`${sn}.order().${on}.limit(${n}).values(n)`, () => {
          const expected = JSON.stringify(
            toArray(traversal(V(), ...start, identity(), ord(), limit(n), values('n')), g),
          );
          const before = vertexOrderPageRunsForTest();

          for (let rep = 0; rep < 3; rep += 1) {
            expect(
              JSON.stringify(toArray(traversal(V(), ...start, ord(), limit(n), values('n')), g)),
            ).toBe(expected);
          }

          expect(vertexOrderPageRunsForTest() - before).toBe(3);
        });
      }
    }
  }

  test('a two-type edge: an unlabelled degree declines, a one-type degree still pages, both answer correctly', () => {
    const g2 = build(true);
    const unlabelled = () => order().by(traversal(out(), count()), Order.desc);
    const typed = () => order().by(traversal(out('E'), count()), Order.desc);

    for (const [ord, pages] of [
      [unlabelled, 0],
      [typed, 1],
    ] as const) {
      const expected = JSON.stringify(
        toArray(traversal(V(), identity(), ord(), limit(7), values('n')), g2),
      );
      const before = vertexOrderPageRunsForTest();

      expect(JSON.stringify(toArray(traversal(V(), ord(), limit(7), values('n')), g2))).toBe(
        expected,
      );
      expect(vertexOrderPageRunsForTest() - before).toBe(pages);
    }
  });
});
