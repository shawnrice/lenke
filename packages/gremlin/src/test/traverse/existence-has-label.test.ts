/**
 * Item 3334: `hopThenHasExistence` takes `hasLabel(…)` on the far vertex beside `has(k, p)`, so `where(out(T).hasLabel(L))`,
 * `not(…)`, `filter(…)` and `optional(…).count()` keep the existence rungs (`vertexPasses` reads both kinds). ORACLE: an
 * `identity()` after the hop inside the sub-plan (the check declines it, so the pipeline answers). 30 random graphs with
 * vertices carrying one, two or no extra labels, self-loops and parallel edges. Each query runs TWICE: the second run
 * reaches the cached-CSR slot test.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { hopThenHasExistence } from '../../executor/routes/sub-plan-existence.js';
import {
  V,
  count,
  filter,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  not,
  optional,
  out,
  toArray,
  traversal,
  where,
} from '../../index.js';

const randomGraph = (seed: number): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 30; i += 1) {
    const labels = ['P'];

    if (rnd(3) === 0) {
      labels.push('Q');
    }

    if (rnd(4) === 0) {
      labels.push('R');
    }

    g.addVertex({ id: `v${i}`, labels, properties: { n: rnd(6) } });
  }

  for (let e = 0; e < 60; e += 1) {
    const from = rnd(30);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${rnd(7) === 0 ? from : rnd(30)}`)!,
      labels: [rnd(4) === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

type Inner = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const INNERS: [string, Inner][] = [
  ['out(E).hasLabel(Q)', (o) => traversal(out('E'), ...id(o), hasLabel('Q'))],
  ['in(E).hasLabel(Q, R)', (o) => traversal(in_('E'), ...id(o), hasLabel('Q', 'R'))],
  [
    'out(E).hasLabel(Q).has(n, gt(2))',
    (o) => traversal(out('E'), ...id(o), hasLabel('Q'), has('n', gt(2))),
  ],
  [
    'out().has(n, gt(1)).hasLabel(R)',
    (o) => traversal(out(), ...id(o), has('n', gt(1)), hasLabel('R')),
  ],
  [
    'out(E).hasLabel(Q).hasLabel(R)',
    (o) => traversal(out('E'), ...id(o), hasLabel('Q'), hasLabel('R')),
  ],
];

const OUTERS: [string, (inner: ReturnType<typeof traversal>) => ReturnType<typeof traversal>][] = [
  ['where', (i) => traversal(V(), hasLabel('P'), where(i), count())],
  ['not', (i) => traversal(V(), not(i), count())],
  ['filter', (i) => traversal(V(), hasLabel('Q'), filter(i), count())],
  ['optional.count', (i) => traversal(V(), hasLabel('Q'), optional(i), count())],
];

describe('the existence rungs read hasLabel on the far vertex (item 3334)', () => {
  const graphs = Array.from({ length: 30 }, (_, i) => randomGraph(i + 1));

  for (const [iname, inner] of INNERS) {
    test(`the check takes ${iname}, and declines it with an identity`, () => {
      expect(hopThenHasExistence(inner(false))).toBeDefined();
      expect(hopThenHasExistence(inner(true))).toBeUndefined();
    });

    for (const [oname, outer] of OUTERS) {
      test(`${oname}(${iname})`, () => {
        for (const [i, g] of graphs.entries()) {
          const want = toArray(outer(inner(true)), g);

          expect(toArray(outer(inner(false)), g), `seed ${i}`).toEqual(want);
          expect(toArray(outer(inner(false)), g), `seed ${i} warm`).toEqual(want);
        }
      });
    }
  }
});
