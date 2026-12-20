/**
 * Item 3175: `group().by(<key>).by(count())` is folded to `groupCount().by(<key>)` for a property or token key.
 * ORACLE: the value `by` spelled `identity().count()`, the same count, which blocks the fold. Maps compare WITH key
 * order. The fixture has multi-label vertices (`T.label` keys on the first label), a list, null, `'1'` / `1` / `true`,
 * `±0` and missing keys.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  Scope,
  T,
  V,
  count,
  fold,
  group,
  identity,
  normalizePlanForRun,
  out,
  outE,
  toArray,
  traversal,
} from '../../index.js';

const LABELS: readonly string[][] = [['P', 'Q'], ['Q'], ['P']];

const build = (): Graph => {
  const g = new Graph();
  const ks: unknown[] = [1, '1', null, [1, 2], true, -0, 0, 'x'];

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: LABELS[i % 3],
      properties: i % 7 === 2 ? {} : { k: ks[i % ks.length] },
    });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 3) % 30}`)!,
        labels: [j === 1 ? 'F' : 'E'],
        properties: { w: (i + j) % 3 },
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

const counted = (o: boolean): ReturnType<typeof traversal> =>
  o ? traversal(identity(), count()) : traversal(count());

const SHAPES: [string, Mk][] = [
  [
    'out().group().by(T.label).by(count())',
    (o) => traversal(V(), out(), group().by(T.label).by(counted(o))),
  ],
  ['out().group().by(k).by(count())', (o) => traversal(V(), out(), group().by('k').by(counted(o)))],
  ['V().group().by(T.id).by(count())', (o) => traversal(V(), group().by(T.id).by(counted(o)))],
  [
    'outE().group().by(w).by(count())',
    (o) => traversal(V(), outE(), group().by('w').by(counted(o))),
  ],
  [
    'outE().group().by(T.label).by(count())',
    (o) => traversal(V(), outE(), group().by(T.label).by(counted(o))),
  ],
];

describe('group().by(key).by(count()) folds to groupCount().by(key) (item 3175)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(normalizePlanForRun(mk(false)).steps.some((s) => s.kind === 'group')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'group')).toBe(true);
      expect(show(toArray(mk(false), g))).toBe(show(toArray(mk(true), g)));
    });
  }

  test('NOT folded: another value by, a local count, no value by, a traversal key', () => {
    for (const plan of [
      traversal(V(), out(), group().by('k').by(traversal(fold()))),
      traversal(
        V(),
        out(),
        group()
          .by('k')
          .by(traversal(count(Scope.local))),
      ),
      traversal(V(), out(), group().by('k')),
      traversal(V(), out(), group().by(traversal(out(), count())).by(traversal(count()))),
    ]) {
      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'group')).toBe(true);
    }
  });
});
