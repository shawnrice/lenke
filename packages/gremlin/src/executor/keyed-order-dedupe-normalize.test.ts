import { describe, expect, test } from 'bun:test';

/**
 * Item 2942: `order().by(k[, dir]).limit(n).values(k)` and `dedupe().by(k).count()` are rewritten to the VALUE
 * spellings the fused walks serve (`normalizeKeyedOrderAndDedupe`): 1311 -> 58 ms and 1147 -> 52 at three hops.
 *
 * ORACLE: the same traversal with an `identity()` INSIDE the window, which the rewrite does not match, so it runs
 * as written. The fixture holds an ABSENT value, a stored null, a string among numbers, ties, a list and its
 * look-alike string. Answers compare as sequences: the sort's order is the answer.
 */
import { Graph } from '@lenke/core';

import {
  Order,
  Scope,
  V,
  count,
  dedupe,
  hasLabel,
  identity,
  limit,
  order,
  out,
  toArray,
  traversal,
  values,
} from '../index.js';
import { normalizeKeyedOrderAndDedupe } from './index.js';

const ROWS: Record<string, unknown>[] = [
  { n: 3, k: 1 },
  {},
  { n: null, k: 2 },
  { n: 9 },
  { n: 3, k: 1 },
  { n: 'x' },
  { n: 7, k: 2 },
  {},
  { n: 9, k: null },
  { n: 1, k: [1, 2] },
  { k: '[n1,n2,]' },
  { n: 4, k: [1, 2] },
  { n: 6, k: 'z' },
];

const build = (): Graph => {
  const g = new Graph();

  ROWS.forEach((properties, i) => {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties });
  });

  ROWS.forEach((_, i) => {
    for (const d of [1, 3]) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 5 + d) % ROWS.length}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  });

  return g;
};

const answer = (g: Graph, plan: Parameters<typeof toArray>[0]): string => {
  try {
    return JSON.stringify(toArray(plan, g));
  } catch (error) {
    return `RAISES ${String(error)}`;
  }
};

describe('element-keyed order / dedupe rewritten to value spellings (item 2942)', () => {
  const g = build();

  for (const hops of [1, 2, 3]) {
    const chain = Array.from({ length: hops }, () => out('E'));

    for (const dir of [undefined, Order.desc, Order.asc]) {
      for (const n of [1, 4, 100]) {
        test(`${hops} hops: order().by(n${dir === undefined ? '' : `, ${String(dir.description)}`}).limit(${n}).values(n)`, () => {
          const by = dir === undefined ? order().by('n') : order().by('n', dir);
          const rewritten = answer(
            g,
            traversal(V(), hasLabel('P'), ...chain, by, limit(n), values('n')),
          );
          const asWritten = answer(
            g,
            traversal(V(), hasLabel('P'), ...chain, by, identity(), limit(n), values('n')),
          );

          expect(rewritten).toBe(asWritten);
        });
      }
    }

    test(`${hops} hops: dedupe().by(k).count()`, () => {
      const rewritten = answer(g, traversal(V(), ...chain, dedupe().by('k'), count()));
      const asWritten = answer(g, traversal(V(), ...chain, dedupe().by('k'), identity(), count()));

      expect(rewritten).toBe(asWritten);
    });
  }

  test('not vacuous: absent values really drop out, and the dedupe really collapses', () => {
    const all = toArray(traversal(V(), order().by('n'), limit(100), values('n')), g);
    const [distinct] = toArray(traversal(V(), dedupe().by('k'), count()), g) as number[];

    expect(all.length).toBeLessThan(ROWS.length);
    expect(all).toContain(null);
    expect(distinct).toBeLessThan(ROWS.length);
  });

  test('the rewrite emits exactly the steps of the value spellings', () => {
    const order3 = normalizeKeyedOrderAndDedupe(
      traversal(V(), out('E'), order().by('n', Order.desc), limit(5), values('n')),
    );
    const dedupe3 = normalizeKeyedOrderAndDedupe(
      traversal(V(), out('E'), dedupe().by('k'), count()),
    );

    expect(JSON.stringify(order3.steps.slice(2))).toBe(
      JSON.stringify(traversal(V(), values('n'), order().by(Order.desc), limit(5)).steps.slice(1)),
    );
    expect(JSON.stringify(dedupe3.steps.slice(2))).toBe(
      JSON.stringify(traversal(V(), values('k'), dedupe(), count()).steps.slice(1)),
    );
  });

  test('refuses look-alikes: another key, a local order, dedupe labels, count(local), two bys', () => {
    for (const plan of [
      traversal(V(), order().by('n'), limit(5), values('k')),
      traversal(V(), order(Scope.local).by('n'), limit(5), values('n')),
      traversal(V(), dedupe('a').by('k'), count()),
      traversal(V(), dedupe().by('k'), count(Scope.local)),
      traversal(V(), order().by('n').by('k'), limit(5), values('n')),
    ]) {
      expect(normalizeKeyedOrderAndDedupe(plan)).toBe(plan);
    }
  });
});

/**
 * THE WIRING, which no answer can show (the rewrite is answer-equivalent): `run` must apply the pass. Measured as
 * COST on a dense three-layer fixture, 250 x 250 x 250 complete: 15.6M two-hop paths, 125k edges. Measured at 150
 * per layer first: rewritten 35-40 ms, as written 118-207 ms, too close for a budget; both scale with the paths, so
 * at 250 the as-written walk is ~0.5-1 s and the rewritten one ~150 ms, against a 450 ms budget.
 */
describe('run applies the rewrite (item 2942)', () => {
  const dense = new Graph();
  const W = 250;

  for (const layer of ['a', 'b', 'c']) {
    for (let i = 0; i < W; i += 1) {
      dense.addVertex({
        id: `${layer}${i}`,
        labels: [layer.toUpperCase()],
        properties: { n: i, k: i % 7 },
      });
    }
  }

  for (const [from, to] of [
    ['a', 'b'],
    ['b', 'c'],
  ]) {
    for (let i = 0; i < W; i += 1) {
      for (let j = 0; j < W; j += 1) {
        dense.addEdge({
          id: `${from}${i}-${to}${j}`,
          from: dense.getVertexById(`${from}${i}`)!,
          to: dense.getVertexById(`${to}${j}`)!,
          labels: ['E'],
          properties: {},
        });
      }
    }
  }

  test('order().by(n, desc).limit(3).values(n) over 15.6M paths', () => {
    expect(
      toArray(
        traversal(
          V(),
          hasLabel('A'),
          out('E'),
          out('E'),
          order().by('n', Order.desc),
          limit(3),
          values('n'),
        ),
        dense,
      ),
    ).toStrictEqual([249, 249, 249]);
  }, 350);

  test('dedupe().by(k).count() over 15.6M paths', () => {
    expect(
      toArray(traversal(V(), hasLabel('A'), out('E'), out('E'), dedupe().by('k'), count()), dense),
    ).toStrictEqual([7]);
  }, 350);
});
