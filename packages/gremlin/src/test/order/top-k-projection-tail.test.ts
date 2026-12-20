/**
 * Item 3379: item 3073's weighted top-K page takes ONE bare `id()` / `label()` after it, a one-to-one map over the page
 * vertices. ORACLE: an `identity()` between the page and the projection, which the page parse does not admit, so the
 * rung declines and the generic path runs. As item 3073's own suite: the KEYS are compared by position, the members as a
 * set (an equal-key group's order inside the page is unspecified, the 2026-11-22 contract).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { weightedElementTopK } from '../../executor/order/weighted-element-top-k.js';
import {
  V,
  Order,
  both,
  effectivePlan,
  hasLabel,
  id,
  identity,
  in_,
  label,
  limit,
  order,
  out,
  range,
  run,
  toArray,
  traversal,
} from '../../index.js';

const LABELS: readonly string[][] = [['P', 'Q'], ['R'], ['P']];

const build = (ties: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: LABELS[i % 3],
      properties: i % 9 === 4 ? {} : { n: ties ? i % 4 : (i * 37) % 101 },
    });
  }

  let e = 0;
  const edge = (from: number, to: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: ['E'],
      properties: {},
    });
  };

  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 30);
    edge(i, (i * i + 5) % 30);
  }

  edge(4, 4);
  edge(6, 9);
  edge(6, 9);

  return g;
};

type T = ReturnType<typeof traversal>;

const route = (g: Graph, t: T): unknown[] | undefined =>
  weightedElementTopK(effectivePlan(t, g, false), g, false, run);

/** Positional keys (looked up from each returned id) and the ids as a set. */
const idPage = (g: Graph, rows: unknown[]): unknown => ({
  keys: rows.map((x) => g.getVertexById(x as string)?.properties.n),
  ids: [...rows].sort(),
});

const HOPS: [string, () => unknown[]][] = [
  ['out(E)', () => [out('E')]],
  ['in(E)', () => [in_('E')]],
  ['both(E)', () => [both('E')]],
  ['out(E).out(E)', () => [out('E'), out('E')]],
];

const PAGES: [string, () => unknown[]][] = [
  ['order().by(n).limit(3)', () => [order().by('n'), limit(3)]],
  ['order().by(n, desc).limit(7)', () => [order().by('n', Order.desc), limit(7)]],
  ['order().by(n).range(2, 6)', () => [order().by('n'), range(2, 6)]],
  ['order().by(n).limit(200)', () => [order().by('n'), limit(200)]],
];

describe('a projection tail after the weighted top-K page (item 3379)', () => {
  for (const ties of [false, true]) {
    const g = build(ties);

    for (const [hn, hop] of HOPS) {
      for (const [pn, pageSteps] of PAGES) {
        test(`[${ties ? 'ties' : 'unique'}] V().hasLabel(P).${hn}.${pn}.id() and .label()`, () => {
          const steps = (tail: unknown[]): T =>
            traversal(
              V(),
              hasLabel('P'),
              ...(hop() as never[]),
              ...(pageSteps() as never[]),
              ...(tail as never[]),
            );
          const ids = steps([id()]);
          const labels = steps([label()]);

          // The oracle declines; the generic path answers it.
          expect(route(g, steps([identity(), id()]))).toBeUndefined();
          expect(idPage(g, toArray(ids, g))).toStrictEqual(
            idPage(g, toArray(steps([identity(), id()]), g)),
          );
          expect([...toArray(labels, g)].sort()).toStrictEqual(
            [...toArray(steps([identity(), label()]), g)].sort(),
          );

          // Where the rung answers the bare page, the tail is that page mapped, position for position.
          const bare = route(g, steps([])) as { id: unknown }[] | undefined;

          if (bare !== undefined) {
            expect(route(g, ids)).toStrictEqual(bare.map((v) => v.id));
            expect(route(g, labels)).toBeDefined();
          }
        });
      }
    }
  }

  test('THE ROUTE: taken with a tail on unique keys; a tail that is not bare id / label declines', () => {
    const g = build(false);
    const head = () => [V(), out('E'), order().by('n'), limit(3)] as never[];

    expect(route(g, traversal(...head(), id()))).toBeDefined();
    expect(route(g, traversal(...head(), label()))).toBeDefined();
    expect(route(g, traversal(...head(), id(), id()))).toBeUndefined();
    expect(route(g, traversal(...head(), identity()))).toBeUndefined();
  });

  test('label() answers the first label of a multi-label vertex, as the generic step does', () => {
    const g = build(false);
    const plan = traversal(V(), out('E'), order().by('n', Order.desc), limit(30), label());

    expect(route(g, plan)).toBeDefined();
    expect([...(route(g, plan) ?? [])].sort()).toStrictEqual(
      [
        ...toArray(
          traversal(V(), out('E'), order().by('n', Order.desc), limit(30), identity(), label()),
          g,
        ),
      ].sort(),
    );
  });
});
