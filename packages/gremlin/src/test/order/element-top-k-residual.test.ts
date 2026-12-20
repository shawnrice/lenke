// Item 3568: a capped `order().by(k)` over a walk's ELEMENT stream, with an optional `id()` / `values(j)`, is a fused
// residual (`fusableProjectedElementTopK` / `elementTopKProjectedWalk`) fed from the walk's cursor a chunk at a time.
// ORACLE: the same traversal with an `identity()` after the walk's last step, which the walk does not admit, so the page
// runs on the traverser pipeline. Compared ORDERED as JSON (an element is written as its id). The fixture has more
// edges than one cursor chunk (4,096) so the chunk hand-off is crossed, keys with HEAVY ties (arrival order decides the
// page), edges missing the key, and a selective start label; each query runs three times so the first-ask walk and the
// second-ask flat cursor are both checked.
import { describe, expect, test } from 'bun:test';

import { Edge, Graph, Vertex } from '@lenke/core';

import { elementTopKRunsForTest } from '../../executor/aggregation.js';
import {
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

const g = new Graph();

for (let i = 0; i < 2000; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 11 === 0 ? {} : { n: i % 17 },
  });
}

for (let e = 0; e < 12000; e += 1) {
  const from = (e * 7) % 2000;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${(e * 13 + 5) % 2000}`)!,
    labels: [e % 5 === 0 ? 'F' : 'E'],
    properties: e % 9 === 0 ? { u: 1 } : { w: (e * 37) % 4, u: e % 3 },
  });
}

const json = (t: ReturnType<typeof traversal>): string =>
  JSON.stringify(toArray(t, g), (_k, v: unknown) =>
    v instanceof Edge || v instanceof Vertex ? `el:${String(v.id)}` : v,
  );
const tail = (o: boolean) => (o ? [identity()] : []);

describe('the element top-k residual (item 3568)', () => {
  for (const [name, mk] of [
    [
      'inE by(w) limit id',
      (o: boolean) => traversal(V(), inE('E'), ...tail(o), order().by('w'), limit(5), id()),
    ],
    [
      'outE by(w, desc) limit id',
      (o: boolean) =>
        traversal(V(), outE('E'), ...tail(o), order().by('w', Order.desc), limit(7), id()),
    ],
    [
      'outE by(w) limit values(u)',
      (o: boolean) => traversal(V(), outE('E'), ...tail(o), order().by('w'), limit(9), values('u')),
    ],
    [
      'outE by(u) limit (edges)',
      (o: boolean) => traversal(V(), outE('E'), ...tail(o), order().by('u'), limit(6)),
    ],
    [
      'a page larger than the ties',
      (o: boolean) =>
        traversal(V(), outE('E'), ...tail(o), order().by('w', Order.desc), limit(3000), id()),
    ],
    [
      'start label, edge has, move, by(n)',
      (o: boolean) =>
        traversal(
          V(),
          hasLabel('Q'),
          outE('E'),
          has('u', 1),
          inV(),
          ...tail(o),
          order().by('n'),
          limit(8),
          id(),
        ),
    ],
    [
      'values(w), which some kept edges lack',
      (o: boolean) =>
        traversal(
          V(),
          outE('E'),
          ...tail(o),
          order().by('u', Order.desc),
          limit(5000),
          values('w'),
        ),
    ],
  ] as const) {
    test(name, () => {
      const expected = json(mk(true));

      const before = elementTopKRunsForTest();

      for (let rep = 0; rep < 3; rep += 1) {
        expect(json(mk(false))).toBe(expected);
      }

      // Every spelling here is one the arm must take, once per run (the oracle, with `identity()`, never does).
      expect(elementTopKRunsForTest() - before).toBe(3);
    });
  }

  // The element gate (`ELEMENT_STEPS`) admits only a stream of ELEMENTS. A tail-less VALUE page answers the same either
  // way, since `orderStep` reads the same `evalBy`, and `id()` / `values()` after `values()` is rejected statically, so the
  // gate is pinned by its ROUTE: a value stream must not take the element arm (item 1016's rule for a perf guard).
  test('a VALUE stream keeps its own route, and raises on both spellings', () => {
    // `order().by('w')` over VALUES keys each by a property it cannot carry: TinkerPop raises (owner ruling
    // 2026-12-13, Q3). The element top-k must not take it, and both spellings must raise.
    const before = elementTopKRunsForTest();

    expect(() => json(traversal(V(), outE('E'), values('w'), order().by('w'), limit(3)))).toThrow(
      /can only be applied to a traverser that is an Element or a Map/,
    );
    expect(elementTopKRunsForTest()).toBe(before);
    expect(() =>
      json(traversal(V(), outE('E'), values('w'), identity(), order().by('w'), limit(3))),
    ).toThrow(/can only be applied to a traverser that is an Element or a Map/);
  });
});
