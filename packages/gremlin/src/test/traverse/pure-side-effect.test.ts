/**
 * Item 3201: a `sideEffect(P)` of hops and filters is dropped. ORACLE: the same sub-plan ending in `fold()` (no effect
 * and no fault, but not on the allowlist, so the `sideEffect` stays). Compared IN ORDER. A `store` inside is kept, and
 * its bag still fills.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  cap,
  count,
  fold,
  gt,
  has,
  id,
  inV,
  in_,
  is,
  normalizePlanForRun,
  out,
  outE,
  sideEffect,
  store,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 25; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: i % 6 === 0 ? { n: [i] } : { n: i } });
  }

  for (let i = 0; i < 25; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 5 + 2) % 25}`)!,
        labels: ['E'],
        properties: { w: j },
      });
    }
  }

  return g;
};

type Plan = ReturnType<typeof traversal>;

const inner = (steps: unknown[], o: boolean): Plan =>
  traversal(...((o ? [...steps, fold()] : steps) as never[]));

const SHAPES: [string, (o: boolean) => Plan][] = [
  ['sideEffect(out()).count()', (o) => traversal(V(), sideEffect(inner([out('E')], o)), count())],
  [
    'sideEffect(outE().inV().has(n, gt(5))).values(n)',
    (o) => traversal(V(), sideEffect(inner([outE('E'), inV(), has('n', gt(5))], o)), values('n')),
  ],
  [
    'out().sideEffect(in()).id()',
    (o) => traversal(V(), out('E'), sideEffect(inner([in_('E')], o)), id()),
  ],
  [
    'values(n).sideEffect(is(gt(3))) (number and list inputs)',
    (o) => traversal(V(), values('n'), sideEffect(inner([is(gt(3))], o))),
  ],
];

describe('an inert sideEffect is dropped (item 3201)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(normalizePlanForRun(mk(false)).steps.some((s) => s.kind === 'sideEffect')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'sideEffect')).toBe(true);
      expect(JSON.stringify(toArray(mk(false), g))).toBe(JSON.stringify(toArray(mk(true), g)));
    });
  }

  test('a store inside keeps its sideEffect, and the bag fills', () => {
    const plan = traversal(V(), sideEffect(traversal(out('E'), store('x'))), cap('x'));

    expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'sideEffect')).toBe(true);
    expect((toArray(plan, g)[0] as unknown[]).length).toBe(
      Number(toArray(traversal(V(), out('E'), count()), g)[0]),
    );
  });
});
