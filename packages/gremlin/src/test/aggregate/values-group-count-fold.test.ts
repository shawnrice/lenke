/**
 * Item 3171: `<element step>.values(k).groupCount()` is folded to `<element step>.groupCount().by(k)`. ORACLE: an
 * `identity()` between `values(k)` and `groupCount()`, which blocks the fold. Maps compare WITH key order (the order is
 * first-seen; both spellings agree on it). The fixture mixes a list, `null`, `'1'` / `1` / `true`, `±0`, a float, a
 * missing key, and a key named after an `Object.prototype` member, which must NOT fold.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  elementMap,
  groupCount,
  hasLabel,
  identity,
  in_,
  normalizePlanForRun,
  out,
  outE,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const ks: unknown[] = [1, '1', null, 2, [1, 2], true, 2.5, -0, 0, 'x'];

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = { toString: i % 3 };

    if (i % 11 !== 4) {
      properties.k = ks[i % ks.length];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 3) % 40}`)!,
        labels: ['E'],
        properties: j === 1 ? {} : { w: (i + j) % 4 },
      });
    }
  }

  return g;
};

const show = (rows: unknown[]): string =>
  JSON.stringify(rows, (_k, v: unknown) =>
    v instanceof Map ? [...v.entries()].map(([k, n]) => [Object.is(k, -0) ? '-0' : k, n]) : v,
  );

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const SHAPES: [string, Mk][] = [
  [
    'out().values(k).groupCount()',
    (o) => traversal(V(), out('E'), values('k'), ...(id(o) as never[]), groupCount()),
  ],
  [
    'V().values(k).groupCount()',
    (o) => traversal(V(), values('k'), ...(id(o) as never[]), groupCount()),
  ],
  [
    'hasLabel(Q).in().out().values(k).groupCount()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        in_('E'),
        out('E'),
        values('k'),
        ...(id(o) as never[]),
        groupCount(),
      ),
  ],
  [
    'outE().values(w).groupCount()',
    (o) => traversal(V(), outE('E'), values('w'), ...(id(o) as never[]), groupCount()),
  ],
];

describe('values(k).groupCount() folds to groupCount().by(k) over elements (item 3171)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const { steps } = normalizePlanForRun(mk(false));

      expect(steps.some((s) => s.kind === 'values')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'values')).toBe(true);
      expect(show(toArray(mk(false), g))).toBe(show(toArray(mk(true), g)));
    });
  }

  test('NOT folded: a prototype-named key, a non-element frontier, a modulated groupCount', () => {
    for (const plan of [
      traversal(V(), out('E'), values('toString'), groupCount()),
      // A MAP frontier: `by(k)` would read the map's entry where `values(k)` reads nothing — the element guard.
      traversal(V(), out('E'), elementMap(), values('k'), groupCount()),
      traversal(V(), out('E'), values('k', 'toString'), groupCount()),
    ]) {
      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'values')).toBe(true);
    }
  });
});
