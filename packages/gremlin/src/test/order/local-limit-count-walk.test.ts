/**
 * Item 3290: `<vertex hops>.local(<one hop>.limit(n)).count()` as Σ walks · min(n, degree). ORACLE: an `identity()`
 * after the hop inside `local` (the route declines it). The ROUTE's own value is compared, and the full run. Degrees run
 * 0..4 with parallel edges and a self-loop, so every cap from 0 to past the maximum is a different number; the second
 * graph carries a two-label edge, which sends an unlabeled hop to the per-vertex fallback and refuses a typed degree.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { denseWeights } from '../../executor/branch/degree-where-count.js';
import { localLimitCountWalk } from '../../executor/order/local-limit-count-walk.js';
import {
  V,
  both,
  count,
  hasLabel,
  identity,
  in_,
  limit,
  local,
  out,
  toArray,
  traversal,
} from '../../index.js';

const build = (multi: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 25; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const edge = (from: number, to: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: multi && e === 5 ? ['E', 'F'] : ['E'],
      properties: {},
    });
  };

  for (let i = 0; i < 25; i += 1) {
    for (let j = 0; j < i % 5; j += 1) {
      edge(i, (i * 7 + j * 3 + 1) % 25);
    }
  }

  edge(4, 4);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const t = traversal;

type Mk = (o: boolean, n: number) => ReturnType<typeof traversal>;

const body = (o: boolean, hop: ReturnType<typeof out>, n: number) =>
  local(t(hop, ...(o ? [identity()] : []), limit(n)));

const SHAPES: [string, Mk][] = [
  ['out().local(out().limit(n))', (o, n) => t(V(), out('E'), body(o, out('E'), n), count())],
  [
    'out().out().local(in().limit(n))',
    (o, n) => t(V(), out('E'), out('E'), body(o, in_('E'), n), count()),
  ],
  [
    'hasLabel(Q).out().local(both().limit(n))',
    (o, n) => t(V(), hasLabel('Q'), out('E'), body(o, both('E'), n), count()),
  ],
  ['out().local(out().limit(n)) unlabeled', (o, n) => t(V(), out(), body(o, out(), n), count())],
  // An UNLABELED walk with a TYPED body: on the multi-label graph the dense weights refuse and the per-vertex walk runs.
  [
    'out().local(out(E).limit(n)) untyped walk',
    (o, n) => t(V(), out(), body(o, out('E'), n), count()),
  ],
];

describe('local(<hop>.limit(n)).count() after hops (item 3290)', () => {
  for (const multi of [false, true]) {
    const g = build(multi);

    for (const [name, mk] of SHAPES) {
      for (const n of [0, 2, 3, 9]) {
        test(`${name} n=${n}${multi ? ' [multi-label graph]' : ''}`, () => {
          const want = toArray(mk(true, n), g);
          const got = localLimitCountWalk(mk(false, n), g, denseWeights);

          expect(localLimitCountWalk(mk(true, n), g, denseWeights)).toBeUndefined();
          // An unlabeled hop on the multi-label graph is item 2987's refusal: the route declines there, and only there.
          const mayDecline = multi && name.endsWith('unlabeled');

          expect(mayDecline ? (got ?? want) : got).toEqual(want);
          expect(toArray(mk(false, n), g)).toEqual(want);
        });
      }
    }
  }

  test('the route answers on the plain graph (no silent decline)', () => {
    const g = build(false);

    for (const [, mk] of SHAPES) {
      expect(localLimitCountWalk(mk(false, 2), g, denseWeights)).toBeDefined();
    }
  });

  test('not vacuous: a cap of 2 and of 3 give different counts, and both differ from no cap', () => {
    const g = build(false);
    const [two] = toArray(SHAPES[0][1](true, 2), g) as number[];
    const [three] = toArray(SHAPES[0][1](true, 3), g) as number[];
    const [all] = toArray(t(V(), out('E'), out('E'), count()), g) as number[];

    expect(new Set([two, three, all]).size).toBe(3);
  });

  test('declines: no hops, a two-step body, a body without a limit, a step after the limit', () => {
    const g = build(false);

    for (const plan of [
      t(V(), local(t(out('E'), limit(2))), count()),
      t(V(), out('E'), local(t(out('E'), out('E'), limit(2))), count()),
      t(V(), out('E'), local(t(out('E'))), count()),
      t(V(), out('E'), local(t(out('E'), limit(2), out('E'))), count()),
    ]) {
      expect(localLimitCountWalk(plan, g, denseWeights)).toBeUndefined();
    }
  });
});
