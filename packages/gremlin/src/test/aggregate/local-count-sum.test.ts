/**
 * Item 3266: `<pure prefix>.local(<pure body>.count()).sum()` as `<prefix>.<body>.count()`, with an EMPTY prefix
 * answering `[null]` (the sum of nothing) and a non-empty one whose body counts 0 everywhere answering `[0]`. ORACLE:
 * an `identity()` before the `sum` (the split declines; the generic path runs). The split's OWN value is compared.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { localCountSumSplit } from '../../executor/order/skip-count.js';
import {
  V,
  both,
  count,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  local,
  out,
  path,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 4 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 3 === 0 ? {} : { k: i % 5 },
    });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${j === 2 ? i : (i * 7 + j * 11 + 1) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const tail = (body: ReturnType<typeof traversal>, o: boolean): never[] =>
  (o ? [local(body), identity(), sum()] : [local(body), sum()]) as never[];

const SHAPES: [string, Mk][] = [
  ['out().local(out().count()).sum()', (o) => t(V(), out('E'), ...tail(t(out('E'), count()), o))],
  [
    'V().local(both().count()).sum() (self-loops)',
    (o) => t(V(), ...tail(t(both('E'), count()), o)),
  ],
  [
    'out().local(out().has(k, gt(2)).count()).sum()',
    (o) => t(V(), out('E'), ...tail(t(out('E'), has('k', gt(2)), count()), o)),
  ],
  [
    'hasLabel(Q).local(in().values(k).count()).sum()',
    (o) => t(V(), hasLabel('Q'), ...tail(t(in_('E'), values('k'), count()), o)),
  ],
  [
    'hasLabel(Z).local(out().count()).sum() (EMPTY prefix: null)',
    (o) => t(V(), hasLabel('Z'), ...tail(t(out('E'), count()), o)),
  ],
  [
    'V().local(out(Z).count()).sum() (body counts 0 everywhere: 0)',
    (o) => t(V(), ...tail(t(out('Z'), count()), o)),
  ],
];

describe('a sum of per-traverser counts as the counted walk (item 3266)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const want = toArray(mk(true), g);

      expect(localCountSumSplit(mk(false), run, g)).toEqual(want);
      expect(localCountSumSplit(mk(true), run, g)).toBeUndefined();
      expect(toArray(mk(false), g)).toEqual(want);
    });
  }

  test('the empty and zero cases really differ', () => {
    // The sum of nothing is NO ROW (owner ruling Q1, item 3727); of zero counts, 0.
    expect(
      toArray(t(V(), hasLabel('Z'), local(t(out('E'), count())), identity(), sum()), g),
    ).toEqual([]);
    expect(toArray(t(V(), local(t(out('Z'), count())), identity(), sum()), g)).toEqual([0]);
  });

  test('declines: a non-count body, an empty body, a path tail, an impure prefix', () => {
    for (const plan of [
      t(V(), local(t(out('E'), values('k'))), sum()),
      t(V(), local(t(count())), sum()),
      t(V(), local(t(out('E'), count())), sum(), path()),
      t(V(), out('E'), local(t(out('E'), count())), local(t(out('E'), count())), sum()),
    ]) {
      expect(localCountSumSplit(plan, run, g)).toBeUndefined();
    }
  });
});
