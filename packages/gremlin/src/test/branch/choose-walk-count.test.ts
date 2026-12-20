/**
 * Item 3082 — `V()[.hasLabel(L)].<vertex hops>.choose(<has…>, <hops>[, <hops>]).count()` from walk counts. ORACLE: an
 * `identity()` between the `choose` and the `count`, which the rung declines. Fixtures with and without a two-label
 * edge (the branch tables decline on the second, and the generic pipeline answers); values include a missing key, so
 * `neq` meets it.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { chooseWalkCount } from '../../executor/branch/choose-walk-count.js';
import {
  V,
  both,
  choose,
  count,
  effectivePlan,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  lt,
  neq,
  out,
  toArray,
  traversal,
} from '../../index.js';

const build = (twoLabel: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 2 ? { n: i } : { n: i, k: i % 3 },
    });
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

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);

    if (i % 3 !== 0) {
      edge(i, (i * i + 5) % 26, ['E']);
    }
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  if (twoLabel) {
    edge(10, 14, ['E', 'F']);
  }

  return g;
};

type Step = ReturnType<typeof out>;

const prefixes: [string, () => Step[]][] = [
  ['', () => []],
  ['out(E).', () => [out('E')]],
  ['both(E).', () => [both('E')]],
  ['in(E).out(E).', () => [in_('E'), out('E')]],
];

const tests: [string, () => ReturnType<typeof traversal>][] = [
  ['has(k,1)', () => traversal(has('k', 1))],
  ['has(k,neq(1))', () => traversal(has('k', neq(1)))],
  ['has(k,gt(0)).has(n,lt(20))', () => traversal(has('k', gt(0)), has('n', lt(20)))],
];

const branches: [string, () => ReturnType<typeof traversal>[]][] = [
  ['out(E), in(E)', () => [traversal(out('E')), traversal(in_('E'))]],
  ['both(E), out(E).out(E)', () => [traversal(both('E')), traversal(out('E'), out('E'))]],
  ['out(E) (no else)', () => [traversal(out('E'))]],
];

describe('choose(<has>, <hops>, <hops>).count() from walk counts (item 3082)', () => {
  for (const twoLabel of [false, true]) {
    const g = build(twoLabel);

    for (const [pn, prefix] of prefixes) {
      for (const [tn, testOf] of tests) {
        for (const [bn, arms] of branches) {
          for (const [hn, head] of [
            ['V()', () => [V()]],
            ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
          ] as const) {
            test(`${twoLabel ? '[two-label] ' : ''}${hn}.${pn}choose(${tn}, ${bn}).count()`, () => {
              const c = () => choose(testOf(), ...(arms() as unknown as [never, never?]));
              const fast = traversal(...head(), ...prefix(), c(), count());
              const slow = traversal(...head(), ...prefix(), c(), identity(), count());

              expect(toArray(fast, g)).toStrictEqual(toArray(slow, g));

              if (!twoLabel) {
                expect(chooseWalkCount(effectivePlan(fast, g, false), g)).toBeDefined();
              }
            });
          }
        }
      }
    }
  }

  test('declined: a non-has test, a non-hop branch, a step after the count', () => {
    const g = build(false);
    const route = (t: ReturnType<typeof traversal>) =>
      chooseWalkCount(effectivePlan(t, g, false), g);

    expect(
      route(
        traversal(
          V(),
          choose(traversal(out('E')), traversal(out('E')), traversal(in_('E'))),
          count(),
        ),
      ),
    ).toBeUndefined();
    expect(
      route(
        traversal(V(), choose(traversal(has('k', 1)), traversal(out('E'), identity())), count()),
      ),
    ).toBeUndefined();
  });
});
