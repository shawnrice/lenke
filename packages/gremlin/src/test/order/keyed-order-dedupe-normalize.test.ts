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

import { normalizeKeyedOrderAndDedupe, normalizePlanForRun } from '../../executor/index.js';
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
} from '../../index.js';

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
 * THE WIRING, which no answer can show (the rewrite is answer-equivalent): `run` must apply the pass. Read from the
 * plan `run` routes on (`normalizePlanForRun`, item 2945). This was a WALL-CLOCK budget on a dense fixture at item
 * 2942, and it failed CI twice: the shared runners took 545-1244 ms for a rewritten walk a workstation answers in
 * ~150, so no budget separates the arms there. A machine-independent check replaces it.
 */
describe('run applies the rewrite (items 2942, 2945)', () => {
  test('the plan run routes on carries the value spellings', () => {
    const ordered = normalizePlanForRun(
      traversal(V(), out('E'), out('E'), order().by('n', Order.desc), limit(3), values('n')),
    );
    const deduped = normalizePlanForRun(traversal(V(), out('E'), dedupe().by('k'), count()));

    expect(ordered.steps.map((s) => s.kind)).toEqual([
      'V',
      'out',
      'out',
      'values',
      'order',
      'take',
    ]);
    expect(deduped.steps.map((s) => s.kind)).toEqual(['V', 'out', 'values', 'dedupe', 'count']);
  });
});
