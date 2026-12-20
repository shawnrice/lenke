// Item 3583: `V()[.hasLabel(L)].not(<sub-plan>).count()` takes item 3203's slot test NEGATED, where `where` / `filter`
// already took it. ORACLE: the same traversal with an `identity()` before `count()`, which no count rung admits, so the
// generic pipeline answers. Each query runs twice, so the slot tables are warm on the second run (the route is only
// taken warm). The fixture has ISOLATED vertices and one added after every edge, which a `not` must keep, self-loops,
// a second edge type, and a selective label.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { notSlotRunsForTest } from '../../executor/branch/degree-where-count.js';
import {
  count,
  filter,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  not,
  out,
  toArray,
  traversal,
  V,
  where,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { k: i % 4, n: i },
    });
  }

  for (let e = 0; e < 90; e += 1) {
    const from = (e * 7) % 30;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${e % 11 === 0 ? from : (e * 13 + 5) % 30}`)!,
      labels: [e % 5 === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  g.addVertex({ id: 'late', labels: ['P', 'Q'], properties: { k: 1 } });

  return g;
};

const g = build();
const json = (t: ReturnType<typeof traversal>): string => JSON.stringify(toArray(t, g));

describe('not(<sub-plan>).count() through the negated slot test (item 3583)', () => {
  for (const [name, mk] of [
    [
      'not(out().has(k,1))',
      (o: boolean) =>
        traversal(V(), not(traversal(out('E'), has('k', 1))), ...(o ? [identity()] : []), count()),
    ],
    [
      'not(in().has(n,gt(20)))',
      (o: boolean) =>
        traversal(
          V(),
          not(traversal(in_('E'), has('n', gt(20)))),
          ...(o ? [identity()] : []),
          count(),
        ),
    ],
    [
      'hasLabel(Q).not(out())',
      (o: boolean) =>
        traversal(
          V(),
          hasLabel('Q'),
          not(traversal(out('E'))),
          ...(o ? [identity()] : []),
          count(),
        ),
    ],
    [
      'not(out(F))',
      (o: boolean) => traversal(V(), not(traversal(out('F'))), ...(o ? [identity()] : []), count()),
    ],
    [
      'where twin unchanged',
      (o: boolean) =>
        traversal(
          V(),
          where(traversal(out('E'), has('k', 1))),
          ...(o ? [identity()] : []),
          count(),
        ),
    ],
    [
      'filter twin unchanged',
      (o: boolean) =>
        traversal(V(), filter(traversal(out('E'))), ...(o ? [identity()] : []), count()),
    ],
  ] as const) {
    test(name, () => {
      const expected = json(mk(true));

      for (let rep = 0; rep < 3; rep += 1) {
        expect(json(mk(false))).toBe(expected);
      }
    });
  }

  test('not vacuous: not() and where() of one test partition the vertices', () => {
    const [kept] = toArray(
      traversal(V(), not(traversal(out('E'), has('k', 1))), count()),
      g,
    ) as number[];
    const [dropped] = toArray(
      traversal(V(), where(traversal(out('E'), has('k', 1))), count()),
      g,
    ) as number[];
    const [all] = toArray(traversal(V(), count()), g) as number[];

    expect(kept).toBeGreaterThan(0);
    expect(dropped).toBeGreaterThan(0);
    expect(kept + dropped).toBe(all);
  });

  test('the route: a warm not(…).count() takes the negated slot test', () => {
    const plan = traversal(V(), not(traversal(out('E'), has('k', 1))), count());

    toArray(plan, g);
    const before = notSlotRunsForTest();

    toArray(plan, g);
    expect(notSlotRunsForTest()).toBe(before + 1);
  });
});
