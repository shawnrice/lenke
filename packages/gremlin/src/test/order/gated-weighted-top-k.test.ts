/**
 * Item 3312: item 3263's weighted top-k with vertex GATES after any hop, read as `denseWeights`' per-hop gates. ORACLE:
 * an `identity()` before the `values` (the rung declines it). The ROUTE's own page is compared POSITIONALLY. The
 * fixture has two labels, missing keys and stored nulls; a gate before the first hop must decline.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { weightedProjectedTopK } from '../../executor/order/weighted-top-k.js';
import {
  Order,
  V,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  limit,
  order,
  out,
  tail,
  toArray,
  traversal,
  values,
} from '../../index.js';
import { effectivePlan } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const N_OF = [5, 3, null, 'b', 7, 3, 'a', 12, 5];

  for (let i = 0; i < 27; i += 1) {
    // `k` UNIQUE, so a label gate must change the page (a shared top value like the string 'b' made it vacuous).
    const props: Record<string, unknown> = { k: i, m: i % 4 };

    if (i % 7 !== 3) {
      props.n = N_OF[i % N_OF.length];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  let e = 0;

  for (let i = 0; i < 27; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 5 + 2) % 27}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const t = traversal;

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out.hasLabel(Q), desc, limit 4',
    (o) => t(V(), out('E'), hasLabel('Q'), ...id(o), values('k'), order().by(Order.desc), limit(4)),
  ],
  [
    'out.has(k, gt 1).in, asc, limit 6',
    (o) => t(V(), out('E'), has('m', gt(1)), in_('E'), ...id(o), values('k'), order(), limit(6)),
  ],
  [
    'out.out.hasLabel(Q).has(k), tail 3',
    (o) =>
      t(V(), out('E'), out('E'), hasLabel('Q'), has('m'), ...id(o), values('k'), order(), tail(3)),
  ],
];

describe('the weighted top-k with gates after the hops (item 3312)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const want = toArray(mk(true), g);

      // The order's cap is folded in by `effectivePlan`, which is what `run` hands the rung (item 3263's test).
      expect(weightedProjectedTopK(effectivePlan(mk(true), g, false), g, false)).toBeUndefined();
      expect(weightedProjectedTopK(effectivePlan(mk(false), g, false), g, false)).toEqual(want);
      expect(toArray(mk(false), g)).toEqual(want);
      expect(want.length).toBeGreaterThan(0);
    });
  }

  test('declines a gate before the first hop', () => {
    const plan = t(V(), has('m', gt(1)), out('E'), values('k'), order(), limit(3));

    expect(weightedProjectedTopK(effectivePlan(plan, g, false), g, false)).toBeUndefined();
  });
});
