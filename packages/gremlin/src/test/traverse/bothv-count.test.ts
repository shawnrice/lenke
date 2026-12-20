/**
 * Item 3280: `<pure prefix ending on edges>.bothV().count()` is twice the edge count. ORACLE: an `identity()` before
 * the `count` (the split declines). The split's OWN value is compared, and the full run. The fixture has self-loops (a
 * loop's vertex is emitted twice), parallel edges, edge properties for filters, and vertices with no edges.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { bothVCountSplit } from '../../executor/order/skip-count.js';
import {
  E,
  V,
  bothE,
  bothV,
  count,
  gt,
  has,
  hasLabel,
  identity,
  inE,
  out,
  outE,
  path,
  toArray,
  traversal,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const edge = (a: number, b: number, w: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels: ['E'],
      properties: { w },
    });
  };

  for (let i = 0; i < 20; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      edge(i, (i * 7 + j * 3 + 1) % 20, i % 5);
    }
  }

  edge(4, 4, 9);
  edge(6, 7, 1);
  edge(6, 7, 1);

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const tail = (o: boolean): never[] =>
  (o ? [bothV(), identity(), count()] : [bothV(), count()]) as never[];

const SHAPES: [string, Mk][] = [
  ['outE', (o) => t(V(), outE('E'), ...tail(o))],
  ['inE after a hop', (o) => t(V(), out('E'), inE('E'), ...tail(o))],
  ['bothE (a loop twice per side)', (o) => t(V(), hasLabel('Q'), bothE('E'), ...tail(o))],
  ['an edge filter', (o) => t(V(), outE('E'), has('w', gt(2)), ...tail(o))],
];

describe('bothV().count() over an edge frontier is twice the edge count (item 3280)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const want = toArray(mk(true), g);

      expect(bothVCountSplit(mk(false), run, g)).toEqual(want);
      expect(bothVCountSplit(mk(true), run, g)).toBeUndefined();
      expect(toArray(mk(false), g)).toEqual(want);
    });
  }

  test('declines a VERTEX frontier (bothV raises there, and still does)', () => {
    for (const plan of [
      t(V(), bothV(), count()),
      t(V(), outE('E'), out('E'), bothV(), count()),
      // A VALID vertex frontier: its prefix counts fine, so only the edge-step check stops a number replacing the raise.
      t(V(), out('E'), bothV(), count()),
    ]) {
      expect(bothVCountSplit(plan, run, g)).toBeUndefined();
      expect(() => toArray(plan, g)).toThrow();
    }
  });

  test('declines: an E() start (no edge STEP anchors the frontier; conservative), a path reader', () => {
    for (const plan of [t(E(), bothV(), count()), t(V(), outE('E'), bothV(), path(), count())]) {
      expect(bothVCountSplit(plan, run, g)).toBeUndefined();
    }
  });
});
