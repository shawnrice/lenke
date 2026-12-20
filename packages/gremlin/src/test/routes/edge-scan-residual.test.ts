// Item 3570: `scanValuesResidual` hands the EDGE scan (`E()[.hasLabel(L)].values(k)`) to the residual fusion, so a
// trailing `dedup` / `order…limit` / `fold` / `count` / `tail` leaves the traverser pipeline. A single bare
// `sum`/`mean`/`min`/`max` is LEFT to `edgeSourceReduce` (item 3511), the exact one-pass fold later in `run`. ORACLE: the
// same traversal with an `identity()` after `E()`, which no scan admits, compared ORDERED as JSON. The fixture has edges
// missing the key, a stored null, a second label, repeated values, and edges inserted out of id order.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeScanResidualsForTest } from '../../executor/routes/node-values.js';
import {
  count,
  dedupe,
  E,
  fold,
  hasLabel,
  identity,
  limit,
  max,
  mean,
  Order,
  order,
  sum,
  tail,
  toArray,
  traversal,
  values,
} from '../../index.js';

const weightOf = (e: number): unknown => {
  if (e % 7 === 0) {
    return undefined;
  }

  return e % 13 === 0 ? null : (e * 5) % 9;
};

const g = new Graph();

for (let i = 0; i < 15; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
}

for (let e = 79; e >= 0; e -= 1) {
  const w = weightOf(e);

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e % 15}`)!,
    to: g.getVertexById(`v${(e * 4) % 15}`)!,
    labels: [e % 3 === 0 ? 'F' : 'E'],
    properties: w === undefined ? {} : { w },
  });
}

const json = (t: ReturnType<typeof traversal>): string => JSON.stringify(toArray(t, g));
const after = (o: boolean) => (o ? [identity()] : []);

describe('the edge scan reaches the residual fusion (item 3570)', () => {
  for (const [name, mk, routed] of [
    ['dedup', (o: boolean) => traversal(E(), ...after(o), values('w'), dedupe()), true],
    [
      'order limit',
      (o: boolean) => traversal(E(), ...after(o), values('w'), order(), limit(5)),
      true,
    ],
    [
      'order desc limit',
      (o: boolean) => traversal(E(), ...after(o), values('w'), order().by(Order.desc), limit(4)),
      true,
    ],
    ['fold', (o: boolean) => traversal(E(), ...after(o), values('w'), fold()), true],
    ['tail', (o: boolean) => traversal(E(), ...after(o), values('w'), tail(3)), true],
    [
      'labelled dedup',
      (o: boolean) => traversal(E(), ...after(o), hasLabel('E'), values('w'), dedupe()),
      true,
    ],
    [
      'sum (left to the fold)',
      (o: boolean) => traversal(E(), ...after(o), values('w'), sum()),
      false,
    ],
    [
      'mean (left to the fold)',
      (o: boolean) => traversal(E(), ...after(o), values('w'), mean()),
      false,
    ],
    [
      'max (left to the fold)',
      (o: boolean) => traversal(E(), ...after(o), values('w'), max()),
      false,
    ],
    ['count', (o: boolean) => traversal(E(), ...after(o), values('w'), count()), undefined],
  ] as const) {
    test(name, () => {
      const expected = json(mk(true));
      const before = edgeScanResidualsForTest();

      expect(json(mk(false))).toBe(expected);

      if (routed !== undefined) {
        expect(edgeScanResidualsForTest() - before).toBe(routed ? 1 : 0);
      }
    });
  }
});
