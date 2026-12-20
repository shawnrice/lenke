// Item 3670: a capped `order().by(k)` page over a BARE `E()` (`edgeOrderPage`), read off the edge map into item 3568's
// element top-k, with an optional `id()` / `values(j)` page or far-end `inV()` / `outV()` tail. ORACLE: an `identity()`
// after `E()`, which the rung declines, so `orderStep` pages the generic traverser stream. Each query runs THREE times.
// The fixture has many tied `w` values (tie order is the edge map's insertion order), edges and far vertices missing
// their key, a self-loop, two edge types, and a deleted-then-re-added edge (so map order differs from id order).
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeOrderPageRunsForTest } from '../../executor/order/edge-order-page.js';
import {
  E,
  has,
  id,
  identity,
  inV,
  limit,
  order,
  Order,
  outV,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 40; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['P'], properties: i % 7 === 0 ? {} : { n: i } });
}

const addEdge = (e: number): void => {
  const from = e % 40;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${e === 11 ? from : (e * 7 + 3) % 40}`)!,
    labels: [e % 5 === 0 ? 'F' : 'E'],
    properties: e % 9 === 0 ? {} : { w: e % 4 },
  });
};

for (let e = 0; e < 160; e += 1) {
  addEdge(e);
}

// `e2` (w = 2) moves to the END of the edge map, behind every other w = 2 edge.
g.removeEdge(g.getEdgeById('e2')!);
addEdge(2);

type Step = Parameters<typeof traversal>[number];

const json = (rows: unknown[]): string =>
  JSON.stringify(rows, (_k, v: unknown) =>
    v !== null && typeof v === 'object' && 'id' in v ? v.id : v,
  );

const CASES: [string, Step[]][] = [
  [
    'order().by(w, desc).limit(5).inV().values(n)',
    [order().by('w', Order.desc), limit(5), inV(), values('n')],
  ],
  ['order().by(w).limit(7).outV().values(n)', [order().by('w'), limit(7), outV(), values('n')]],
  ['order().by(w, desc).limit(4).inV()', [order().by('w', Order.desc), limit(4), inV()]],
  // A page large enough to hold far vertices WITHOUT `n` (every seventh vertex): `values(n)` drops them.
  ['order().by(w).limit(60).inV().values(n)', [order().by('w'), limit(60), inV(), values('n')]],
  // Ties across the whole w = 2 band, including the re-added `e2` at the map's end.
  ['order().by(w, desc).limit(80)', [order().by('w', Order.desc), limit(80)]],
  ['order().by(w).limit(9).id()', [order().by('w'), limit(9), id()]],
  ['order().by(w, desc).limit(6).values(w)', [order().by('w', Order.desc), limit(6), values('w')]],
];

describe('the bare E() order page (item 3670)', () => {
  for (const [name, tail] of CASES) {
    test(name, () => {
      const expected = json(toArray(traversal(E(), identity(), ...tail), g));
      const before = edgeOrderPageRunsForTest();

      for (let rep = 0; rep < 3; rep += 1) {
        expect(json(toArray(traversal(E(), ...tail), g))).toBe(expected);
      }

      // An edge-property page (`values(w)`) is answered by an earlier rung, so only the route-taking cases count.
      expect(edgeOrderPageRunsForTest() - before).toBe(name.endsWith('values(w)') ? 0 : 3);
    });
  }

  test('the re-added edge sorts last among its ties, as the generic scan has it', () => {
    const page = toArray(traversal(E(), order().by('w', Order.desc), limit(160), id()), g);
    const twos = page.filter(
      (x) => Number(String(x).slice(1)) % 4 === 2 && Number(String(x).slice(1)) % 9 !== 0,
    );

    expect(twos.at(-1)).toBe('e2');
  });

  test('declines a filtered or id-seeded source', () => {
    const before = edgeOrderPageRunsForTest();

    toArray(traversal(E(), has('w', 1), order().by('w'), limit(3), inV()), g);
    toArray(traversal(E('e1', 'e4'), order().by('w'), limit(1), inV()), g);
    expect(edgeOrderPageRunsForTest()).toBe(before);
  });
});
