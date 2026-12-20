// Item 3554: the edge-predicate walk (`edgeFilteredHopValues`) also takes an UNFILTERED edge-valued projection,
// `V().outE(T).values(k)` (and `inE`), so a trailing order / limit / fold rides `fusedProjectedResidual` instead of
// the traverser pipeline. ORACLE: the same traversal with an `identity()` inserted (fusion broken), compared ORDERED as
// JSON (Gremlin streams are ordered against the Rust engine). The fixture has ties on `w`, a self-loop, a second
// edge type, edges missing `w`, and edges added out of target order.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { unfilteredEdgeWalksForTest } from '../../executor/traverse/edge-filtered-hop-values.js';
import {
  count,
  dedupe,
  fold,
  id,
  identity,
  inE,
  inV,
  limit,
  Order,
  order,
  outE,
  range,
  sum,
  toArray,
  traversal,
  V,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i } });
  }

  for (let e = 0; e < 160; e += 1) {
    const i = (e * 7) % 40;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${e % 9 === 0 ? i : (i * 3 + 1 + Math.floor(e / 40)) % 40}`)!,
      labels: [e % 5 === 0 ? 'F' : 'E'],
      properties: e % 13 === 4 ? {} : { w: (e * 3) % 7 },
    });
  }

  return g;
};

const g = build();
const json = (t: ReturnType<typeof traversal>): string =>
  JSON.stringify(toArray(t, g), (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v));

const CASES: [string, ReturnType<typeof traversal>, ReturnType<typeof traversal>][] = [
  [
    'outE(E).values(w).order().by(desc).limit(5)',
    traversal(V(), outE('E'), values('w'), order().by(Order.desc), limit(5)),
    traversal(V(), outE('E'), identity(), values('w'), order().by(Order.desc), limit(5)),
  ],
  [
    'outE(E).values(w).order().limit(7)',
    traversal(V(), outE('E'), values('w'), order(), limit(7)),
    traversal(V(), outE('E'), identity(), values('w'), order(), limit(7)),
  ],
  [
    'inE(F).values(w).order().by(desc).range(2, 6)',
    traversal(V(), inE('F'), values('w'), order().by(Order.desc), range(2, 6)),
    traversal(V(), inE('F'), identity(), values('w'), order().by(Order.desc), range(2, 6)),
  ],
  [
    'outE(E).values(w).fold()',
    traversal(V(), outE('E'), values('w'), fold()),
    traversal(V(), outE('E'), identity(), values('w'), fold()),
  ],
  [
    'outE(E).id().order().by(desc).limit(4)',
    traversal(V(), outE('E'), id(), order().by(Order.desc), limit(4)),
    traversal(V(), outE('E'), identity(), id(), order().by(Order.desc), limit(4)),
  ],
  [
    'outE(E).values(w).dedupe().count()',
    traversal(V(), outE('E'), values('w'), dedupe(), count()),
    traversal(V(), outE('E'), identity(), values('w'), dedupe(), count()),
  ],
  [
    'outE(E).values(w).sum() (edgeSourceReduce keeps it)',
    traversal(V(), outE('E'), values('w'), sum()),
    traversal(V(), outE('E'), identity(), values('w'), sum()),
  ],
  [
    'outE(E).inV().values(n).order().limit(5) (hopValuesShortcut keeps it)',
    traversal(V(), outE('E'), inV(), values('n'), order(), limit(5)),
    traversal(V(), outE('E'), identity(), inV(), values('n'), order(), limit(5)),
  ],
];

describe('an unfiltered edge-valued walk (item 3554)', () => {
  for (const [name, fused, oracle] of CASES) {
    test(name, () => {
      expect(json(fused)).toBe(json(oracle));
    });
  }

  test('THE ROUTE: the edge-valued spellings take the walk; `sum` and the inV page keep their own routes', () => {
    const ran = (t: ReturnType<typeof traversal>): number => {
      const before = unfilteredEdgeWalksForTest();

      json(t);

      return unfilteredEdgeWalksForTest() - before;
    };

    expect(ran(CASES[0][1])).toBe(1);
    expect(ran(CASES[2][1])).toBe(1);
    expect(ran(CASES[6][1])).toBe(0);
    expect(ran(CASES[7][1])).toBe(0);
  });
});
