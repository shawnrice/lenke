/**
 * Item 3155: item 2951's walk-count reducer admits VERTEX FILTERS between the hops and `values(k).<reducer>` —
 * `has(k, p)`, `hasKey(k…)`, `hasNot(k…)` (and `not(has(k))`, which normalizes to the latter) — by zeroing the weight
 * of a reached vertex that fails one. ORACLE: an `identity()` after the filters, which breaks the shape, so the generic
 * pipeline answers. Each admitted case asserts the rung ANSWERS. The fixture has ABSENT keys, STORED NULLS, multi-key
 * filters, a float column (whose `sum` / `mean` must decline, the generic answer standing), `both`, two hops, `dedup()`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { walkCountReduce } from '../../executor/aggregate/walk-count-reduce.js';
import {
  V,
  both,
  dedupe,
  effectivePlan,
  gte,
  has,
  hasKey,
  hasLabel,
  hasNot,
  identity,
  max,
  mean,
  min,
  not,
  out,
  sum,
  toArray,
  traversal,
  values,
  within,
} from '../../index.js';

const N = 30;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = { n: i * 3 - 40, f: i + 0.5 };

    if (i % 5 === 1) {
      properties.k = null;
    } else if (i % 3 !== 2) {
      properties.k = i % 4;
    }

    if (i % 7 === 0) {
      properties.m = 1;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 2 && i % 4 === 0 ? `v${i}` : `v${(i * 5 + j * 7 + 2) % N}`)!,
        labels: ['E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const SHAPES: [string, Mk][] = [
  [
    'out().hasKey(k).values(n).sum()',
    (o) => traversal(V(), out('E'), hasKey('k'), ...(id(o) as never[]), values('n'), sum()),
  ],
  [
    'out().hasNot(k).values(n).mean()',
    (o) => traversal(V(), out('E'), hasNot('k'), ...(id(o) as never[]), values('n'), mean()),
  ],
  [
    'out().not(has(k)).values(n).max()',
    (o) =>
      traversal(V(), out('E'), not(traversal(has('k'))), ...(id(o) as never[]), values('n'), max()),
  ],
  [
    'out().has(k, gte(1)).values(n).min()',
    (o) => traversal(V(), out('E'), has('k', gte(1)), ...(id(o) as never[]), values('n'), min()),
  ],
  [
    'out().has(k, within(0,3)).hasKey(m).values(n).sum()',
    (o) =>
      traversal(
        V(),
        out('E'),
        has('k', within(0, 3)),
        hasKey('m'),
        ...(id(o) as never[]),
        values('n'),
        sum(),
      ),
  ],
  [
    'out().hasKey(m, k).values(n).sum()',
    (o) => traversal(V(), out('E'), hasKey('m', 'k'), ...(id(o) as never[]), values('n'), sum()),
  ],
  [
    'out().hasNot(m, k).values(n).sum()',
    (o) => traversal(V(), out('E'), hasNot('m', 'k'), ...(id(o) as never[]), values('n'), sum()),
  ],
  [
    'both().hasKey(k).values(n).sum()',
    (o) => traversal(V(), both('E'), hasKey('k'), ...(id(o) as never[]), values('n'), sum()),
  ],
  [
    'hasLabel(Q).out().out().hasNot(k).values(n).sum()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        out('E'),
        out('E'),
        hasNot('k'),
        ...(id(o) as never[]),
        values('n'),
        sum(),
      ),
  ],
  [
    'out().out().dedup().hasKey(k).values(n).sum()',
    (o) =>
      traversal(
        V(),
        out('E'),
        out('E'),
        dedupe(),
        hasKey('k'),
        ...(id(o) as never[]),
        values('n'),
        sum(),
      ),
  ],
];

describe('vertex filters before a walk-count values reducer (item 3155)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(walkCountReduce(effectivePlan(mk(false), g, false), g)).toBeDefined();
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('a float column declines sum / mean (the exactness gate), and the answers agree', () => {
    for (const red of [sum, mean]) {
      const mk: Mk = (o) =>
        traversal(V(), out('E'), hasKey('k'), ...(id(o) as never[]), values('f'), red());

      expect(walkCountReduce(effectivePlan(mk(false), g, false), g)).toBeUndefined();
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    }
  });
});
