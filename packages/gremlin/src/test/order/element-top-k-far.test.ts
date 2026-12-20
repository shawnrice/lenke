// Item 3622: the element top-k page (`fusableProjectedElementTopK`, item 3568) admits a far-end tail — `inV()` /
// `outV()`, optionally then one `values(j)` — over a walk with a cursor. ORACLE: an `identity()` after the edge hop,
// which no walk rung admits, so `orderStep` pages the traverser stream. Each query runs THREE times (the first ask, the
// flat array's build, the cached cursor). The fixture has many tied `w` values, far vertices missing `n`, a self-loop
// and two edge types.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  hasLabel,
  identity,
  inV,
  limit,
  order,
  Order,
  outE,
  outV,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 40; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 7 === 0 ? {} : { n: i },
  });
}

for (let e = 0; e < 160; e += 1) {
  const from = e % 40;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${e === 11 ? from : (e * 7 + 3) % 40}`)!,
    labels: [e % 5 === 0 ? 'F' : 'E'],
    properties: e % 9 === 0 ? {} : { w: e % 4 },
  });
}

type Step = Parameters<typeof traversal>[number];

const json = (rows: unknown[]): string =>
  JSON.stringify(rows, (_k, v: unknown) =>
    v !== null && typeof v === 'object' && 'id' in v ? v.id : v,
  );

const CASES: [string, Step[], Step[]][] = [
  [
    'outE(E).order().by(w, desc).limit(5).inV().values(n)',
    [],
    [order().by('w', Order.desc), limit(5), inV(), values('n')],
  ],
  [
    'outE(E).order().by(w).limit(7).outV().values(n)',
    [],
    [order().by('w'), limit(7), outV(), values('n')],
  ],
  [
    'outE(E).order().by(w, desc).limit(4).inV()',
    [],
    [order().by('w', Order.desc), limit(4), inV()],
  ],
  [
    'hasLabel(Q).outE(E).order().by(w, desc).limit(5).inV().values(n)',
    [hasLabel('Q')],
    [order().by('w', Order.desc), limit(5), inV(), values('n')],
  ],
  // A page large enough to hold far vertices WITHOUT `n` (every seventh vertex): `values(n)` drops them.
  [
    'outE(E).order().by(w).limit(40).inV().values(n)',
    [],
    [order().by('w'), limit(40), inV(), values('n')],
  ],
  [
    'hasLabel(Q).outE(E).order().by(w).limit(3).outV()',
    [hasLabel('Q')],
    [order().by('w'), limit(3), outV()],
  ],
];

describe('the element top-k page with a far-end tail (item 3622)', () => {
  for (const [name, start, tail] of CASES) {
    test(name, () => {
      const expected = json(toArray(traversal(V(), ...start, outE('E'), identity(), ...tail), g));

      for (let rep = 0; rep < 3; rep += 1) {
        expect(json(toArray(traversal(V(), ...start, outE('E'), ...tail), g))).toBe(expected);
      }
    });
  }
});
