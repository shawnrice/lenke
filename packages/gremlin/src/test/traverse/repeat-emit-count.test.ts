import { describe, expect, test } from 'bun:test';

/**
 * Item 2994: `V()[.hasLabel(L)].repeat(<one hop>).times(k).emit().count()` from per-length walk totals. ORACLE:
 * `identity()` before `count()`, which the rung refuses.
 */
import { Graph } from '@lenke/core';

import { normalizePlanForRun } from '../../executor/index.js';
import { repeatEmitCount } from '../../executor/traverse/repeat-emit-count.js';
import {
  V,
  both,
  count,
  has,
  hasLabel,
  identity,
  in_ as inV,
  out,
  repeat,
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

  // Uneven: some vertices have no E out-edge, so walks die out at different depths.
  for (let i = 0; i < 20; i += 1) {
    if (i % 4 !== 0) {
      edge(i, (i * 7 + 3) % 20, ['E']);
    }

    if (i % 3 === 1) {
      edge(i, (i * i + 5) % 20, i % 2 === 0 ? ['F'] : ['E']);
    }
  }

  edge(5, 5, ['E']);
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
  ['out(F)', () => out('F')],
  ['out()', () => out()],
];

for (const twoType of [false, true]) {
  describe(`repeat(<hop>).times(k).emit().count() (item 2994), ${twoType ? 'WITH' : 'without'} a two-type edge`, () => {
    const g = build(twoType);

    for (const [name, hop] of hops) {
      for (const k of [1, 2, 3, 4]) {
        for (const [sname, start] of [
          ['V()', []],
          ['V().hasLabel(Q)', [hasLabel('Q')]],
        ] as const) {
          test(`${sname}.repeat(${name}).times(${k}).emit().count()`, () => {
            const rep = () => repeat(traversal(hop())).times(k).emit();

            expect(toArray(traversal(V(), ...start, rep(), count()), g)).toEqual(
              toArray(traversal(V(), ...start, rep(), identity(), count()), g),
            );
          });
        }
      }
    }
  });
}

describe('the forms the rung must leave alone (item 2994)', () => {
  const g = build(false);
  const pair = (rep: () => ReturnType<typeof repeat>) => [
    toArray(traversal(V(), rep(), count()), g),
    toArray(traversal(V(), rep(), identity(), count()), g),
  ];

  test('emitBefore, emit(<filter>), until: answers equal the general path', () => {
    for (const rep of [
      () =>
        repeat(traversal(out('E')))
          .times(2)
          .emitBefore(),
      () =>
        repeat(traversal(out('E')))
          .times(2)
          .emit(traversal(has('n'))),
      () =>
        repeat(traversal(out('E')))
          // Every vertex has `n`: the post-form until stops after one body pass (a label test can cycle forever).
          .until(traversal(has('n')))
          .emit(),
    ]) {
      const [fast, slow] = pair(rep);

      expect(fast).toEqual(slow);
    }
  });

  test('the rung admits only the bare post-form emit with times', () => {
    const ask = (rep: ReturnType<typeof repeat>) =>
      repeatEmitCount(normalizePlanForRun(traversal(V(), rep, count())), g);

    expect(
      ask(
        repeat(traversal(out('E')))
          .times(2)
          .emit(),
      ),
    ).toBeDefined();
    expect(
      ask(
        repeat(traversal(out('E')))
          .times(2)
          .emitBefore(),
      ),
    ).toBeUndefined();
    expect(
      ask(
        repeat(traversal(out('E')))
          .times(2)
          .emit(traversal(has('n'))),
      ),
    ).toBeUndefined();
    expect(
      ask(
        repeat(traversal(out('E'), out('E')))
          .times(2)
          .emit(),
      ),
    ).toBeUndefined();
  });

  test('not vacuous: emitting every level counts more than the last level alone', () => {
    const emitted = toArray(
      traversal(
        V(),
        repeat(traversal(out('E')))
          .times(3)
          .emit(),
        count(),
      ),
      g,
    )[0] as number;
    const last = toArray(
      traversal(V(), repeat(traversal(out('E'))).times(3), count()),
      g,
    )[0] as number;

    expect(last).toBeGreaterThan(0);
    expect(emitted).toBeGreaterThan(last);
  });
});
