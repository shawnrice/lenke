/**
 * Item 3187: item 3088's `V().<hops>.values(k).dedup().count()` set rung admits `has(k, p)` filters between the last
 * hop and `values`. ORACLE: an `identity()` before `values`, which the rung refuses (the generic pipeline). The fixture
 * has missing / null / NaN filter values, missing / null / list / `-0` / `0` / string projected values, two-hop and
 * `both` chains, and a `has` BEFORE the hops (which must not be read as a reached-vertex filter).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { countShortcut } from '../../executor/routes/count-shortcut.js';
import {
  V,
  both,
  count,
  dedupe,
  gt,
  has,
  identity,
  lt,
  neq,
  out,
  toArray,
  traversal,
  values,
} from '../../index.js';

const N_VALUES: readonly unknown[] = [1, 5, null, Number.NaN, 9, 'x', 12];
const K_VALUES: readonly unknown[] = [0, -0, null, [1, 2], 'a', 3, 3.5, 'a', 0];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 8 !== 0) {
      properties.n = N_VALUES[i % N_VALUES.length];
    }

    if (i % 11 !== 0) {
      properties.k = K_VALUES[i % K_VALUES.length];
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties });
  }

  for (let i = 0; i < 60; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 13 + j * 7 + 5) % 60}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Plan = ReturnType<typeof traversal>;

const shape = (pre: unknown[], filters: unknown[], o: boolean): Plan =>
  traversal(
    V(),
    ...(pre as never[]),
    ...(filters as never[]),
    ...((o ? [identity()] : []) as never[]),
    values('k'),
    dedupe(),
    count(),
  );

const CASES: [string, unknown[], () => unknown[]][] = [
  ['out().has(n, gt(4))', [out('E')], () => [has('n', gt(4))]],
  [
    'out().out().has(n, lt(10)).has(n, neq(5))',
    [out('E'), out('E')],
    () => [has('n', lt(10)), has('n', neq(5))],
  ],
  ['both().has(n, 9)', [both('E')], () => [has('n', 9)]],
  ['out().has(n, null)', [out('E')], () => [has('n', null)]],
];

describe('distinct values over a filtered reached set (item 3187)', () => {
  const g = build();

  for (const [name, pre, filters] of CASES) {
    test(name, () => {
      const fast = shape(pre, filters(), false);
      const oracle = shape(pre, filters(), true);

      expect(countShortcut(fast, g)).toBeDefined();
      expect(countShortcut(oracle, g)).toBeUndefined();
      expect(toArray(fast, g)).toEqual(toArray(oracle, g));
    });
  }

  test('a has BEFORE the hops is not a reached-vertex filter', () => {
    const plan = traversal(V(), has('n', gt(4)), out('E'), values('k'), dedupe(), count());
    const oracle = traversal(
      V(),
      has('n', gt(4)),
      out('E'),
      identity(),
      values('k'),
      dedupe(),
      count(),
    );

    expect(toArray(plan, g)).toEqual(toArray(oracle, g));
  });

  test('every filter applies: the SECOND one decides', () => {
    const h = new Graph();

    h.addVertex({ id: 'a', labels: ['P'], properties: {} });
    h.addVertex({ id: 'b', labels: ['P'], properties: { n: 5, k: 'x' } });
    h.addVertex({ id: 'c', labels: ['P'], properties: { n: 3, k: 'y' } });

    for (const to of ['b', 'c']) {
      h.addEdge({
        // Edge ids distinct from vertex ids: a shared id is out of contract (CLOSED.md, item 1588).
        id: `e${to}`,
        from: h.getVertexById('a')!,
        to: h.getVertexById(to)!,
        labels: ['E'],
        properties: {},
      });
    }

    const plan = shape([out('E')], [has('n', lt(10)), has('n', neq(5))], false);

    expect(countShortcut(plan, h)).toBe(1);
    expect(toArray(plan, h)).toEqual([1]);
  });

  test('a has BETWEEN hops filters the middle vertex, not the end', () => {
    const plan = shape([out('E'), has('n', gt(4)), out('E')], [], false);
    const oracle = traversal(
      V(),
      out('E'),
      has('n', gt(4)),
      identity(),
      out('E'),
      values('k'),
      dedupe(),
      count(),
    );

    expect(toArray(plan, g)).toEqual(toArray(oracle, g));
  });

  test('a has between hops, targeted: the middle passes, the end does not carry the key', () => {
    const h = new Graph();
    const props: Record<string, Record<string, unknown>> = {
      a: {},
      b: { n: 9 },
      c: { n: 1 },
      d: { k: 'x' },
      e: { k: 'y' },
    };

    for (const [vid, properties] of Object.entries(props)) {
      h.addVertex({ id: vid, labels: ['P'], properties });
    }

    for (const [from, to] of [
      ['a', 'b'],
      ['a', 'c'],
      ['b', 'd'],
      ['c', 'e'],
    ]) {
      h.addEdge({
        id: `${from}${to}`,
        from: h.getVertexById(from)!,
        to: h.getVertexById(to)!,
        labels: ['E'],
        properties: {},
      });
    }

    expect(toArray(shape([out('E'), has('n', gt(4)), out('E')], [], false), h)).toEqual([1]);
  });
});
