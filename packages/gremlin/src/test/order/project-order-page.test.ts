// Item 3671: a capped `project(…).by(…).order().by(<key>).limit(n)` page over the vertex source
// (`projectOrderPage`), keyed per start, with rows built by `projectStep` for the kept starts only. ORACLE: an
// `identity()` before `project`, which the rung declines, so the generic `projectStep` and `order` page the stream.
// Each query runs THREE times and the route count is asserted. The fixture has many tied degrees and `n` values,
// vertices WITHOUT `n` (their rows omit it, and an `order().by(n)` skips them), two labels, and a self-loop.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { projectOrderPageRunsForTest } from '../../executor/order/project-order-page.js';
import {
  Order,
  T,
  V,
  count,
  hasLabel,
  identity,
  in_ as inV,
  limit,
  order,
  out,
  project,
  select,
  toArray,
  traversal,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 60; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['Q'] : ['P'],
    properties: i % 7 === 0 ? {} : { n: i % 11 },
  });
}

for (let e = 0; e < 150; e += 1) {
  const from = (e * 13) % 60;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${e === 17 ? from : (e * 7 + 3) % 60}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

type Step = Parameters<typeof traversal>[number];

const nd = () =>
  project('n', 'd')
    .by('n')
    .by(traversal(out('E'), count()));

const CASES: [string, Step[], () => Step, Step[]][] = [
  [
    'Q project(n,d) order by select(d) desc limit 5',
    [hasLabel('Q')],
    nd,
    [order().by(traversal(select('d')), Order.desc), limit(5)],
  ],
  [
    'Q project(n,d) order by d desc limit 5',
    [hasLabel('Q')],
    nd,
    [order().by('d', Order.desc), limit(5)],
  ],
  ['V project(n,d) order by d limit 12', [], nd, [order().by('d'), limit(12)]],
  // Sorting by `n`: starts without `n` are skipped, and the ties on n % 11 keep walk order.
  [
    'V project(n,i).by(n).by(T.id) order by n desc limit 20',
    [],
    () => project('n', 'i').by('n').by(T.id),
    [order().by('n', Order.desc), limit(20)],
  ],
  // A page larger than the label: every row, sorted.
  ['P project(n,d) order by d limit 100', [hasLabel('P')], nd, [order().by('d'), limit(100)]],
  // A token `by` and an in-degree sort key.
  [
    'V project(i,d).by(T.id).by(in().count()) order by d desc limit 7',
    [],
    () =>
      project('i', 'd')
        .by(T.id)
        .by(traversal(inV('E'), count())),
    [order().by('d', Order.desc), limit(7)],
  ],
  // Fewer `by`s than keys: the missing one is identity (the vertex itself).
  [
    'Q project(d, v).by(out().count()) order by d desc limit 3',
    [hasLabel('Q')],
    () => project('d', 'v').by(traversal(out('E'), count())),
    [order().by('d', Order.desc), limit(3)],
  ],
];

const json = (rows: unknown[]): string =>
  JSON.stringify(rows, (_k, v: unknown) =>
    v !== null && typeof v === 'object' && 'id' in v && 'labels' in v ? `@${String(v.id)}` : v,
  );

describe('the project order page (item 3671)', () => {
  for (const [name, start, proj, page] of CASES) {
    test(name, () => {
      const expected = json(toArray(traversal(V(), ...start, identity(), proj(), ...page), g));
      const before = projectOrderPageRunsForTest();

      for (let rep = 0; rep < 3; rep += 1) {
        expect(json(toArray(traversal(V(), ...start, proj(), ...page), g))).toBe(expected);
      }

      expect(projectOrderPageRunsForTest() - before).toBe(3);
    });
  }

  // `project('d', 'd')` is legal and the LAST `by` wins the key, so the sort key is not the first `by`'s value.
  test('declines duplicate keys, and answers as the generic path does', () => {
    const dup = () =>
      project('d', 'd')
        .by(traversal(out('E'), count()))
        .by('n');
    const page = [order().by('d', Order.desc), limit(6)];
    const before = projectOrderPageRunsForTest();
    const expected = json(toArray(traversal(V(), identity(), dup(), ...page), g));

    expect(json(toArray(traversal(V(), dup(), ...page), g))).toBe(expected);
    expect(projectOrderPageRunsForTest()).toBe(before);
  });

  test('declines a fallible non-sort by, a key outside the project, and an uncapped order', () => {
    const before = projectOrderPageRunsForTest();
    const two = () =>
      project('a', 'b')
        .by(traversal(out('E'), count()))
        .by(traversal(inV('E'), count()));

    toArray(traversal(V(), two(), order().by('a', Order.desc), limit(3)), g);
    toArray(traversal(V(), nd(), order().by('zz'), limit(3)), g);
    toArray(traversal(V(), nd(), order().by('d')), g);
    // Sorting by `n` leaves the `d` traversal as a non-sort `by`: fallible, so declined.
    toArray(traversal(V(), nd(), order().by('n', Order.desc), limit(20)), g);
    expect(projectOrderPageRunsForTest()).toBe(before);
  });
});
