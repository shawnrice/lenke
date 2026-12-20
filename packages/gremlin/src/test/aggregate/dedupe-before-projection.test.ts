/**
 * Item 3302: `<pure element prefix>.valueMap([k…]).dedup().count()` dedupes the elements first. ORACLE: an `identity()`
 * before the `valueMap` (outside the `pure` set, so the pass declines). The fixture is the probe's: `-0` and `0` (which
 * the map equality merges), `NaN`, equal lists and equal objects (structural), stored nulls, missing keys, and every value
 * reached several times, on vertices and on edges.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeDedupeBeforeValueMap } from '../../executor/aggregate/dedupe-before-projection.js';
import {
  V,
  both,
  count,
  dedupe,
  identity,
  out,
  outE,
  toArray,
  traversal,
  valueMap,
  values,
} from '../../index.js';

const VALUES: unknown[] = [
  1,
  undefined,
  null,
  1,
  [1],
  -0,
  0,
  NaN,
  NaN,
  [1],
  'x',
  null,
  { a: 1 },
  { a: 1 },
  2,
];

const build = (): Graph => {
  const g = new Graph();

  VALUES.forEach((v, i) => {
    g.addVertex({
      id: `v${i}`,
      labels: ['P'],
      properties: v === undefined ? { m: i } : { n: v, m: i % 3 },
    });
  });

  let e = 0;

  for (let i = 0; i < VALUES.length; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 4 + j * 5 + 1) % VALUES.length}`)!,
        labels: ['E'],
        properties: e % 4 === 0 ? {} : { n: e % 3 === 0 ? -0 : e % 3 },
      });
    }
  }

  return g;
};

const t = traversal;

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  ['out().valueMap(n)', (o) => t(V(), out('E'), ...id(o), valueMap('n'), dedupe(), count())],
  [
    'out().out().valueMap(n, m)',
    (o) => t(V(), out('E'), out('E'), ...id(o), valueMap('n', 'm'), dedupe(), count()),
  ],
  ['both().valueMap()', (o) => t(V(), both('E'), ...id(o), valueMap(), dedupe(), count())],
  [
    'outE().valueMap(n) (edges)',
    (o) => t(V(), outE('E'), ...id(o), valueMap('n'), dedupe(), count()),
  ],
];

describe('valueMap(…).dedup().count() dedupes the elements first (item 3302)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(normalizeDedupeBeforeValueMap(plan)).not.toBe(plan);
      expect(normalizeDedupeBeforeValueMap(oracle)).toBe(oracle);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('not vacuous: elements repeat, and the map equality merges what bare values keep', () => {
    const [walks] = toArray(t(V(), out('E'), count()), g) as number[];
    const [maps] = toArray(
      t(V(), out('E'), identity(), valueMap('n'), dedupe(), count()),
      g,
    ) as number[];
    const [bare] = toArray(t(V(), out('E'), values('n'), dedupe(), count()), g) as number[];

    expect(walks).toBeGreaterThan(maps);
    // The cheaper `values` spelling is NOT this question: plus one for `{}` it still disagrees.
    expect(bare + 1).not.toBe(maps);
  });

  test('declines: a values prefix, a non-count end, a page before the count', () => {
    for (const plan of [
      t(V(), out('E'), values('n'), valueMap(), dedupe(), count()),
      t(V(), out('E'), valueMap('n'), dedupe()),
      t(V(), out('E'), valueMap('n'), count()),
      // No dedupe after the valueMap: every walk counts, so deduping the elements would shrink the answer.
      t(V(), out('E'), valueMap('n'), identity(), count()),
    ]) {
      expect(normalizeDedupeBeforeValueMap(plan)).toBe(plan);
    }
  });
});
