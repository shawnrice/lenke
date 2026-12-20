/**
 * Item 3065 — `<hops>.values(k).order()[.by(desc)].limit(n) | range(a, b)` from walk weights. The ORACLE puts an
 * `identity()` after `values`, which this rung and item 2902's projected top-K both refuse, so the generic sort
 * answers. The fixture's `k` mixes numbers (with many ties), strings, a stored null, a list and an absent key, so the
 * comparator's cross-type order and every multiplicity boundary are exercised; pages run past the end.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { weightedProjectedTopK } from '../../executor/order/weighted-top-k.js';
import {
  Order,
  V,
  effectivePlan,
  hasLabel,
  identity,
  in_,
  limit,
  order,
  out,
  range,
  tail,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const M = 30;

  for (let i = 0; i < M; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 11 === 4) {
      properties.k = 'str';
    } else if (i % 13 === 6) {
      properties.k = null;
    } else if (i % 17 === 8) {
      properties.k = [1, 2];
    } else if (i % 7 !== 3) {
      properties.k = i % 5;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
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

  for (let i = 0; i < M; i += 1) {
    edge(i, (i * 7 + 3) % M, ['E']);
    edge(i, (i * i + 5) % M, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  // A TWO-LABEL edge: an untyped hop must count it once, so the dense tables (which would append it per label) have
  // to decline for that hop and the walk map answers.
  edge(10, 14, ['E', 'F']);

  return g;
};

type Step = ReturnType<typeof out>;

describe('a projected ordered page over a hop chain, from walk weights (item 3065)', () => {
  const g = build();
  const chains: [string, () => Step[]][] = [
    ['out(E)', () => [out('E')]],
    ['out(E)x2', () => [out('E'), out('E')]],
    ['in(E).out(E)x2', () => [in_('E'), out('E'), out('E')]],
    ['out()', () => [out()]],
  ];
  const pages: [string, () => Step][] = [
    ['limit(1)', () => limit(1)],
    ['limit(7)', () => limit(7)],
    ['limit(500)', () => limit(500)],
    ['range(3,9)', () => range(3, 9)],
    ['range(40,45)', () => range(40, 45)],
    // Item 3263: the tail page, the flipped direction reversed.
    ['tail(1)', () => tail(1)],
    ['tail(7)', () => tail(7)],
    ['tail(500)', () => tail(500)],
  ];

  for (const [hn, head] of [
    ['V()', () => [V()]],
    ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
  ] as const) {
    for (const [cn, chain] of chains) {
      for (const [pn, page] of pages) {
        for (const desc of [false, true]) {
          const ord = () => (desc ? order().by(Order.desc) : order());

          test(`${hn}.${cn}.values(k).order()${desc ? '.by(desc)' : ''}.${pn}`, () => {
            const fast = traversal(...head(), ...chain(), values('k'), ord(), page());
            const slow = traversal(...head(), ...chain(), values('k'), identity(), ord(), page());

            const want = toArray(slow, g);

            // The ROUTE's own value (an earlier rung may answer `toArray(fast)`), and the full run.
            expect(weightedProjectedTopK(effectivePlan(fast, g, false), g, false)).toEqual(want);
            expect(toArray(fast, g)).toEqual(want);
          });
        }
      }
    }
  }

  test('the gate: taken for the shape; declined with an identity, a path read, and nothing after values', () => {
    // The order's CAP is folded in by `effectivePlan` (item 1574's `fuseOrderTake`), which is what `run` hands the rung.
    const eff = (t: ReturnType<typeof traversal>) => effectivePlan(t, g, false);
    const plan = eff(traversal(V(), out('E'), values('k'), order(), limit(3)));

    expect(weightedProjectedTopK(plan, g, false)).toBeDefined();
    expect(weightedProjectedTopK(plan, g, true)).toBeUndefined();
    expect(
      weightedProjectedTopK(
        eff(traversal(V(), out('E'), values('k'), identity(), order(), limit(3))),
        g,
        false,
      ),
    ).toBeUndefined();
    expect(weightedProjectedTopK(traversal(V(), out('E'), values('k')), g, false)).toBeUndefined();
  });
});
