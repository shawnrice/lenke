import { describe, expect, test } from 'bun:test';

/**
 * Item 2995: `V()[.hasLabel(L)].local(<hop>.range(a, b)).count()` as Σ clamp(degree − a, 0, b − a). ORACLE:
 * `identity()` before `count()`, which the rung refuses.
 */
import { Graph } from '@lenke/core';

import { normalizePlanForRun } from '../../executor/index.js';
import { localRangeCount } from '../../executor/order/local-range-count.js';
import {
  Scope,
  V,
  both,
  count,
  hasLabel,
  identity,
  in_ as inV,
  limit,
  local,
  out,
  range,
  toArray,
  traversal,
} from '../../index.js';

const build = (twoType: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  // Degrees 0 to 4 or so: some below every slice start, some above every slice end.
  for (let i = 0; i < 20; i += 1) {
    for (let d = 0; d < i % 5; d += 1) {
      edge(i, (i * 7 + 3 + d * 5) % 20, d % 2 === 0 ? ['E'] : ['F']);
    }
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  if (twoType) {
    edge(10, 14, ['E', 'F']);
  }

  return g;
};

type Hop = ReturnType<typeof out>;

const hops: [string, () => Hop][] = [
  ['out(E)', () => out('E')],
  ['in(E)', () => inV('E')],
  ['both(E)', () => both('E')],
  ['out()', () => out()],
  ['both()', () => both()],
];
const slices: [string, () => ReturnType<typeof limit>][] = [
  ['limit(0)', () => limit(0)],
  ['limit(1)', () => limit(1)],
  ['limit(2)', () => limit(2)],
  ['limit(3)', () => limit(3)],
  ['range(1, 3)', () => range(1, 3)],
  ['range(2, -1)', () => range(2, -1)],
  ['range(9, 12)', () => range(9, 12)],
];

for (const twoType of [false, true]) {
  describe(`local(<hop>.range).count() (item 2995), ${twoType ? 'WITH' : 'without'} a two-type edge`, () => {
    const g = build(twoType);

    for (const [hname, hop] of hops) {
      for (const [sname, slice] of slices) {
        for (const [start, head] of [
          ['V()', []],
          ['V().hasLabel(Q)', [hasLabel('Q')]],
        ] as const) {
          test(`${start}.local(${hname}.${sname}).count()`, () => {
            expect(
              toArray(traversal(V(), ...head, local(traversal(hop(), slice())), count()), g),
            ).toEqual(
              toArray(
                traversal(V(), ...head, local(traversal(hop(), slice())), identity(), count()),
                g,
              ),
            );
          });
        }
      }
    }
  });
}

describe('the rung itself (item 2995)', () => {
  const g = build(false);
  const ask = (t: ReturnType<typeof traversal>) => localRangeCount(normalizePlanForRun(t), g);

  test('takes a bare hop and a global slice; refuses a local slice and a longer body', () => {
    expect(ask(traversal(V(), local(traversal(out('E'), limit(2))), count()))).toBeDefined();
    expect(
      ask(traversal(V(), local(traversal(out('E'), limit(Scope.local, 2))), count())),
    ).toBeUndefined();
    expect(
      ask(traversal(V(), local(traversal(out('E'), out('E'), limit(2))), count())),
    ).toBeUndefined();
  });

  test('not vacuous: the slice binds (some degrees exceed it, some fall short)', () => {
    const all = toArray(traversal(V(), out(), count()), g)[0] as number;
    const two = toArray(traversal(V(), local(traversal(out(), limit(2))), count()), g)[0] as number;

    expect(two).toBeGreaterThan(0);
    expect(two).toBeLessThan(all);
  });
});
