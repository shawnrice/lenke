/**
 * Item 3066 — `<hops>.has(k, p)….count()` from item 3030's walk counts: Σ `C(v)` over the reached vertices passing every
 * filter. `both().both().has(n, gt(199000)).count()` ran the generic pipeline (14.8 s at 200,000 vertices / fanout 8).
 * The ORACLE puts an `identity()` after the hops, which `walkCountReduce` refuses. The fixture has a self-loop
 * (`both` emits it twice), parallel edges, a TWO-LABEL edge (which the rung's multi-type guard must decline for a
 * multi-label hop), absent keys, stored nulls and a string, so `neq` / `within` / range predicates meet every case.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { walkCountReduce } from '../../executor/aggregate/walk-count-reduce.js';
import {
  V,
  both,
  count,
  eq,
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
  within,
} from '../../index.js';

const build = (twoLabel: boolean): Graph => {
  const g = new Graph();
  const M = 30;

  for (let i = 0; i < M; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 7 === 3) {
      properties.k = null;
    } else if (i % 11 === 5) {
      properties.k = 'str';
    } else if (i % 5 !== 2) {
      properties.k = i % 4;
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

  if (twoLabel) {
    edge(10, 14, ['E', 'F']);
  }

  return g;
};

type Step = ReturnType<typeof out>;

const chains: [string, () => Step[]][] = [
  ['out(E)', () => [out('E')]],
  ['both(E)x2', () => [both('E'), both('E')]],
  ['in(E).both(E)', () => [in_('E'), both('E')]],
  ['out(E)x3', () => [out('E'), out('E'), out('E')]],
  ['both()', () => [both()]],
  ['out(E,F).out(E)', () => [out('E', 'F'), out('E')]],
];

const filters: [string, () => Step[]][] = [
  ['has(n,gt(20))', () => [has('n', gt(20))]],
  ['has(k,eq(1))', () => [has('k', eq(1))]],
  ['has(k,neq(1))', () => [has('k', neq(1))]],
  ['has(k,within(0,2))', () => [has('k', within(0, 2))]],
  ['has(n,lt(12)).has(k,neq(3))', () => [has('n', lt(12)), has('k', neq(3))]],
];

describe('a hop chain filtered by has(...) then counted, from walk counts (item 3066)', () => {
  for (const twoLabel of [false, true]) {
    const g = build(twoLabel);

    for (const [hn, head] of [
      ['V()', () => [V()]],
      ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
    ] as const) {
      for (const [cn, chain] of chains) {
        for (const [fn, filter] of filters) {
          test(`${twoLabel ? '[two-label] ' : ''}${hn}.${cn}.${fn}.count()`, () => {
            const fast = traversal(...head(), ...chain(), ...filter(), count());
            const slow = traversal(...head(), ...chain(), identity(), ...filter(), count());

            expect(toArray(fast, g)).toEqual(toArray(slow, g));
          });
        }
      }
    }
  }

  test('the gate: taken for the shape; declined for a non-has step, and multi-type on a two-label graph', () => {
    const g = build(false);

    expect(
      walkCountReduce(traversal(V(), both('E'), both('E'), has('n', gt(3)), count()), g),
    ).toBeDefined();
    expect(
      walkCountReduce(
        traversal(V(), both('E'), both('E'), identity(), has('n', gt(3)), count()),
        g,
      ),
    ).toBeUndefined();
    expect(
      walkCountReduce(
        traversal(V(), out('E', 'F'), out('E'), has('n', gt(3)), count()),
        build(true),
      ),
    ).toBeUndefined();
  });
});
