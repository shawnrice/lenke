/**
 * Item 3088 — `V().<vertex hops>.values(k).dedupe().count()` over the SET of reached vertices. ORACLE: an `identity()`
 * between the hops and `values`, which the count rungs do not take. Values follow item 2169's established semantics:
 * duplicates, an explicit `null`, a stored `undefined` (a distinct dedupe value), an absent key (nothing emitted), and
 * two structurally equal arrays (one dedupe value).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  both,
  count,
  dedupe,
  identity,
  in_,
  out,
  toArray,
  traversal,
  values,
} from '../../index.js';

const VALUES: unknown[] = [1, 1, 2, null, undefined, 'x', [1, 2], [1, 2], 3, '1'];

const build = (twoLabel: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 9 !== 4) {
      properties.k = VALUES[(i * 7) % VALUES.length];
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties });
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

  for (let i = 0; i < 24; i += 1) {
    edge(i, (i * 7 + 3) % 24, ['E']);

    if (i % 4 !== 0) {
      edge(i, (i * i + 5) % 30, i % 5 === 0 ? ['F'] : ['E']);
    }
  }

  edge(4, 4, ['E']);

  // A vertex with a UNIQUE value and NO in-edges: `both()` reaches it only through the IN table (from v0).
  g.addVertex({ id: 'src', labels: ['P'], properties: { k: 'only-src' } });
  g.addEdge({
    id: 'e-src',
    from: g.getVertexById('src')!,
    to: g.getVertexById('v0')!,
    labels: ['E'],
    properties: {},
  });

  if (twoLabel) {
    edge(10, 14, ['E', 'F']);
  }

  return g;
};

type Step = ReturnType<typeof out>;

const chains: [string, () => Step[]][] = [
  ['out(E)', () => [out('E')]],
  ['out(E).out(E)', () => [out('E'), out('E')]],
  ['both(E)', () => [both('E')]],
  ['in(E).both(E)', () => [in_('E'), both('E')]],
  ['out()', () => [out()]],
  ['out(E,F).in(F)', () => [out('E', 'F'), in_('F')]],
  ['out(E).out(E).out(E)', () => [out('E'), out('E'), out('E')]],
];

describe('values(k).dedupe().count() over a hop chain (item 3088)', () => {
  for (const twoLabel of [false, true]) {
    const g = build(twoLabel);

    for (const [cn, chain] of chains) {
      test(`${twoLabel ? '[two-label] ' : ''}V().${cn}.values(k).dedupe().count()`, () => {
        const fast = traversal(V(), ...chain(), values('k'), dedupe(), count());
        const slow = traversal(V(), ...chain(), identity(), values('k'), dedupe(), count());

        expect(toArray(fast, g)).toStrictEqual(toArray(slow, g));
      });
    }
  }

  test('not vacuous: the reached values include null, undefined and a composite, and some are duplicated', () => {
    const g = build(false);
    const raw = toArray(traversal(V(), out('E'), out('E'), identity(), values('k')), g);
    const [distinct] = toArray(
      traversal(V(), out('E'), out('E'), values('k'), dedupe(), count()),
      g,
    );

    expect(raw.length).toBeGreaterThan(distinct as number);
    expect(distinct as number).toBeGreaterThan(4);
  });
});
