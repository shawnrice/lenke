/**
 * Item 3534: the bounded top-k heaps overwrite their ROOT in place instead of allocating a fresh entry per replacement
 * (`topKProjectedWalk`, `streamTopByKey`, `streamTopByBys`, `weightedProjectedTopK`). The fixture's keys ASCEND with
 * arrival and the pages DESCEND, so the root is replaced on nearly every element, and the keys repeat, so the arrival
 * tiebreak (`at`) decides which tied rows make the page. ORACLE: an `identity()` before the window, so the order sorts in
 * full and the window is applied after. Pages are compared IN ORDER.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { Order, V, identity, limit, order, out, toArray, traversal, values } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 300; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: ['P'],
      // `neg` DESCENDS with arrival, so an ASCENDING `order().by(neg)` (no direction of its own) replaces its root too.
      properties: { k: Math.floor(i / 4), neg: -Math.floor(i / 4), n: i % 5, id2: i },
    });
  }

  for (let i = 0; i < 300; i += 1) {
    g.addEdge({
      id: `e${i}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + 3) % 300}`)!,
      labels: ['E'],
      properties: {},
    });
  }

  return g;
};

const g = build();
const json = (t: ReturnType<typeof traversal>): string => JSON.stringify(toArray(t, g));
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, (o: boolean, n: number) => ReturnType<typeof traversal>][] = [
  [
    'values(k).order(desc) (topKProjectedWalk)',
    (o, n) => traversal(V(), values('k'), order().by(Order.desc), ...gap(o), limit(n)),
  ],
  [
    'order().by(k, desc).values(id2) (one by)',
    (o, n) => traversal(V(), order().by('k', Order.desc), ...gap(o), limit(n), values('id2')),
  ],
  [
    'order().by(neg).values(id2) (one directionless by: streamTopByKey)',
    (o, n) => traversal(V(), order().by('neg'), ...gap(o), limit(n), values('id2')),
  ],
  [
    'order().by(k, desc).by(n).values(id2) (two bys)',
    (o, n) =>
      traversal(V(), order().by('k', Order.desc).by('n'), ...gap(o), limit(n), values('id2')),
  ],
  [
    'out().values(k).order(desc) (weighted hop page)',
    (o, n) => traversal(V(), out('E'), values('k'), order().by(Order.desc), ...gap(o), limit(n)),
  ],
];

describe('top-k heaps overwrite their root in place (item 3534)', () => {
  for (const [name, mk] of SHAPES) {
    for (const n of [1, 3, 7, 40]) {
      test(`${name}, limit ${n}`, () => {
        expect(json(mk(false, n))).toBe(json(mk(true, n)));
      });
    }
  }

  test('not vacuous: ties exist inside a page, so the arrival order is observable', () => {
    const page = toArray(traversal(V(), order().by('k', Order.desc), limit(8), values('k')), g);

    expect(new Set(page).size).toBeLessThan(page.length);
  });
});
