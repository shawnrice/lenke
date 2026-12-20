/**
 * Item 3169: `map(P)` is normalized to `local(P)` when `P` ends in a bare `count()` / `fold()` (exactly one value per
 * input). ORACLE: an `identity()` after the reducer, so `P` no longer ends in one and `map` runs as written. The fixture
 * has vertices with NO out edges (an empty sub-stream counts 0 and folds to `[]`), two edge types, and self loops.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeMapOneToLocal } from '../../executor/aggregate/map-one-to-local.js';
import {
  V,
  count,
  fold,
  hasLabel,
  identity,
  local,
  map,
  max,
  mean,
  min,
  normalizePlanForRun,
  Scope,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    // Item 3555: some vertices lack `n`, so a reducer over an existing but valueless sub-stream is exercised too.
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 2 ? {} : { n: i },
    });
  }

  for (let i = 0; i < 24; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 2 ? `v${i}` : `v${(i * 5 + j * 7 + 1) % 24}`)!,
        labels: [j === 1 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const SHAPES: [string, Mk][] = [
  [
    'map(out().count()).sum()',
    (o) => traversal(V(), map(traversal(out('E'), count(), ...(id(o) as never[]))), sum()),
  ],
  [
    'map(out().count()).max()',
    (o) => traversal(V(), map(traversal(out(), count(), ...(id(o) as never[]))), max()),
  ],
  [
    'map(out().count())',
    (o) => traversal(V(), map(traversal(out('E'), count(), ...(id(o) as never[])))),
  ],
  [
    'hasLabel(Q).map(out().out().count())',
    (o) =>
      traversal(V(), hasLabel('Q'), map(traversal(out(), out(), count(), ...(id(o) as never[])))),
  ],
  // Item 3555: the bare global sum / max / min / mean emit exactly one value per input too (null when empty).
  [
    'map(out().values(n).sum()).sum()',
    (o) =>
      traversal(V(), map(traversal(out('E'), values('n'), sum(), ...(id(o) as never[]))), sum()),
  ],
  [
    'hasLabel(Q).map(out().values(n).max())',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        map(traversal(out(), values('n'), max(), ...(id(o) as never[]))),
      ),
  ],
  [
    'map(out().values(n).min())',
    (o) => traversal(V(), map(traversal(out('E'), values('n'), min(), ...(id(o) as never[])))),
  ],
  [
    'map(out().values(n).mean())',
    (o) => traversal(V(), map(traversal(out(), values('n'), mean(), ...(id(o) as never[])))),
  ],
  [
    'map(out().values(n).fold())',
    (o) => traversal(V(), map(traversal(out('E'), values('n'), fold(), ...(id(o) as never[])))),
  ],
];

describe('map(P) is local(P) when P ends in count() / fold() / sum / max / min / mean (items 3169, 3555)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);

      expect(normalizeMapOneToLocal(plan)).not.toBe(plan);
      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'map')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'map')).toBe(true);
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('NOT normalized: a sub-plan that can emit zero or several values', () => {
    for (const plan of [
      traversal(V(), map(traversal(out('E')))),
      // ITEM 3555 MOVED A PIN: `map(out().values(n).sum())` was listed here; a bare `sum()` emits exactly one value
      // (null when empty), so it is now normalized. A SCOPED reducer is not bare and stays.
      traversal(V(), map(traversal(out('E'), values('n'), fold(), sum(Scope.local)))),
      traversal(V(), map(traversal(out('E'), count(), identity()))),
    ]) {
      expect(normalizeMapOneToLocal(plan)).toBe(plan);
    }
  });

  test('item 3556: map(…sum()).sum() normalizes to the SAME plan as its local(…sum()).sum() twin', () => {
    const viaMap = traversal(
      V(),
      hasLabel('Q'),
      map(traversal(out('E'), values('n'), sum())),
      sum(),
    );
    const viaLocal = traversal(
      V(),
      hasLabel('Q'),
      local(traversal(out('E'), values('n'), sum())),
      sum(),
    );

    // Item 3556 applies `normalizeMapOneToLocal` inside `normalizeLocalSumSum` too, so the `map` spelling reaches that
    // pass. Before it, the two plans differed and the `map` one read 37 ms against 14.
    expect(JSON.stringify(normalizePlanForRun(viaMap))).toBe(
      JSON.stringify(normalizePlanForRun(viaLocal)),
    );
    expect(toArray(viaMap, build())).toEqual(toArray(viaLocal, build()));
  });
});
