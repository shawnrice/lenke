/**
 * Item 3487: a start-gated chain count of THREE or more vertex hops rides item 3292's dense walk (`gatedWalkCount`).
 * ANSWERS against an oracle with an `identity()` after the start gate (not a gate and not a hop, so every walk rung
 * declines and the generic pipeline answers). The ROUTE is pinned through `gatedWalkCount` itself: the route choice is
 * answer-equivalent, so only a direct call can tell three hops from two ([[perf-gate-needs-its-own-test]]). The fixture
 * has dead ends, a self-loop, parallel edges and a second label.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { denseWeights } from '../../executor/routes/dense-weights.js';
import { gatedWalkCount } from '../../executor/routes/gated-walk-count.js';
import {
  V,
  both,
  count,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  lt,
  out,
  repeat,
  toArray,
  traversal,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 30; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { k: i % 5 } });
}

let e = 0;
const edge = (a: number, b: number, label: string): void => {
  e += 1;
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${a}`)!,
    to: g.getVertexById(`v${b}`)!,
    labels: [label],
    properties: {},
  });
};

// v24..v29 have no out-edges.
for (let i = 0; i < 24; i += 1) {
  edge(i, (i * 7 + 3) % 30, 'E');
  edge(i, (i * 5 + 1) % 30, i % 4 === 0 ? 'F' : 'E');
}

edge(3, 3, 'E');
edge(5, 9, 'E');
edge(5, 9, 'E');

type Mk = (o: boolean) => ReturnType<typeof traversal>;
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'hasLabel(Q).has(k, lt(3)).out().out().out().count()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        has('k', lt(3)),
        ...gap(o),
        out('E'),
        out('E'),
        out('E'),
        count(),
      ),
  ],
  [
    'has(k, 2).repeat(out()).times(3).count()',
    (o) => traversal(V(), has('k', 2), ...gap(o), repeat(traversal(out('E'))).times(3), count()),
  ],
  [
    'has(k, gt(1)).out().in().both().out().count()',
    (o) =>
      traversal(V(), has('k', gt(1)), ...gap(o), out('E'), in_('E'), both('E'), out('E'), count()),
  ],
];

describe('a start-gated chain count of three or more hops on the dense walk (item 3487)', () => {
  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const want = toArray(mk(true), g);

      expect(want[0]).toBeGreaterThan(0);
      expect(toArray(mk(false), g)).toEqual(want);
    });
  }

  test('the route: gated three hops are taken; two hops and an ungated chain are not', () => {
    const three = traversal(V(), has('k', lt(3)), out('E'), out('E'), out('E'), count());
    const two = traversal(V(), has('k', lt(3)), out('E'), out('E'), count());

    expect(gatedWalkCount(three, g, denseWeights)).toEqual(toArray(three, g));
    expect(gatedWalkCount(two, g, denseWeights)).toBeUndefined();
    // An UNGATED chain keeps its own dense recurrence: item 3487 admits a start GATE, not every chain.
    expect(
      gatedWalkCount(traversal(V(), out('E'), out('E'), out('E'), count()), g, denseWeights),
    ).toBeUndefined();
  });
});

describe('item 3510: a `both` chain from a labelled start, or of three or more hops, on the dense walk', () => {
  test('the ROUTE: labelled two-hop and unlabelled three-hop both chains are taken; an unlabelled two-hop is not', () => {
    const labelled = traversal(V(), hasLabel('Q'), both('E'), both('E'), count());
    const three = traversal(V(), both('E'), out('E'), both('E'), count());
    const unlabelled = traversal(V(), both('E'), both('E'), count());

    expect(gatedWalkCount(labelled, g, denseWeights)).toEqual(
      toArray(traversal(V(), hasLabel('Q'), both('E'), both('E'), identity(), count()), g),
    );
    expect(gatedWalkCount(three, g, denseWeights)).toEqual(
      toArray(traversal(V(), both('E'), out('E'), both('E'), identity(), count()), g),
    );
    expect(gatedWalkCount(unlabelled, g, denseWeights)).toBeUndefined();
    expect(toArray(labelled, g)[0]).toBeGreaterThan(0);
  });
});
