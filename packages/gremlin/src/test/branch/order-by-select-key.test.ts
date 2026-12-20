// Item 3563: `project(…).order().by(select(k) [, dir])` normalizes to `project(…).order().by(k [, dir])` when `k` is one
// of the project's keys and no `as(k)` names a path position. ORACLE: the same traversal with an `identity()` between
// the project and the order, which keeps the order's input a project row but stops the normalization (it requires
// the project IMMEDIATELY before), compared ORDERED as JSON with a Map written as its entries. The fixture has a
// column missing on some rows (the engine's project omits it), ties on the sort key, and both directions.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeOrderBySelectKey } from '../../executor/branch/order-by-select-key.js';
import {
  as_,
  count,
  identity,
  limit,
  normalizePlanForRun,
  Order,
  order,
  out,
  project,
  select,
  toArray,
  traversal,
  V,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: ['P'],
      properties: i % 4 === 1 ? { n: i } : { n: i, k: i % 6 },
    });
  }

  for (let e = 0; e < 70; e += 1) {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${(e * 7) % 30}`)!,
      to: g.getVertexById(`v${(e * 11 + 3) % 30}`)!,
      labels: ['E'],
      properties: {},
    });
  }

  return g;
};

const g = build();
const json = (t: ReturnType<typeof traversal>): string =>
  JSON.stringify(toArray(t, g), (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v));
const proj = () =>
  project('n', 'k', 'd')
    .by('n')
    .by('k')
    .by(traversal(out('E'), count()));

describe('order().by(select(k)) over a project row is order().by(k) (item 3563)', () => {
  for (const [name, mk] of [
    [
      'd desc limit',
      (o: boolean) =>
        traversal(
          V(),
          proj(),
          ...(o ? [identity()] : []),
          order().by(traversal(select('d')), Order.desc),
          limit(5),
        ),
    ],
    [
      'd asc limit',
      (o: boolean) =>
        traversal(
          V(),
          proj(),
          ...(o ? [identity()] : []),
          order().by(traversal(select('d'))),
          limit(7),
        ),
    ],
    [
      'k desc (missing on some rows)',
      (o: boolean) =>
        traversal(
          V(),
          proj(),
          ...(o ? [identity()] : []),
          order().by(traversal(select('k')), Order.desc),
        ),
    ],
    [
      'k then n',
      (o: boolean) =>
        traversal(
          V(),
          proj(),
          ...(o ? [identity()] : []),
          order()
            .by(traversal(select('k')))
            .by(traversal(select('n')), Order.desc),
          limit(9),
        ),
    ],
  ] as const) {
    test(name, () => {
      expect(json(mk(false) as never)).toBe(json(mk(true) as never));
    });
  }

  test('the normalized plan equals the hand-written key plan', () => {
    const viaSelect = traversal(
      V(),
      proj(),
      order().by(traversal(select('d')), Order.desc),
      limit(5),
    );
    const viaKey = traversal(V(), proj(), order().by('d', Order.desc), limit(5));

    expect(JSON.stringify(normalizePlanForRun(viaSelect))).toBe(
      JSON.stringify(normalizePlanForRun(viaKey)),
    );
  });

  test('declines: a path label of that name, a key not in the project, a select with a by, two labels', () => {
    for (const plan of [
      traversal(V(), values('n'), as_('d'), proj(), order().by(traversal(select('d')))),
      traversal(V(), proj(), order().by(traversal(select('z')))),
      traversal(V(), proj(), order().by(traversal(select('d').by('x')))),
      traversal(V(), proj(), order().by(traversal(select('d', 'n')))),
      traversal(V(), proj(), identity(), order().by(traversal(select('d')))),
    ]) {
      expect(normalizeOrderBySelectKey(plan)).toBe(plan);
    }
  });
});
