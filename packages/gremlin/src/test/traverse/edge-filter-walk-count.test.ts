/**
 * Item 3265: `<vertex hops>.outE|inE|bothE(T).has(…)….[inV|outV|otherV].count()` as walk weights times each reached
 * vertex's passing adjacent edges, tallied in one edge scan. ORACLE: an `identity()` after the hops (no route takes
 * it), compared with the ROUTE's own value (item 3258's rule). The fixture has self-loops (two `bothE` results), a
 * parallel pair, an edge carrying BOTH labels `E` and `F` (one result under `outE('E', 'F')`), an `F`-only edge,
 * missing and null `w`, and a string `w`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { denseWeights } from '../../executor/branch/degree-where-count.js';
import { edgeFilterWalkCount } from '../../executor/traverse/edge-filter-walk-count.js';
import {
  V,
  bothE,
  count,
  gt,
  has,
  hasLabel,
  identity,
  inE,
  inV,
  lt,
  neq,
  out,
  outE,
  outV,
  otherV,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 4 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  let e = 0;
  const edge = (
    a: number,
    b: number,
    labels: string[],
    properties: Record<string, unknown>,
  ): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties,
    });
  };

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      const w = (i * 7 + j * 3) % 11;

      edge(i, (i * 7 + j * 11 + 1) % 30, ['E'], i % 5 === 0 ? {} : { w: i % 9 === 0 ? null : w });
    }
  }

  edge(3, 3, ['E'], { w: 9 });
  edge(6, 6, ['E'], { w: 1 });
  edge(5, 9, ['E'], { w: 8 });
  edge(5, 9, ['E'], { w: 8 });
  edge(7, 2, ['E', 'F'], { w: 10 });
  edge(8, 2, ['F'], { w: 10 });
  edge(10, 4, ['E'], { w: 'x' });

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().outE(E).has(w, gt(3)).count() (an UNLABELED hop: no dense weights on this multi-label graph)',
    (o) => t(V(), out(), ...id(o), outE('E'), has('w', gt(3)), count()),
  ],
  [
    'out().outE().has(w, gt(3)).count()',
    (o) => t(V(), out('E'), ...id(o), outE('E'), has('w', gt(3)), count()),
  ],
  [
    'out().inE().has(w, lt(5)).outV().count()',
    (o) => t(V(), out('E'), ...id(o), inE('E'), has('w', lt(5)), outV(), count()),
  ],
  [
    'out().bothE().has(w, gt(0)).otherV().count() (self-loops twice)',
    (o) => t(V(), out('E'), ...id(o), bothE('E'), has('w', gt(0)), otherV(), count()),
  ],
  [
    'out().out().outE(E, F).has(w).count() (a two-label edge once)',
    (o) => t(V(), out('E'), out('E'), ...id(o), outE('E', 'F'), has('w'), count()),
  ],
  [
    'out().outE().has(w, neq(3)).count() (unlabeled; missing w passes neq)',
    (o) => t(V(), out('E'), ...id(o), outE(), has('w', neq(3)), count()),
  ],
  [
    'hasLabel(Q).out().outE().has(w, gt(2)).has(w, lt(9)).inV().count()',
    (o) =>
      t(
        V(),
        hasLabel('Q'),
        out('E'),
        ...id(o),
        outE('E'),
        has('w', gt(2)),
        has('w', lt(9)),
        inV(),
        count(),
      ),
  ],
];

describe('an edge filter after hops, walk-weighted (item 3265)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const want = toArray(mk(true), g);

      expect(edgeFilterWalkCount(mk(false), g, denseWeights)).toEqual(want);
      expect(edgeFilterWalkCount(mk(true), g, denseWeights)).toBeUndefined();
      expect(toArray(mk(false), g)).toEqual(want);
    });
  }

  test('not vacuous: the filter drops some edges, and bothE counts a self-loop twice', () => {
    const all = toArray(t(V(), out('E'), outE('E'), count()), g);
    const kept = toArray(t(V(), out('E'), outE('E'), has('w', gt(3)), count()), g);

    expect(kept).not.toEqual(all);
    expect(toArray(t(V(), hasLabel('Q'), bothE('E'), has('w', gt(8)), count()), g)).toEqual(
      toArray(t(V(), hasLabel('Q'), identity(), bothE('E'), has('w', gt(8)), count()), g),
    );
  });

  test('declines: zero hops (its own rung), a non-has tail, no count', () => {
    for (const plan of [
      t(V(), outE('E'), has('w', gt(3)), count()),
      t(V(), out('E'), outE('E'), values('w'), count()),
      t(V(), out('E'), outE('E'), has('w', gt(3))),
    ]) {
      expect(edgeFilterWalkCount(plan, g, denseWeights)).toBeUndefined();
    }
  });
});
